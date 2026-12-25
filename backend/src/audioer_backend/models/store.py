"""本地模型仓库：安装状态、多线程下载（可取消、断点续传、带进度）、手动下载校验与导入、删除。

目录约定：每个模型（含辅助模型）占用 ``<models_dir>/<模型 id>/``，其中
    .audioer-complete   安装完成标记
    .audioer-link       （可选）手动导入时指向用户自己的模型目录，此时模型文件不在这里
    .audioer-error      子进程下载失败时写入的原因
    .audioer-gguf.json  （导入的本地 GGUF，id 以 gguf- 开头）文件路径与识别出的名称 / 档案 / 量化方式
    .audioer-custom.json（用户自己的语音识别模型，id 以 custom- 开头）来源、格式、名称与语言，见 custom.py

下载在独立子进程中进行：取消时直接结束进程；已下载的分段保留，下次继续。
翻译大模型（kind="llm"）只下载目录中 files 指定的 GGUF 文件，由内置 llama-server 运行（见 llm/）。
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import multiprocessing as mp
import os
import re
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import AsyncIterator, Callable

import httpx

from .. import components
from ..components import PYPI_OFFICIAL, Component, InstallCancelled
from ..files import purge_removed, remove_dir
from ..llm.gguf import GgufError, read_gguf
from ..llm.server import ServedModel
from ..schemas import MODEL_NAME_MAX, ComponentRef, CustomModelInfo, ModelInfo, RemoteServiceRef
from ..translate.profiles import match_profile
from . import custom, remote
from .catalog import ALIGNER, ALL_ENTRIES, CATALOG, LLM_CATALOG, CatalogEntry, required_files, validate_model_dir
from .custom import CONVERT_ENGINE, CUSTOM_PREFIX, CustomModelError
from .sources import fetch_json, file_url, is_known, list_files, page_urls, resolve_source, source_for_host

log = logging.getLogger(__name__)

COMPLETE_MARKER = ".audioer-complete"
LINK_FILE = ".audioer-link"
ERROR_FILE = ".audioer-error"
GGUF_IMPORT_FILE = ".audioer-gguf.json"
GGUF_PREFIX = "gguf-"
CONVERT_DIR = ".converting"  # 转换格式的临时输出目录，成功后移入模型目录
DEFAULT_THREADS = 8
MAX_THREADS = 32

# 文件名中的量化标记，如 Index-Translate-2B.Q4_K_M.gguf
_QUANT_RE = re.compile(r"(?i)(?<![A-Za-z0-9])(IQ\d_[A-Z]{1,3}|Q\d_K_[SML]|Q\d_K|Q\d_\d|BF16|F16|F32|MXFP4)(?![A-Za-z0-9])")
# GGUF 分片：name-00001-of-00003.gguf
_GGUF_SHARD_RE = re.compile(r"(?i)^(.+)-(\d{5})-of-(\d{5})\.gguf$")
# downloader.py 中断时留下的文件：<文件>.part、<文件>.part.json、<文件>.part<序号>、<文件>.assembling
_DOWNLOAD_LEFTOVER_RE = re.compile(r"(?:\.part(?:\d+|\.json)?|\.assembling)$")
# general.file_type（llama_ftype）中常见值，文件名里没有量化标记时使用
_FILE_TYPES = {0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K", 11: "Q3_K_S",
               12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K",
               30: "IQ4_XS", 32: "BF16"}  # fmt: skip


class ModelDeleteError(RuntimeError):
    """模型文件正在使用或被其他程序占用，没有删除（接口返回 409）。"""


def gguf_display_name(file_name: str, metadata_name: str | None) -> tuple[str, str | None]:
    """由文件名得出显示名称与量化方式：Index-Translate-2B.Q4_K_M.gguf -> ("Index-Translate-2B", "Q4_K_M")。

    GGUF 元数据里的 general.name 常常不可读（Index-Translate 的就是 "2b"），所以优先用文件名。
    """
    stem = re.sub(r"(?i)\.gguf$", "", file_name)
    stem = re.sub(r"-\d{5}-of-\d{5}$", "", stem)  # 分片文件的序号
    m = _QUANT_RE.search(stem)
    quant = m.group(1).upper() if m else None
    name = (stem[: m.start()] + stem[m.end() :]) if m else stem
    name = name.strip(" ._-")
    return (name or metadata_name or stem), quant


def _gguf_shards(target: Path) -> tuple[Path, list[Path]]:
    """返回（要登记的第一片, 全部分片）。单文件 GGUF 原样返回；分片不全时抛出中文原因。"""
    m = _GGUF_SHARD_RE.match(target.name)
    if m is None:
        return target, [target]
    prefix, index_text, total_text = m.groups()
    index, total = int(index_text), int(total_text)
    if total < 1 or not 1 <= index <= total:
        raise ValueError(f"GGUF 分片编号不正确：{target.name}")
    shards = [target.with_name(f"{prefix}-{i:05d}-of-{total:05d}.gguf") for i in range(1, total + 1)]
    missing = [p.name for p in shards if not p.is_file()]
    if missing:
        raise ValueError(f"分片 GGUF 不完整，缺少：{', '.join(missing)}")
    return shards[0], shards


def _friendly_error(raw: str) -> str:
    """把常见的底层异常翻译成用户能看懂的提示。"""
    if "CERTIFICATE_VERIFY_FAILED" in raw:
        return "HTTPS 证书校验失败（网络中可能有代理或安全软件拦截），详情：" + raw[-160:]
    lowered = raw.lower()
    if any(k in lowered for k in ("connecterror", "connecttimeout", "readtimeout", "timed out", "max retries")):
        return "无法连接下载源，请检查网络，或在“设置 → 下载”中切换下载源（直连 / 国内镜像）"
    if "no space left" in lowered or "errno 28" in lowered:
        return "磁盘空间不足"
    return raw


def _cleanup_download_leftovers(home: Path) -> None:
    """清理登记目录里下载中断留下的分段（改用手动方式装好后不会再用到，可能有几 GB）。"""
    for path in list(home.rglob("*")):
        if _DOWNLOAD_LEFTOVER_RE.search(path.name):
            try:
                path.unlink()
            except OSError:
                log.warning("清理下载残留失败：%s", path, exc_info=True)


def _exit_with_parent() -> None:
    """后端崩溃时下载进程随之结束。daemon 进程只在父进程正常退出时才会被结束；残留的进程会继续写分段文件，
    后端重启后再次下载同一模型时两个进程同时写入，文件会损坏。"""
    parent = mp.parent_process()
    if parent is not None:
        parent.join()
        os._exit(1)


def _download_worker(
    local_dir: str,
    files: list[tuple[str, str, int]],
    threads: int,
    progress,  # multiprocessing.Value('q')：已下载字节数
) -> None:
    """子进程入口：逐个文件多线程下载。必须是模块级函数（Windows spawn 需要可 pickle）。

    files 为（相对路径, 下载地址, 字节数）：地址由父进程按下载源算好（子进程不继承父进程中对源的修改）。
    """
    from ..net import use_system_certificates
    from .downloader import download_file

    threading.Thread(target=_exit_with_parent, daemon=True).start()
    use_system_certificates()  # spawn 出的子进程不继承父进程的注入

    def on_bytes(n: int) -> None:
        with progress.get_lock():
            progress.value += n

    try:
        timeout = httpx.Timeout(30.0, read=60.0)
        limits = httpx.Limits(max_connections=threads + 4, max_keepalive_connections=threads + 4)
        with httpx.Client(timeout=timeout, limits=limits, headers={"User-Agent": "audioer-backend"}) as client:
            # 多个文件并行下载，大文件优先启动（它决定总耗时）；小文件在其余线程里顺带完成
            ordered = sorted(files, key=lambda f: f[2], reverse=True)
            with ThreadPoolExecutor(max_workers=min(4, len(ordered)) or 1) as pool:
                futures = [
                    pool.submit(
                        download_file,
                        client,
                        url,
                        Path(local_dir) / path,
                        size,
                        threads=threads,
                        on_bytes=on_bytes,
                    )
                    for path, url, size in ordered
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
    component: Component | None = None  # 下载前需先安装的运行组件
    pypi: str = ""  # 安装运行组件使用的 PyPI 索引
    phase: str = "files"  # component / files / convert
    component_progress: float = 0.0
    task: asyncio.Task | None = field(default=None, repr=False)


class ModelStore:
    def __init__(
        self,
        models_dir: Path,
        publish: Callable[[ModelInfo], None],
        engine_unavailable_reason: Callable[[str], str | None],
        before_delete: Callable[[str], None] = lambda _id: None,
        publish_removed: Callable[[str], None] = lambda _id: None,
    ) -> None:
        self.models_dir = models_dir
        self.models_dir.mkdir(parents=True, exist_ok=True)
        purge_removed(self.models_dir)
        self._publish = publish
        self._publish_removed = publish_removed
        self._engine_reason = engine_unavailable_reason
        self._before_delete = before_delete
        self._downloads: dict[str, _Download] = {}
        # 每个条目同时只由一个下载写入：两个 Qwen3-ASR 模型共用对齐器，同时下载时后来者等前者完成
        self._entry_locks: dict[str, asyncio.Lock] = {}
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
        if model_id.startswith(GGUF_PREFIX):
            meta = self._gguf_meta(model_id)
            return meta is not None and Path(meta["path"]).is_file()
        entry = self.entry(model_id)
        if entry is None or not self._entry_installed(model_id) or self._missing_folder(model_id):
            return False
        return all(self._entry_installed(a) for a in entry.aux)

    def _entries_of(self, entry: CatalogEntry) -> list[CatalogEntry]:
        """模型本身 + 它依赖的辅助模型（辅助模型在前）。"""
        return [ALL_ENTRIES[a] for a in entry.aux] + [entry]

    def entry(self, model_id: str) -> CatalogEntry | None:
        """目录条目；导入的 GGUF 与用户自己的语音识别模型按其登记信息动态构造。"""
        if model_id.startswith(GGUF_PREFIX):
            meta = self._gguf_meta(model_id)
            return self._gguf_entry(model_id, meta) if meta is not None else None
        if model_id.startswith(CUSTOM_PREFIX):
            meta = self._custom_meta(model_id)
            return custom.catalog_entry(model_id, meta) if meta is not None else None
        return ALL_ENTRIES.get(model_id)

    def info(self, model_id: str) -> ModelInfo:
        e = self.entry(model_id)
        if e is None:
            raise KeyError(model_id)
        meta = self._gguf_meta(model_id) if model_id.startswith(GGUF_PREFIX) else None
        own = self._custom_meta(model_id)
        missing_folder = self._missing_folder(model_id)
        convert = self._needs_conversion(model_id)
        dl = self._downloads.get(model_id)
        if dl is not None:
            status, progress = "downloading", self._progress(dl)
        elif self.is_installed(model_id) or meta is not None or missing_folder:
            status, progress = "installed", None
        else:
            status, progress = "available", None
        reason = self._engine_reason(e.engine)
        if meta is not None and not reason and not Path(meta["path"]).is_file():
            reason = f"文件不存在：{meta['path']}"
        comps = components.manager()
        if missing_folder:
            reason = f"文件夹不存在：{missing_folder}"
        elif convert and not reason:
            reason = comps.unavailable_reason(CONVERT_ENGINE)
        needs = self._missing_component(model_id, e)
        needs_ref = ComponentRef(id=needs.id, name=needs.name, size_mb=needs.download_mb) if (
            needs is not None and comps.installable(needs)
        ) else None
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
            download_phase=dl.phase if dl is not None else None,  # type: ignore[arg-type]
            download_error=self._errors.get(model_id),
            unavailable_reason=reason,
            needs_component=needs_ref,
            kind=e.kind,  # type: ignore[arg-type]
            profile=e.profile,  # type: ignore[arg-type]
            quant=e.quant,
            can_translate=e.can_translate,
            imported=True if meta is not None or own is not None else None,
            file_path=(meta or own or {}).get("path"),
            needs_conversion=True if convert else None,
            remote=self.remote_ref(model_id),
        )

    def list(self) -> list[ModelInfo]:
        """语音识别模型（精选、用户自己的）、精选翻译模型、导入的 GGUF；后加入的按添加时间。"""
        ids = [*(e.id for e in CATALOG), *self.custom_ids(), *(e.id for e in LLM_CATALOG), *self._gguf_ids()]
        return [self.info(i) for i in ids]

    # ------------------------------------------------------------ 用户自己的语音识别模型

    def _custom_meta(self, model_id: str) -> dict | None:
        return custom.read_meta(self.home_for(model_id)) if model_id.startswith(CUSTOM_PREFIX) else None

    def custom_ids(self) -> list[str]:
        found = []
        for f in self.models_dir.glob(f"{CUSTOM_PREFIX}*/{custom.META_FILE}"):
            meta = self._custom_meta(f.parent.name)
            if meta is not None:
                found.append((meta.get("addedAt", 0), f.parent.name))
        return [i for _t, i in sorted(found)]

    def _missing_folder(self, model_id: str) -> str | None:
        """原地引用（或尚未转换）的本地文件夹已不存在时返回其路径。转换完成的模型不再需要原文件夹。"""
        meta = self._custom_meta(model_id)
        if meta is not None and meta.get("path") and not (meta["format"] == "whisper" and self._entry_installed(model_id)):
            if not (Path(meta["path"]) / "config.json").is_file():
                return meta["path"]

        # 手动导入的精选模型（及其辅助模型）只登记了文件夹的位置
        entry = self.entry(model_id)
        for entry_id in (model_id, *(entry.aux if entry is not None else ())):
            linked = self.linked_path(entry_id)
            if linked and not Path(linked).is_dir():
                return linked
        return None

    def _needs_conversion(self, model_id: str) -> bool:
        meta = self._custom_meta(model_id)
        return meta is not None and meta["format"] == "whisper" and not self._entry_installed(model_id)

    def _missing_component(self, model_id: str, entry: CatalogEntry) -> Component | None:
        """使用（或转换）该模型还缺少的运行组件。"""
        return components.manager().missing(CONVERT_ENGINE if self._needs_conversion(model_id) else entry.engine)

    def _resolve_source(self, entry: CatalogEntry, source: str) -> tuple[str, str]:
        """该条目实际使用的（下载源, 仓库名）。"""
        meta = self._custom_meta(entry.id)
        if meta is not None:
            return source_for_host(meta.get("host") or "", source), entry.repo
        return resolve_source(entry, source)

    async def _detect(self, path: str | None, repo: str | None, source: str) -> tuple[custom.Detected, Path | None, str | None, str | None]:
        """识别来源处的模型，返回（识别结果, 文件夹, 站点, 仓库名）。"""
        if bool(path) == bool(repo):
            raise CustomModelError("请选择模型文件夹或填写仓库名")
        if not is_known(source):
            raise ValueError(f"暂不支持的下载源：{source}")
        if path:
            folder = Path(path).expanduser().resolve()
            return await asyncio.to_thread(custom.detect_dir, folder), folder, None, None
        host, name = custom.parse_repo(repo or "")
        src = source_for_host(host, source)
        try:
            async with httpx.AsyncClient(timeout=30.0, headers={"User-Agent": "audioer-backend"}, follow_redirects=True) as client:
                files = await list_files(client, src, name)
                root = [f for f in files if "/" not in f[0]]
                config = await fetch_json(client, src, name, "config.json") if any(n == "config.json" for n, _s in root) else None
        except httpx.HTTPStatusError as exc:
            code = exc.response.status_code
            if code in (401, 403, 404):  # Hugging Face 对不存在的仓库也返回 401
                raise CustomModelError(f"找不到 {name}：请检查名称；需要登录或申请权限的仓库暂不支持，可自行下载后选择文件夹") from exc
            raise CustomModelError(f"下载源返回错误（{code}），请稍后重试或更换下载源") from exc
        except httpx.HTTPError as exc:
            raise CustomModelError(_friendly_error(f"{type(exc).__name__}: {exc}")) from exc
        except RuntimeError as exc:  # 魔搭用 200 + 错误信息表示仓库不存在
            raise CustomModelError(str(exc)) from exc
        return custom.detect(root, config), None, host, name

    async def inspect_custom(self, path: str | None, repo: str | None, source: str = "huggingface") -> CustomModelInfo:
        """识别用户自己的模型，不做任何改动。无法使用时抛出 ValueError（中文原因）。"""
        found, folder, _host, name = await self._detect(path, repo, source)
        comps = components.manager()
        needs = comps.missing(CONVERT_ENGINE if found.format == "whisper" else found.engine)
        return CustomModelInfo(
            format=found.format,  # type: ignore[arg-type]
            engine=found.engine,  # type: ignore[arg-type]
            name=custom.default_name(folder, name),
            languages=list(found.languages),  # type: ignore[arg-type]
            can_translate=found.can_translate,
            size_mb=round(found.size_bytes / 2**20, 1),
            aligner_mb=ALIGNER.size_mb if found.format == "qwen3-asr" and not self._entry_installed(ALIGNER.id) else None,
            needs_component=ComponentRef(id=needs.id, name=needs.name, size_mb=needs.download_mb) if needs is not None else None,
        )

    async def add_custom(
        self,
        path: str | None,
        repo: str | None,
        source: str = "huggingface",
        *,
        name: str = "",
        languages: list[str],
        can_translate: bool = False,
    ) -> ModelInfo:
        """登记用户自己的模型。本地文件夹原地引用；从仓库添加或需要转换的，随后由 download 完成。"""
        found, folder, host, repo_name = await self._detect(path, repo, source)
        model_id = custom.model_id(folder, host, repo_name)
        home = self.home_for(model_id)
        previous = self._custom_meta(model_id) or {}
        # 需要转换的本地文件夹：记下权重的大小与修改时间，内容更新后重新转换
        stamp = await asyncio.to_thread(custom.weights_stamp, folder) if folder and found.format == "whisper" else None
        if previous and (previous["format"] != found.format or previous.get("stamp") != stamp):
            # 同一文件夹 / 仓库的内容换成了另一种格式或更新过：之前的引用与转换结果不再适用，已加载的也要换掉
            for marker in (COMPLETE_MARKER, LINK_FILE):
                (home / marker).unlink(missing_ok=True)
            await asyncio.to_thread(self._before_delete, model_id)
        ready = self._entry_installed(model_id)
        meta = {
            "format": found.format,
            "path": str(folder) if folder is not None else None,
            "host": host,
            "repo": repo_name,
            "name": name.strip() or custom.default_name(folder, repo_name),
            "languages": list(languages),
            "canTranslate": can_translate,
            # 已转换的模型保持转换后的大小
            "sizeBytes": previous["sizeBytes"] if ready and previous.get("sizeBytes") else found.size_bytes,
            "addedAt": previous.get("addedAt") or int(time.time()),
            "stamp": stamp,
        }
        custom.write_meta(home, meta)
        if folder is not None and found.format != "whisper":
            (home / LINK_FILE).write_text(str(folder), encoding="utf-8")
            (home / COMPLETE_MARKER).write_text("ok", encoding="utf-8")
            await asyncio.to_thread(self._before_delete, model_id)  # 文件夹内容可能已更新：下次使用时重新加载
        info = self.info(model_id)
        self._publish(info)
        return info

    def remote_ref(self, model_id: str) -> RemoteServiceRef | None:
        """外部语音识别服务的地址等信息；其他模型返回 None。"""
        meta = self._custom_meta(model_id)
        if meta is None or meta["format"] != remote.REMOTE_FORMAT:
            return None
        return RemoteServiceRef(
            base_url=meta["baseUrl"], model=str(meta.get("model") or ""), live_partials=bool(meta.get("livePartials", True))
        )

    def add_remote(self, base_url: str, model: str, *, name: str = "", languages: list[str], live_partials: bool) -> ModelInfo:
        """登记外部语音识别服务（不检查能否连接）。同一地址的同一模型重复添加时更新名称、语言等信息。"""
        base_url, model = remote.normalize_base_url(base_url), model.strip()
        if not model:
            raise CustomModelError("请填写模型名")
        model_id = remote.model_id(base_url, model)
        home = self.home_for(model_id)
        meta = {
            "format": remote.REMOTE_FORMAT,
            "baseUrl": base_url,
            "model": model,
            "name": name.strip() or model[:MODEL_NAME_MAX],
            "languages": list(languages),
            "livePartials": live_partials,
            "addedAt": (self._custom_meta(model_id) or {}).get("addedAt") or int(time.time()),
        }
        custom.write_meta(home, meta)
        (home / COMPLETE_MARKER).write_text("ok", encoding="utf-8")
        self._before_delete(model_id)  # 下次使用时按新的信息重新创建
        info = self.info(model_id)
        self._publish(info)
        return info

    async def _wait_process(self, dl: _Download, proc, interval: float, on_tick: Callable[[], None] = lambda: None) -> None:
        """运行下载 / 转换子进程直到结束。取消或中途出错时结束它，否则它会继续写入，与下一次下载冲突。"""
        dl.proc = proc
        proc.start()
        try:
            while proc.is_alive() and not dl.cancelled:
                await asyncio.sleep(interval)
                on_tick()
        finally:
            if proc.is_alive():
                proc.terminate()
                await asyncio.to_thread(proc.join, 10)

    async def _convert(self, dl: _Download) -> None:
        """在子进程中把原版 Whisper 转换为 faster-whisper 格式。取消时直接返回，失败时抛出中文原因。"""
        home = self.home_for(dl.model_id)
        meta: dict = self._custom_meta(dl.model_id)  # type: ignore[assignment]
        source = Path(meta["path"]) if meta.get("path") else home / custom.SOURCE_DIR
        output = home / CONVERT_DIR
        error_file = home / ERROR_FILE
        error_file.unlink(missing_ok=True)
        await asyncio.to_thread(shutil.rmtree, output, True)  # 上次中断留下的
        if dl.cancelled:  # 清理期间点了取消：此时还没有可以结束的进程
            return
        dl.phase = "convert"
        self._publish(self.info(dl.model_id))
        proc = self._ctx.Process(target=custom.convert_worker, args=(str(source), str(output), str(error_file)), daemon=True)
        try:
            await self._wait_process(dl, proc, 0.2)
            if dl.cancelled:
                return
            if proc.exitcode != 0:
                detail = error_file.read_text(encoding="utf-8") if error_file.exists() else f"退出码 {proc.exitcode}"
                raise RuntimeError(f"格式转换失败：{_friendly_error(detail)}")
            found = await asyncio.to_thread(custom.detect_dir, output)
            for f in list(output.iterdir()):
                f.replace(home / f.name)
            # 名称等信息可能在转换期间被修改过，重新读取后只更新大小
            custom.write_meta(home, {**(self._custom_meta(dl.model_id) or meta), "sizeBytes": found.size_bytes})
            (home / COMPLETE_MARKER).write_text("ok", encoding="utf-8")
            await asyncio.to_thread(self._before_delete, dl.model_id)  # 重新转换的：下次使用时加载新的
            log.info("模型已转换：%s", source)
            await asyncio.to_thread(shutil.rmtree, home / custom.SOURCE_DIR, True)
        finally:
            await asyncio.to_thread(shutil.rmtree, output, True)

    # ------------------------------------------------------------ 翻译大模型（GGUF）

    def _gguf_meta(self, model_id: str) -> dict | None:
        try:
            meta = json.loads((self.home_for(model_id) / GGUF_IMPORT_FILE).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return meta if isinstance(meta, dict) and meta.get("path") else None

    def _gguf_ids(self) -> list[str]:
        found = []
        for f in self.models_dir.glob(f"{GGUF_PREFIX}*/{GGUF_IMPORT_FILE}"):
            meta = self._gguf_meta(f.parent.name)
            if meta is not None:
                found.append((meta.get("importedAt", 0), f.parent.name))
        return [i for _t, i in sorted(found)]

    @staticmethod
    def _gguf_entry(model_id: str, meta: dict) -> CatalogEntry:
        size_mb = round(float(meta.get("sizeBytes", 0)) / 2**20)
        return CatalogEntry(
            id=model_id,
            name=str(meta.get("name") or model_id),
            engine="llama.cpp",
            repo="",
            languages=(),
            recommended_for=(),
            size_mb=size_mb,
            # 经验估计：权重 + 上下文缓存与计算缓冲
            vram_mb=round(size_mb * 1.1 + 400),
            speed=0,
            accuracy=0,
            kind="llm",
            profile=meta.get("profile") or "generic",
            quant=meta.get("quant"),
        )

    def import_gguf(self, path: str) -> ModelInfo:
        """登记本地 GGUF 文件为翻译模型（原地引用，不复制）。同一文件重复导入会更新登记信息。"""
        target = Path(path).expanduser().resolve()
        if not target.is_file():
            raise ValueError(f"文件不存在：{target}")
        if target.suffix.lower() != ".gguf":
            raise ValueError("请选择 .gguf 文件")
        # llama.cpp 从第一片读取元数据并按文件名找齐其余分片；即使用户选中的是后面的分片，也登记第一片
        target, shards = _gguf_shards(target)
        try:
            gguf = read_gguf(target)
        except GgufError as exc:
            raise ValueError(f"无法读取 GGUF：{exc}") from exc
        if gguf.get_str("general.type") == "mmproj" or gguf.architecture == "clip":
            raise ValueError("这是多模态投影文件（mmproj），请选择模型本体的 GGUF")
        name, quant = gguf_display_name(target.name, gguf.display_name)
        if quant is None and isinstance(gguf.metadata.get("general.file_type"), int):
            quant = _FILE_TYPES.get(gguf.metadata["general.file_type"])  # type: ignore[index]
        model_id = GGUF_PREFIX + hashlib.sha1(str(target).lower().encode("utf-8")).hexdigest()[:12]
        home = self.home_for(model_id)
        home.mkdir(parents=True, exist_ok=True)
        previous = self._gguf_meta(model_id) or {}
        meta = {
            "path": str(target),
            "name": name,
            "quant": quant,
            "architecture": gguf.architecture,
            # 文件名与元数据一起识别档案（Index-Translate 的元数据名称只有 "2b"）
            "profile": match_profile(target.name, gguf.identity_text()),
            "sizeBytes": sum(p.stat().st_size for p in shards),
            "importedAt": previous.get("importedAt") or int(time.time()),
        }
        (home / GGUF_IMPORT_FILE).write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        info = self.info(model_id)
        self._publish(info)
        return info

    def llm_model(self, model_id: str) -> ServedModel:
        """内置服务要运行的模型文件。未知模型抛 KeyError，未安装 / 文件缺失抛 ValueError（中文原因）。"""
        entry = self.entry(model_id)
        if entry is None or entry.kind != "llm":
            raise KeyError(model_id)
        if model_id.startswith(GGUF_PREFIX):
            meta = self._gguf_meta(model_id) or {}
            path = Path(meta.get("path", ""))
        else:
            if not self.is_installed(model_id):
                raise ValueError(f"翻译模型 {entry.name} 尚未下载")
            path = self.dir_for(model_id) / entry.files[0]
        if not path.is_file():
            raise ValueError(f"模型文件不存在：{path}")
        return ServedModel(id=model_id, path=path, profile=entry.profile or "generic")

    # ------------------------------------------------------------ 多线程下载

    def _progress(self, dl: _Download) -> float | None:
        if dl.phase == "convert":
            return None
        if dl.phase == "component":
            return dl.component_progress
        current = dl.progress.value if dl.progress is not None else 0  # type: ignore[attr-defined]
        if not dl.total_bytes:
            return 0.0
        return max(0.0, min(0.999, (dl.done_before + current) / dl.total_bytes))

    async def download(
        self, model_id: str, source: str = "huggingface", threads: int = DEFAULT_THREADS, pypi: str = PYPI_OFFICIAL
    ) -> None:
        """开始下载（含辅助模型）。source 见 sources.SOURCES；选魔搭时魔搭上没有的条目改用 hf-mirror。

        引擎依赖的运行组件未安装时先安装组件（pypi 为其 PyPI 索引）；模型已下载、只缺组件时只安装组件。
        用户自己的原版 Whisper 模型下载后（本地文件夹则直接）转换格式。
        """
        entry = self.entry(model_id)
        if entry is None or model_id.startswith(GGUF_PREFIX):
            raise KeyError(model_id)
        comps = components.manager()
        component = self._missing_component(model_id, entry)
        if component is not None and not comps.installable(component):
            component = None  # 无法在应用内安装：由下面的不可用原因拦下
        if model_id in self._downloads or (self.is_installed(model_id) and component is None):
            return
        reason = self.info(model_id).unavailable_reason
        if reason:
            raise RuntimeError(reason)
        if not is_known(source):
            raise ValueError(f"暂不支持的下载源：{source}")
        threads = max(1, min(MAX_THREADS, threads))

        # 本地文件夹不用下载，只需转换（或只缺辅助模型）
        local = (self._custom_meta(model_id) or {}).get("path")
        entries = [e for e in self._entries_of(entry) if not self._entry_installed(e.id) and not (local and e.id == model_id)]
        dl = _Download(model_id=model_id, entries=entries, component=component, pypi=pypi)
        if component is not None:
            dl.phase = "component"
        self._downloads[model_id] = dl
        self._errors.pop(model_id, None)
        self._publish(self.info(model_id))
        dl.task = asyncio.create_task(self._run(dl, source, threads))

    async def _install_component(self, dl: _Download) -> None:
        """下载的第一步：安装模型依赖的运行组件；装好后刷新所有用到它的模型（它们不再显示“需安装组件”）。"""
        c: Component = dl.component  # type: ignore[assignment]

        def on_progress(p: float) -> None:
            dl.component_progress = p
            self._publish(self.info(dl.model_id))

        await components.manager().install(c, dl.pypi, on_progress, lambda: dl.cancelled)
        dl.phase = "files"
        for model_id in (*(e.id for e in CATALOG if e.engine in c.engines), *self.custom_ids()):
            if model_id != dl.model_id:
                self._publish(self.info(model_id))

    async def _run(self, dl: _Download, source: str, threads: int) -> None:
        try:
            if dl.component is not None:
                await self._install_component(dl)
            # 先列出所有条目的文件，得到准确的总大小；每个条目单独决定实际下载源（魔搭可能缺少辅助模型）
            listings: list[tuple[CatalogEntry, str, str, list[tuple[str, int]]]] = []
            # follow_redirects：魔搭的文件列表接口偶尔会重定向
            async with httpx.AsyncClient(timeout=30.0, headers={"User-Agent": "audioer-backend"}, follow_redirects=True) as client:
                for entry in dl.entries:
                    src, repo = self._resolve_source(entry, source)
                    files = await list_files(client, src, repo)
                    own = self._custom_meta(entry.id)
                    if own is not None:
                        files = custom.select_files(own["format"], files)
                    elif entry.files:
                        # GGUF 仓库含多种量化版本：只下载目录指定的文件
                        files = [f for f in files if f[0] in entry.files]
                        if len(files) != len(entry.files):
                            raise RuntimeError(f"下载源中找不到 {', '.join(entry.files)}")
                    listings.append((entry, src, repo, files))
            dl.total_bytes = sum(max(0, size) for *_rest, files in listings for _p, size in files)

            for entry, src, repo, files in listings:
                async with self._entry_lock(entry.id, dl):
                    if dl.cancelled:
                        return
                    # 等待期间可能已由另一个下载装好（共用的辅助模型）
                    if not self._entry_installed(entry.id):
                        await self._download_entry(dl, entry, src, repo, files, threads)
                    if dl.cancelled:
                        return
                dl.done_before += sum(max(0, size) for _p, size in files)
                dl.progress = None
            if self._needs_conversion(dl.model_id) and not dl.cancelled:
                await self._convert(dl)
        except InstallCancelled:
            pass
        except Exception as exc:
            log.exception("模型下载失败：%s", dl.model_id)
            self._errors[dl.model_id] = _friendly_error(f"{type(exc).__name__}: {exc}") if isinstance(
                exc, httpx.HTTPError
            ) else str(exc)
        finally:
            self._downloads.pop(dl.model_id, None)
            self._publish(self.info(dl.model_id))

    @contextlib.asynccontextmanager
    async def _entry_lock(self, entry_id: str, dl: _Download) -> AsyncIterator[None]:
        """独占一个条目的下载；等待期间下载被取消时立即返回（由调用方检查 dl.cancelled）。"""
        lock = self._entry_locks.setdefault(entry_id, asyncio.Lock())
        while not dl.cancelled:
            try:
                await asyncio.wait_for(lock.acquire(), 0.5)
            except TimeoutError:
                continue
            try:
                yield
            finally:
                lock.release()
            return
        yield

    async def _download_entry(
        self, dl: _Download, entry: CatalogEntry, src: str, repo: str, files: list[tuple[str, int]], threads: int
    ) -> None:
        """在子进程中下载一个条目并标记为已安装。取消时直接返回，失败时抛出中文原因。"""
        convert = self._needs_conversion(entry.id)  # 原始文件单独存放，转换成功后删除
        target = self.home_for(entry.id) / custom.SOURCE_DIR if convert else self.home_for(entry.id)
        target.mkdir(parents=True, exist_ok=True)
        (target / ERROR_FILE).unlink(missing_ok=True)
        (target / LINK_FILE).unlink(missing_ok=True)  # 重新下载则取消之前的导入链接
        dl.progress = self._ctx.Value("q", 0)
        proc = self._ctx.Process(
            target=_download_worker,
            args=(str(target), [(path, file_url(src, repo, path), size) for path, size in files], threads, dl.progress),
            daemon=True,
        )
        await self._wait_process(dl, proc, 0.5, lambda: self._publish(self.info(dl.model_id)))
        if dl.cancelled:
            return
        if proc.exitcode != 0:
            err_file = target / ERROR_FILE
            detail = err_file.read_text(encoding="utf-8") if err_file.exists() else f"退出码 {proc.exitcode}"
            raise RuntimeError(_friendly_error(detail))
        if entry.id.startswith(CUSTOM_PREFIX):
            await asyncio.to_thread(custom.detect_dir, target)  # 下载前只看过 config.json，这里再检查权重文件
        else:
            missing = validate_model_dir(entry, target)
            if missing:
                raise RuntimeError(f"下载完成但缺少文件：{', '.join(missing)}")
        if not convert:
            (target / COMPLETE_MARKER).write_text("ok", encoding="utf-8")
        log.info("模型已下载：%s（下载源 %s）", repo, src)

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
                    **page_urls(e),
                    "dir": str(home),
                    "requiredFiles": list(required_files(e)),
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
        if not problems:
            for e in self._entries_of(entry):
                _cleanup_download_leftovers(self.home_for(e.id))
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
        _cleanup_download_leftovers(home)  # 改成外部引用后，之前在线下载中断留下的分段不再有用
        info = self.info(model_id)
        self._publish(info)
        return info

    # ------------------------------------------------------------ 删除

    def _remove_entry(self, entry_id: str) -> None:
        """删除登记目录。手动导入的模型只删除登记，不动用户自己的文件。"""
        self._before_delete(entry_id)
        try:
            remove_dir(self.home_for(entry_id))
        except PermissionError as exc:
            raise ModelDeleteError("无法删除模型：文件正在使用或被其他程序占用，请稍后重试") from exc

    def delete(self, model_id: str) -> None:
        if model_id.startswith(GGUF_PREFIX):
            # 导入的 GGUF：只移除登记，不删除用户自己的文件；从列表中消失
            if self._gguf_meta(model_id) is None:
                raise KeyError(model_id)
            self._remove_entry(model_id)
            self._publish_removed(model_id)
            return
        entry = self.entry(model_id)
        if entry is None:
            raise KeyError(model_id)
        # 辅助模型只有在没有其它模型使用时才删除。正在下载的也算：它开始时看到辅助模型已安装就不会再下载，
        # 这时删掉的话，下载完仍然无法使用
        others = [o for o in (*CATALOG, *(self.entry(i) for i in self.custom_ids())) if o is not None and o.id != model_id]
        unused = [
            aux
            for aux in entry.aux
            if not any(aux in o.aux and (self._entry_installed(o.id) or o.id in self._downloads) for o in others)
        ]
        self._before_delete(model_id)  # 引擎同时占用着辅助模型的文件，先卸载
        try:
            # 模型本身最后删：前面的删除失败时它仍在列表中，用户可以再次删除
            for entry_id in (*unused, model_id):
                self._remove_entry(entry_id)
        except ModelDeleteError:
            self._publish(self.info(model_id))  # 辅助模型可能已经删掉
            raise
        self._errors.pop(model_id, None)
        if model_id.startswith(CUSTOM_PREFIX):
            self._publish_removed(model_id)  # 不在精选目录中，从列表中消失
        else:
            self._publish(self.info(model_id))

    async def shutdown(self) -> None:
        for model_id in list(self._downloads):
            await self.cancel(model_id)
