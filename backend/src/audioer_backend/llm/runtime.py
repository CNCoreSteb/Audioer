"""llama.cpp 推理程序（llama-server.exe）的安装与定位。

- 版本固定为 LLAMA_CPP_BUILD，下载官方 Windows CUDA 12.4 构建并校验 SHA-256（升级时同时更新三个常量）。
- 不下载官方另附的 CUDA 运行库包（cudart-llama-*.zip，约 373 MB）：后端依赖的 torch（cu126）已自带
  cudart64_12 / cublas64_12 / cublasLt64_12，启动 llama-server 时把 torch/lib 加入 PATH 即可（实测可用）。
  没有 NVIDIA 显卡时 llama.cpp 自动退回 CPU 后端（压缩包内含各指令集的 CPU 实现）。
- 安装到 <数据目录>/runtimes/llama.cpp-<版本>/；可经 AUDIOER_LLAMA_CPP_DIR 指定预装目录（只读，不可卸载；
  主进程发现 exe 旁有 llama.cpp/ 时设置，供无法联网的机器手动放入）。
- 下载复用模型下载器（多线程分段、断点续传）；取消后已下载的分段保留，下次继续。
- 国内网络可经 GitHub 加速代理下载（前缀 + 原始地址，如 https://gh-proxy.com/https://github.com/...），
  由前端“下载源”设置传入；内容仍按 SHA-256 校验，代理无法篡改。AUDIOER_LLAMA_CPP_URL 优先于代理（测试用）。
"""

from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import logging
import os
import platform
import re
import shutil
import sys
import threading
import zipfile
from pathlib import Path, PurePosixPath
from typing import Callable

import httpx

from ..files import purge_removed, remove_dir
from ..schemas import LlmRuntimeInfo
from ..models.downloader import DownloadCancelled, download_file

log = logging.getLogger(__name__)

LLAMA_CPP_BUILD = "b13098"
LLAMA_CPP_ASSET = f"llama-{LLAMA_CPP_BUILD}-bin-win-cuda-12.4-x64.zip"
LLAMA_CPP_SHA256 = "40c89baee4527e60255b8d58d7ebe471c86ddbfac220e85d9ce7815ec3762c48"
LLAMA_CPP_SIZE = 377_014_662
LLAMA_CPP_URL = f"https://github.com/ggml-org/llama.cpp/releases/download/{LLAMA_CPP_BUILD}/{LLAMA_CPP_ASSET}"

SERVER_EXE = "llama-server.exe"

_PROXY_RE = re.compile(r"^https?://[^\s/?#]+(/[^\s?#]*)?$")


def normalize_github_proxy(raw: str | None) -> str | None:
    """校验并规范化 GitHub 加速代理前缀（用法：前缀 + 原始 GitHub 地址）；空值表示直连 GitHub。"""
    if raw is None or not raw.strip():
        return None
    prefix = raw.strip()
    if not _PROXY_RE.match(prefix):
        raise ValueError(f"GitHub 代理地址无效（需以 http:// 或 https:// 开头）：{prefix}")
    return prefix if prefix.endswith("/") else prefix + "/"
COMPLETE_MARKER = ".audioer-complete"
DOWNLOAD_THREADS = 8
PUBLISH_INTERVAL = 0.5


def platform_unavailable_reason() -> str | None:
    if sys.platform != "win32" or platform.machine().lower() not in ("amd64", "x86_64"):
        return "内置推理目前只支持 Windows x64"
    return None


def cuda_library_dirs() -> list[Path]:
    """torch 自带的 CUDA 运行库目录（不导入 torch，只定位包目录）。"""
    try:
        spec = importlib.util.find_spec("torch")
    except (ImportError, ValueError):
        return []
    if spec is None or not spec.submodule_search_locations:
        return []
    lib = Path(next(iter(spec.submodule_search_locations))) / "lib"
    return [lib] if lib.is_dir() else []


def _sha256(path: Path, cancel: threading.Event) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(4 << 20):
            if cancel.is_set():
                raise DownloadCancelled
            h.update(chunk)
    return h.hexdigest()


class LlamaRuntime:
    def __init__(
        self,
        runtimes_dir: Path,
        on_change: Callable[[], None],
        *,
        url: str | None = None,
        sha256: str = LLAMA_CPP_SHA256,
        size: int = LLAMA_CPP_SIZE,
        bundled_dir: Path | None = None,
        unavailable_reason: Callable[[], str | None] = platform_unavailable_reason,
    ) -> None:
        self.runtimes_dir = runtimes_dir
        purge_removed(runtimes_dir)
        self._on_change = on_change
        # 显式指定的下载地址（参数或环境变量）优先，不再套用 GitHub 代理
        self._url_override = url or os.environ.get("AUDIOER_LLAMA_CPP_URL") or None
        self._url = self.download_url(None)
        self._sha256 = sha256
        self._size = size
        env_dir = os.environ.get("AUDIOER_LLAMA_CPP_DIR")
        self._bundled_dir = bundled_dir or (Path(env_dir) if env_dir else None)
        self._unavailable_reason = unavailable_reason
        self._installing = False
        self._done = 0  # 本次安装已下载的字节数
        self._error: str | None = None
        self._cancel = threading.Event()
        self._task: asyncio.Task | None = None

    # ------------------------------------------------------------ 定位

    @property
    def install_dir(self) -> Path:
        return self.runtimes_dir / f"llama.cpp-{LLAMA_CPP_BUILD}"

    @property
    def bundled(self) -> bool:
        return self._bundled_dir is not None and (self._bundled_dir / SERVER_EXE).is_file()

    def executable(self) -> Path | None:
        """llama-server.exe 路径；未安装时为 None。预装目录优先。"""
        if self.bundled:
            return self._bundled_dir / SERVER_EXE  # type: ignore[operator]
        if (self.install_dir / COMPLETE_MARKER).is_file() and (self.install_dir / SERVER_EXE).is_file():
            return self.install_dir / SERVER_EXE
        return None

    @property
    def installed(self) -> bool:
        return self.executable() is not None

    def previous_version(self) -> str | None:
        """应用升级改了推理程序版本后，之前安装的旧版本（完整安装过的 llama.cpp-<版本> 目录）。

        当前版本未安装时前端据此自动安装新版本（用户之前用过内置翻译），装好后由 _remove_old_builds 删除旧版本。
        """
        if self.bundled or self.installed:
            return None
        for d in sorted(self.runtimes_dir.glob("llama.cpp-*"), reverse=True):
            if d != self.install_dir and (d / COMPLETE_MARKER).is_file() and (d / SERVER_EXE).is_file():
                return d.name.removeprefix("llama.cpp-")
        return None

    def info(self) -> LlmRuntimeInfo:
        reason = self._unavailable_reason()
        if reason:
            status = "unsupported"
        elif self._installing:
            status = "installing"
        elif self.installed:
            status = "installed"
        elif self._error:
            status = "error"
        else:
            status = "missing"
        return LlmRuntimeInfo(
            status=status,  # type: ignore[arg-type]
            version=LLAMA_CPP_BUILD,
            size_mb=round(self._size / 2**20, 1),
            progress=min(0.999, self._done / self._size) if self._installing and self._size > 0 else None,
            error=self._error if status == "error" else None,
            unavailable_reason=reason,
            bundled=True if self.bundled else None,
            previous_version=self.previous_version() if status == "missing" else None,
        )

    # ------------------------------------------------------------ 安装

    def download_url(self, github_proxy: str | None) -> str:
        """实际下载地址：指定了地址时用它，否则为官方地址，给了代理前缀时经代理下载。"""
        if self._url_override:
            return self._url_override
        return f"{github_proxy}{LLAMA_CPP_URL}" if github_proxy else LLAMA_CPP_URL

    async def install(self, github_proxy: str | None = None) -> None:
        """开始安装（后台进行，进度经 on_change 推送）。已安装或正在安装时直接返回。

        github_proxy 为已规范化的代理前缀（normalize_github_proxy），None 表示直连 GitHub。
        """
        reason = self._unavailable_reason()
        if reason:
            raise RuntimeError(reason)
        if self._installing or self.installed:
            return
        self._url = self.download_url(github_proxy)
        log.info("安装 llama.cpp %s，下载地址：%s", LLAMA_CPP_BUILD, self._url)
        self._installing = True
        self._done = 0
        self._error = None
        self._cancel = threading.Event()
        self._on_change()
        self._task = asyncio.create_task(self._run())

    async def _run(self) -> None:
        worker = asyncio.create_task(asyncio.to_thread(self._install_blocking, self._cancel))
        try:
            # 下载在线程中进行，这里定期推送进度
            while not worker.done():
                await asyncio.wait({worker}, timeout=PUBLISH_INTERVAL)
                self._on_change()
            await worker
            log.info("llama.cpp %s 已安装：%s", LLAMA_CPP_BUILD, self.install_dir)
        except DownloadCancelled:
            log.info("已取消安装 llama.cpp")
        except Exception as exc:  # noqa: BLE001 - 失败原因展示给用户
            log.exception("安装 llama.cpp 失败")
            from ..models.store import _friendly_error

            self._error = _friendly_error(f"{type(exc).__name__}: {exc}")
        finally:
            self._installing = False
            self._on_change()

    def _install_blocking(self, cancel: threading.Event) -> None:
        self.runtimes_dir.mkdir(parents=True, exist_ok=True)
        download_dir = self.runtimes_dir / ".download"
        archive = download_dir / LLAMA_CPP_ASSET

        def on_bytes(n: int) -> None:
            self._done += n

        # 系统证书已在后端启动时注入（__main__），与模型下载一致
        timeout = httpx.Timeout(30.0, read=60.0)
        limits = httpx.Limits(max_connections=DOWNLOAD_THREADS + 4, max_keepalive_connections=DOWNLOAD_THREADS + 4)
        with httpx.Client(timeout=timeout, limits=limits, headers={"User-Agent": "audioer-backend"}) as client:
            download_file(client, self._url, archive, self._size, threads=DOWNLOAD_THREADS, on_bytes=on_bytes, cancel=cancel)

        digest = _sha256(archive, cancel)
        if digest != self._sha256:
            archive.unlink(missing_ok=True)  # 损坏的文件不保留，下次重新下载
            raise RuntimeError(f"安装包校验失败（SHA-256 不符：{digest[:12]}…），请重试")

        # 先解压到临时目录，完整后再改名，避免中断留下半个目录
        staging = self.runtimes_dir / f".extract-{LLAMA_CPP_BUILD}"
        shutil.rmtree(staging, ignore_errors=True)
        root = staging.resolve()
        with zipfile.ZipFile(archive) as zf:
            for member in zf.infolist():
                if cancel.is_set():
                    raise DownloadCancelled
                # 防目录穿越：只允许解压到 staging 内（按路径层级比较，不能用字符串前缀——
                # 同名前缀的兄弟目录如 .extract-xxx-evil 也会通过前缀判断）
                name = PurePosixPath(member.filename.replace("\\", "/"))
                target = (staging / member.filename).resolve()
                if name.is_absolute() or ":" in member.filename or not target.is_relative_to(root):
                    raise RuntimeError(f"安装包内含非法路径：{member.filename}")
                zf.extract(member, staging)
        if not (staging / SERVER_EXE).is_file():
            raise RuntimeError(f"安装包中没有 {SERVER_EXE}")
        (staging / COMPLETE_MARKER).write_text(LLAMA_CPP_BUILD, encoding="utf-8")
        shutil.rmtree(self.install_dir, ignore_errors=True)
        staging.replace(self.install_dir)
        shutil.rmtree(download_dir, ignore_errors=True)
        self._remove_old_builds()

    def _remove_old_builds(self) -> None:
        """升级后清理旧版本目录（启动时旧版本不会在运行）。"""
        for d in self.runtimes_dir.glob("llama.cpp-*"):
            if d != self.install_dir and d.is_dir():
                shutil.rmtree(d, ignore_errors=True)

    async def cancel(self) -> None:
        if not self._installing:
            return
        self._cancel.set()
        if self._task is not None:
            await asyncio.gather(self._task, return_exceptions=True)

    def remove(self) -> None:
        """卸载已下载的推理程序（预装的不能卸载）。调用方需先停止服务。"""
        if self._installing:
            raise RuntimeError("正在安装，请先取消")
        try:
            remove_dir(self.install_dir)
        except PermissionError as exc:
            raise RuntimeError("无法卸载推理程序：文件被其他程序占用，请稍后重试") from exc
        shutil.rmtree(self.runtimes_dir / ".download", ignore_errors=True)
        self._error = None
        self._on_change()

    async def shutdown(self) -> None:
        await self.cancel()


def install_to(
    target: Path,
    on_progress: Callable[[int, int], None] | None = None,
    *,
    url: str | None = None,
    sha256: str = LLAMA_CPP_SHA256,
    size: int = LLAMA_CPP_SIZE,
    unavailable_reason: Callable[[], str | None] = platform_unavailable_reason,
    github_proxy: str | None = None,
) -> None:
    """把固定版本的 llama.cpp 安装到 target（生成预装目录用，安装后 llama-server.exe 直接位于 target 下）。

    与应用内安装走同一套下载、校验、解压逻辑：先装到 target 旁的临时目录，成功后整体改名为 target。
    on_progress(已下载字节, 总字节)。运行时经环境变量 AUDIOER_LLAMA_CPP_DIR 指向 target 即视为预装。
    github_proxy 为 GitHub 加速代理前缀（可不规范，内部校验），None 表示直连 GitHub。
    """
    reason = unavailable_reason()
    if reason:
        raise RuntimeError(reason)
    work = target.parent / f".{target.name}.work"
    shutil.rmtree(work, ignore_errors=True)
    # bundled_dir 指向不存在的目录：忽略当前环境里的 AUDIOER_LLAMA_CPP_DIR，始终真正安装
    rt = LlamaRuntime(work, lambda: None, url=url, sha256=sha256, size=size, bundled_dir=work / "none")
    rt._url = rt.download_url(normalize_github_proxy(github_proxy))
    stop = threading.Event()
    reporter: threading.Thread | None = None
    if on_progress is not None:
        def report() -> None:
            while not stop.wait(1.0):
                on_progress(rt._done, rt._size)

        reporter = threading.Thread(target=report, daemon=True)
        reporter.start()
    try:
        rt._install_blocking(threading.Event())
        shutil.rmtree(target, ignore_errors=True)
        rt.install_dir.replace(target)
    finally:
        stop.set()
        if reporter is not None:
            reporter.join()
        shutil.rmtree(work, ignore_errors=True)
