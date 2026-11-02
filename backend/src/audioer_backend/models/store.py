"""本地模型仓库：安装状态、下载（可取消、带进度）、删除。

下载在独立子进程中执行 ``huggingface_hub.snapshot_download``，这样取消时可以直接结束进程，
不必等待大文件下完；进度通过轮询目标目录的大小估算。
"""

from __future__ import annotations

import asyncio
import logging
import multiprocessing as mp
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from ..config import HF_ENDPOINTS
from ..schemas import ModelInfo
from .catalog import ALL_ENTRIES, CATALOG, CatalogEntry

log = logging.getLogger(__name__)

COMPLETE_MARKER = ".audioer-complete"
ERROR_FILE = ".audioer-error"


def _friendly_error(raw: str) -> str:
    """把常见的底层异常翻译成用户能看懂的提示。"""
    if "CERTIFICATE_VERIFY_FAILED" in raw:
        return "HTTPS 证书校验失败（网络中可能有代理或安全软件拦截），详情：" + raw[-160:]
    if "ConnectionError" in raw or "Max retries exceeded" in raw or "timed out" in raw.lower():
        return "无法连接下载源，请检查网络或在设置中切换为 HF 镜像"
    if "No space left" in raw or "磁盘空间不足" in raw:
        return "磁盘空间不足"
    return raw


def _download_worker(repo: str, local_dir: str, endpoint: str | None) -> None:
    """子进程入口：下载整个仓库到 local_dir。必须是模块级函数（Windows spawn 需要可 pickle）。"""
    from huggingface_hub import snapshot_download

    from ..net import use_system_certificates

    use_system_certificates()  # spawn 出的子进程不继承父进程的注入
    try:
        snapshot_download(repo_id=repo, local_dir=local_dir, endpoint=endpoint)
    except BaseException as exc:
        # 子进程的异常无法直接传回，写入文件供父进程读取并展示给用户
        Path(local_dir, ERROR_FILE).write_text(f"{type(exc).__name__}: {exc}"[:500], encoding="utf-8")
        raise


def _dir_size(path: Path) -> int:
    total = 0
    if path.exists():
        for p in path.rglob("*"):
            try:
                if p.is_file():
                    total += p.stat().st_size
            except OSError:
                pass
    return total


@dataclass
class _Download:
    model_id: str
    entries: list[CatalogEntry]
    total_bytes: int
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

    # ------------------------------------------------------------ 查询

    def dir_for(self, model_id: str) -> Path:
        return self.models_dir / model_id

    def _entry_installed(self, model_id: str) -> bool:
        return (self.dir_for(model_id) / COMPLETE_MARKER).exists()

    def is_installed(self, model_id: str) -> bool:
        entry = ALL_ENTRIES.get(model_id)
        if entry is None or not self._entry_installed(model_id):
            return False
        return all(self._entry_installed(a) for a in entry.aux)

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

    # ------------------------------------------------------------ 下载

    def _progress(self, dl: _Download) -> float:
        done = sum(_dir_size(self.dir_for(e.id)) for e in dl.entries)
        return max(0.0, min(0.99, done / dl.total_bytes)) if dl.total_bytes else 0.0

    async def download(self, model_id: str, source: str = "huggingface") -> None:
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

        # 主模型 + 尚未安装的辅助模型，按顺序下载
        entries = [ALL_ENTRIES[a] for a in entry.aux if not self._entry_installed(a)]
        if not self._entry_installed(model_id):
            entries.append(entry)
        total = int(sum(e.size_mb for e in entries) * 2**20)
        dl = _Download(model_id=model_id, entries=entries, total_bytes=total)
        self._downloads[model_id] = dl
        self._errors.pop(model_id, None)
        self._publish(self.info(model_id))
        dl.task = asyncio.create_task(self._run(dl, HF_ENDPOINTS[source]))

    async def _run(self, dl: _Download, endpoint: str) -> None:
        try:
            for entry in dl.entries:
                target = self.dir_for(entry.id)
                target.mkdir(parents=True, exist_ok=True)
                (target / ERROR_FILE).unlink(missing_ok=True)
                proc = self._ctx.Process(
                    target=_download_worker, args=(entry.repo, str(target), endpoint), daemon=True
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
                (target / COMPLETE_MARKER).write_text("ok", encoding="utf-8")
                log.info("模型已下载：%s", entry.repo)
        except Exception as exc:
            log.exception("模型下载失败：%s", dl.model_id)
            self._errors[dl.model_id] = str(exc)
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

    def delete(self, model_id: str) -> None:
        entry = ALL_ENTRIES.get(model_id)
        if entry is None:
            raise KeyError(model_id)
        self._before_delete(model_id)
        shutil.rmtree(self.dir_for(model_id), ignore_errors=True)
        # 辅助模型只有在没有其它已安装模型使用时才删除
        for aux in entry.aux:
            still_used = any(
                aux in other.aux and other.id != model_id and self._entry_installed(other.id) for other in CATALOG
            )
            if not still_used:
                self._before_delete(aux)
                shutil.rmtree(self.dir_for(aux), ignore_errors=True)
        self._publish(self.info(model_id))

    async def shutdown(self) -> None:
        for model_id in list(self._downloads):
            await self.cancel(model_id)
