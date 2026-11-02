"""本地模型仓库：安装状态、多线程下载（可取消、断点续传、带进度）、手动下载校验与导入、删除。

目录约定：每个模型（含辅助模型）占用 ``<models_dir>/<模型 id>/``，其中
    .audioer-complete   安装完成标记
    .audioer-link       （可选）手动导入时指向用户自己的模型目录，此时模型文件不在这里
    .audioer-error      子进程下载失败时写入的原因

下载在独立子进程中进行：取消时直接结束进程；已下载的分段保留，下次继续。
"""

from __future__ import annotations

import asyncio
import logging
import multiprocessing as mp
import shutil
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import httpx

from ..config import HF_ENDPOINTS
from ..schemas import ModelInfo
from .catalog import ALL_ENTRIES, CATALOG, REQUIRED_FILES, CatalogEntry, validate_model_dir
from .downloader import resolve_url

log = logging.getLogger(__name__)

COMPLETE_MARKER = ".audioer-complete"
LINK_FILE = ".audioer-link"
ERROR_FILE = ".audioer-error"
DEFAULT_THREADS = 8
MAX_THREADS = 32


def _friendly_error(raw: str) -> str:
    """把常见的底层异常翻译成用户能看懂的提示。"""
    if "CERTIFICATE_VERIFY_FAILED" in raw:
        return "HTTPS 证书校验失败（网络中可能有代理或安全软件拦截），详情：" + raw[-160:]
    lowered = raw.lower()
    if any(k in lowered for k in ("connecterror", "connecttimeout", "readtimeout", "timed out", "max retries")):
        return "无法连接下载源，请检查网络或在设置中切换为 HF 镜像"
    if "no space left" in lowered or "errno 28" in lowered:
        return "磁盘空间不足"
    return raw


def _download_worker(
    repo: str,
    local_dir: str,
    endpoint: str,
    files: list[tuple[str, int]],
    threads: int,
    progress,  # multiprocessing.Value('q')：已下载字节数
) -> None:
    """子进程入口：逐个文件多线程下载。必须是模块级函数（Windows spawn 需要可 pickle）。"""
    from ..net import use_system_certificates
    from .downloader import download_file

    use_system_certificates()  # spawn 出的子进程不继承父进程的注入

    def on_bytes(n: int) -> None:
        with progress.get_lock():
            progress.value += n

    try:
        timeout = httpx.Timeout(30.0, read=60.0)
        limits = httpx.Limits(max_connections=threads + 4, max_keepalive_connections=threads + 4)
        with httpx.Client(timeout=timeout, limits=limits, headers={"User-Agent": "audioer-backend"}) as client:
            # 多个文件并行下载，大文件优先启动（它决定总耗时）；小文件在其余线程里顺带完成
            ordered = sorted(files, key=lambda f: f[1], reverse=True)
            with ThreadPoolExecutor(max_workers=min(4, len(ordered)) or 1) as pool:
                futures = [
                    pool.submit(
                        download_file,
                        client,
                        resolve_url(endpoint, repo, path),
                        Path(local_dir) / path,
                        size,
                        threads=threads,
                        on_bytes=on_bytes,
                    )
                    for path, size in ordered
                ]
                for fut in futures:
                    fut.result()
    except BaseException as exc:
        # 子进程的异常无法直接传回，写入文件供父进程读取并展示给用户
        Path(local_dir, ERROR_FILE).write_text(f"{type(exc).__name__}: {exc}"[:500], encoding="utf-8")
        raise


@dataclass
class _Download:
    model_id: str
    entries: list[CatalogEntry]
    total_bytes: int = 0
    done_before: int = 0  # 已完成的前序条目字节数
    progress: object = None  # 当前条目的 mp.Value
    proc: mp.process.BaseProcess | None = None
    cancelled: bool = False
    task: asyncio.Task | None = field(default=None, repr=False)


class ModelStore:
    def __init__(
        self,
        models_dir: Path,
        publish: Callable[[ModelInfo], None],
        engine_unavailable_reason: Callable[[str], str | None],
        before_delete: Callable[[str], None] = lambda _id: None,
    ) -> None:
        self.models_dir = models_dir
        self.models_dir.mkdir(parents=True, exist_ok=True)
        self._publish = publish
        self._engine_reason = engine_unavailable_reason
        self._before_delete = before_delete
        self._downloads: dict[str, _Download] = {}
        self._errors: dict[str, str] = {}  # 最近一次下载失败的原因
        self._ctx = mp.get_context("spawn")

    # ------------------------------------------------------------ 路径与状态

    def home_for(self, model_id: str) -> Path:
        """模型在仓库中的登记目录（标记文件所在处）。"""
        return self.models_dir / model_id

    def dir_for(self, model_id: str) -> Path:
        """模型文件实际所在目录：手动导入的模型指向用户目录。"""
        home = self.home_for(model_id)
        link = home / LINK_FILE
        if link.is_file():
            return Path(link.read_text(encoding="utf-8").strip())
        return home

    def linked_path(self, model_id: str) -> str | None:
        link = self.home_for(model_id) / LINK_FILE
        return link.read_text(encoding="utf-8").strip() if link.is_file() else None

    def _entry_installed(self, model_id: str) -> bool:
        return (self.home_for(model_id) / COMPLETE_MARKER).exists()

    def is_installed(self, model_id: str) -> bool:
        entry = ALL_ENTRIES.get(model_id)
        if entry is None or not self._entry_installed(model_id):
            return False
        return all(self._entry_installed(a) for a in entry.aux)

    def _entries_of(self, entry: CatalogEntry) -> list[CatalogEntry]:
        """模型本身 + 它依赖的辅助模型（辅助模型在前）。"""
        return [ALL_ENTRIES[a] for a in entry.aux] + [entry]

    def info(self, model_id: str) -> ModelInfo:
        e = ALL_ENTRIES[model_id]
        dl = self._downloads.get(model_id)
        if dl is not None:
            status, progress = "downloading", self._progress(dl)
        elif self.is_installed(model_id):
            status, progress = "installed", None
        else:
            status, progress = "available", None
        return ModelInfo(
            id=e.id,
            name=e.name,
            engine=e.engine,  # type: ignore[arg-type]
            repo=e.repo,
            languages=list(e.languages),  # type: ignore[arg-type]
            recommended_for=list(e.recommended_for),  # type: ignore[arg-type]
            size_mb=e.size_mb,
            vram_mb=e.vram_mb,
            speed=e.speed,
            accuracy=e.accuracy,
            status=status,  # type: ignore[arg-type]
            download_progress=progress,
            download_error=self._errors.get(model_id),
            unavailable_reason=self._engine_reason(e.engine),
        )

    def list(self) -> list[ModelInfo]:
        return [self.info(e.id) for e in CATALOG]

    # ------------------------------------------------------------ 多线程下载

    def _progress(self, dl: _Download) -> float:
        current = dl.progress.value if dl.progress is not None else 0  # type: ignore[attr-defined]
        if not dl.total_bytes:
            return 0.0
        return max(0.0, min(0.999, (dl.done_before + current) / dl.total_bytes))

    async def download(self, model_id: str, source: str = "huggingface", threads: int = DEFAULT_THREADS) -> None:
        entry = ALL_ENTRIES.get(model_id)
        if entry is None:
            raise KeyError(model_id)
        if model_id in self._downloads or self.is_installed(model_id):
            return
        reason = self._engine_reason(entry.engine)
        if reason:
            raise RuntimeError(reason)
        if source not in HF_ENDPOINTS:
            raise ValueError(f"暂不支持的下载源：{source}")
        threads = max(1, min(MAX_THREADS, threads))

        entries = [e for e in self._entries_of(entry) if not self._entry_installed(e.id)]
        dl = _Download(model_id=model_id, entries=entries)
        self._downloads[model_id] = dl
        self._errors.pop(model_id, None)
        self._publish(self.info(model_id))
        dl.task = asyncio.create_task(self._run(dl, HF_ENDPOINTS[source], threads))

    async def _run(self, dl: _Download, endpoint: str, threads: int) -> None:
        try:
            # 先列出所有条目的文件，得到准确的总大小
            listings: list[tuple[CatalogEntry, list[tuple[str, int]]]] = []
            async with httpx.AsyncClient(timeout=30.0, headers={"User-Agent": "audioer-backend"}) as client:
                for entry in dl.entries:
                    resp = await client.get(f"{endpoint}/api/models/{entry.repo}", params={"blobs": "true"})
                    resp.raise_for_status()
                    files = [
                        (s["rfilename"], int(s.get("size") if s.get("size") is not None else -1))
                        for s in resp.json().get("siblings", [])
                    ]
                    listings.append((entry, files))
            dl.total_bytes = sum(max(0, size) for _e, files in listings for _p, size in files)

            for entry, files in listings:
                if dl.cancelled:
                    return
                target = self.home_for(entry.id)
                target.mkdir(parents=True, exist_ok=True)
                (target / ERROR_FILE).unlink(missing_ok=True)
                (target / LINK_FILE).unlink(missing_ok=True)  # 重新下载则取消之前的导入链接
                dl.progress = self._ctx.Value("q", 0)
                proc = self._ctx.Process(
                    target=_download_worker,
                    args=(entry.repo, str(target), endpoint, files, threads, dl.progress),
                    daemon=True,
                )
                dl.proc = proc
                proc.start()
                while proc.is_alive():
                    await asyncio.sleep(0.5)
                    self._publish(self.info(dl.model_id))
                if dl.cancelled:
                    return
                if proc.exitcode != 0:
                    err_file = target / ERROR_FILE
                    detail = err_file.read_text(encoding="utf-8") if err_file.exists() else f"退出码 {proc.exitcode}"
                    raise RuntimeError(_friendly_error(detail))
                missing = validate_model_dir(entry, target)
                if missing:
                    raise RuntimeError(f"下载完成但缺少文件：{', '.join(missing)}")
                (target / COMPLETE_MARKER).write_text("ok", encoding="utf-8")
                dl.done_before += sum(max(0, size) for _p, size in files)
                log.info("模型已下载：%s", entry.repo)
        except Exception as exc:
            log.exception("模型下载失败：%s", dl.model_id)
            self._errors[dl.model_id] = _friendly_error(f"{type(exc).__name__}: {exc}") if isinstance(
                exc, httpx.HTTPError
            ) else str(exc)
        finally:
            self._downloads.pop(dl.model_id, None)
            self._publish(self.info(dl.model_id))

    async def cancel(self, model_id: str) -> None:
        dl = self._downloads.get(model_id)
        if dl is None:
            return
        dl.cancelled = True
        if dl.proc is not None and dl.proc.is_alive():
            dl.proc.terminate()
        if dl.task is not None:
            await asyncio.gather(dl.task, return_exceptions=True)

    # ------------------------------------------------------------ 手动下载

    def manual_info(self, model_id: str) -> list[dict]:
        """手动下载所需信息：每个条目的仓库页面、目标目录与关键文件。会创建目标目录。"""
        entry = ALL_ENTRIES[model_id]
        out = []
        for e in self._entries_of(entry):
            home = self.home_for(e.id)
            home.mkdir(parents=True, exist_ok=True)
            out.append(
                {
                    "id": e.id,
                    "name": e.name,
                    "repo": e.repo,
                    "pageUrl": f"https://huggingface.co/{e.repo}/tree/main",
                    "mirrorUrl": f"https://hf-mirror.com/{e.repo}/tree/main",
                    "dir": str(home),
                    "requiredFiles": list(REQUIRED_FILES.get(e.engine, ())),
                    "installed": self._entry_installed(e.id),
                    "linkedPath": self.linked_path(e.id),
                    "sizeMB": e.size_mb if e.id != model_id or not e.aux else e.size_mb - sum(
                        ALL_ENTRIES[a].size_mb for a in e.aux
                    ),
                }
            )
        return out

    def verify(self, model_id: str) -> ModelInfo:
        """校验手动放入目标目录的文件；完整则标记为已安装，否则抛出缺失列表。"""
        entry = ALL_ENTRIES[model_id]
        problems: list[str] = []
        for e in self._entries_of(entry):
            if self._entry_installed(e.id):
                continue
            missing = validate_model_dir(e, self.dir_for(e.id))
            if missing:
                problems.append(f"{e.name}（{self.dir_for(e.id)}）缺少：{', '.join(missing)}")
            else:
                (self.home_for(e.id) / COMPLETE_MARKER).write_text("ok", encoding="utf-8")
        info = self.info(model_id)
        self._publish(info)
        if problems:
            raise ValueError("；".join(problems))
        return info

    def import_dir(self, model_id: str, entry_id: str, path: str) -> ModelInfo:
        """登记用户自己的模型目录（不复制文件）。entry_id 可以是模型本身或它的辅助模型。"""
        entry = ALL_ENTRIES[model_id]
        if entry_id not in {e.id for e in self._entries_of(entry)}:
            raise KeyError(entry_id)
        target = Path(path).expanduser().resolve()
        missing = validate_model_dir(ALL_ENTRIES[entry_id], target)
        if missing:
            raise ValueError(f"{target} 缺少：{', '.join(missing)}")
        home = self.home_for(entry_id)
        home.mkdir(parents=True, exist_ok=True)
        (home / LINK_FILE).write_text(str(target), encoding="utf-8")
        (home / COMPLETE_MARKER).write_text("ok", encoding="utf-8")
        info = self.info(model_id)
        self._publish(info)
        return info

    # ------------------------------------------------------------ 删除

    def _remove_entry(self, entry_id: str) -> None:
        """删除登记目录。手动导入的模型只删除登记，不动用户自己的文件。"""
        self._before_delete(entry_id)
        shutil.rmtree(self.home_for(entry_id), ignore_errors=True)

    def delete(self, model_id: str) -> None:
        entry = ALL_ENTRIES.get(model_id)
        if entry is None:
            raise KeyError(model_id)
        self._remove_entry(model_id)
        # 辅助模型只有在没有其它已安装模型使用时才删除
        for aux in entry.aux:
            still_used = any(
                aux in other.aux and other.id != model_id and self._entry_installed(other.id) for other in CATALOG
            )
            if not still_used:
                self._remove_entry(aux)
        self._errors.pop(model_id, None)
        self._publish(self.info(model_id))

    async def shutdown(self) -> None:
        for model_id in list(self._downloads):
            await self.cancel(model_id)
