"""按需安装的运行组件（打包版）。

精简版首次运行安装、完整版预装的运行环境只含基础依赖。只有个别引擎用到、体积又较大的依赖拆成“运行组件”，
第一次下载用到它的模型时再安装（与下载翻译模型时顺带安装 llama.cpp 同理）：

  qwen   Qwen3-ASR：qwen-asr 及其连带依赖（transformers、librosa、gradio、nagisa 等 57 个包，
         下载约 180 MB，安装后约 430 MB）

打包时 package.mjs 把 uv.lock 导出的清单拆成基础清单（resources/backend/requirements.txt）
与各组件清单（resources/backend/components/<id>.txt，只含基础清单里没有的包，带哈希）。
两份清单出自同一次依赖解析，共有依赖的版本完全一致，因此组件以 --no-deps 叠加安装到运行环境目录即可。

主进程启动打包版后端时经环境变量告知：
  AUDIOER_RUNTIME_DIR      运行环境目录（site-packages，组件也装在这里）
  AUDIOER_UV               附带的 uv.exe
  AUDIOER_COMPONENTS_DIR   组件清单目录
开发时（uv run --extra qwen）没有这些变量：组件随开发环境安装，只按模块能否导入判断；缺失时提示 uv sync。
"""

from __future__ import annotations

import asyncio
import hashlib
import importlib
import importlib.util
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from .llm.process import KillOnCloseJob

log = logging.getLogger(__name__)


# 默认的 PyPI 索引（直连）；国内镜像由前端按全局下载源设置传入
PYPI_OFFICIAL = "https://pypi.org/simple"
_INDEX_RE = re.compile(r"^https?://[^\s/?#]+(/[^\s?#]*)?$")


def normalize_pypi_index(raw: str | None) -> str:
    """校验 PyPI 索引地址（http(s)，不含空白、查询参数）；为空时用官方源。无效时抛 ValueError。"""
    value = (raw or "").strip()
    if not value:
        return PYPI_OFFICIAL
    if not _INDEX_RE.match(value):
        raise ValueError(f"PyPI 索引地址无效：{value}")
    return value.rstrip("/")


class InstallCancelled(Exception):
    """组件安装被取消（下载被取消时）。"""


@dataclass(frozen=True)
class Component:
    id: str
    name: str
    module: str  # 能导入即视为已装（打包版另需标记文件与清单一致）
    engines: tuple[str, ...]  # 依赖它的引擎
    download_mb: int  # 下载量（约），用于显示与估算安装进度


COMPONENTS: tuple[Component, ...] = (
    # whisper-convert：转换用户自己的原版 Whisper 模型要用其中的 transformers（见 models/custom.py 的 CONVERT_ENGINE）
    Component(id="qwen", name="Qwen3-ASR", module="qwen_asr", engines=("qwen3-asr", "whisper-convert"), download_mb=180),
)

# 安装完成后写入运行环境目录，记录组件清单的哈希：清单变化（应用升级改了依赖）视为未安装。
# 打包版启动时主进程会把装过的组件随运行环境一并增量更新并按同一格式改写标记（app/src/main/runtime-update.ts），
# 这里的检查是兜底：仍不一致时下次使用时重装
MARKER = ".audioer-component-{id}.json"
# 安装输出写入的日志（失败时取末尾几行作为原因）
LOG_FILE = ".audioer-component-{id}.log"


def _file_hash(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:16]


def _dir_size_mb(path: Path) -> float:
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass  # 正在写入或已删除
    return total / 2**20


class ComponentManager:
    def __init__(
        self,
        runtime_dir: Path | None = None,
        uv: list[str] | None = None,
        requirements_dir: Path | None = None,
        python: str = sys.executable,
        components: tuple[Component, ...] = COMPONENTS,
    ) -> None:
        """uv 为命令前缀（测试可传入 [python, 假 uv 脚本]）；三者都给出且清单存在时才能在应用内安装组件。"""
        self.runtime_dir = runtime_dir
        self.uv = uv
        self.requirements_dir = requirements_dir
        self.python = python
        self.components = components
        self._installed: dict[str, bool] = {}  # 是否已安装的缓存，安装后刷新
        self._locks: dict[str, asyncio.Lock] = {}
        self._procs: dict[str, subprocess.Popen] = {}
        self._job: KillOnCloseJob | None = None

    @classmethod
    def from_env(cls) -> ComponentManager:
        runtime = os.environ.get("AUDIOER_RUNTIME_DIR")
        uv = os.environ.get("AUDIOER_UV")
        reqs = os.environ.get("AUDIOER_COMPONENTS_DIR")
        return cls(
            runtime_dir=Path(runtime) if runtime else None,
            uv=[uv] if uv else None,
            requirements_dir=Path(reqs) if reqs else None,
        )

    # ------------------------------------------------------------ 查询

    def for_engine(self, engine: str) -> Component | None:
        return next((c for c in self.components if engine in c.engines), None)

    def requirements(self, c: Component) -> Path | None:
        return self.requirements_dir / f"{c.id}.txt" if self.requirements_dir is not None else None

    def installable(self, c: Component) -> bool:
        """能否在应用内安装（打包版）。"""
        req = self.requirements(c)
        return self.runtime_dir is not None and self.uv is not None and req is not None and req.is_file()

    def installed(self, c: Component) -> bool:
        cached = self._installed.get(c.id)
        if cached is None:
            cached = self._installed[c.id] = self._check_installed(c)
        return cached

    def _check_installed(self, c: Component) -> bool:
        if importlib.util.find_spec(c.module) is None:
            return False
        if not self.installable(c):
            return True  # 开发环境：能导入即可
        try:
            marker = json.loads((self.runtime_dir / MARKER.format(id=c.id)).read_text(encoding="utf-8"))  # type: ignore[operator]
        except (OSError, ValueError):
            return False
        return marker.get("requirements") == _file_hash(self.requirements(c))  # type: ignore[arg-type]

    def missing(self, engine: str) -> Component | None:
        """引擎依赖的组件尚未安装时返回该组件（不论能否在应用内安装）。"""
        c = self.for_engine(engine)
        return c if c is not None and not self.installed(c) else None

    def unavailable_reason(self, engine: str) -> str | None:
        """组件缺失且无法在应用内安装（开发环境）时的原因；可在应用内安装时返回 None（下载模型时自动安装）。"""
        c = self.missing(engine)
        if c is None or self.installable(c):
            return None
        return f"未安装 {c.name} 依赖（uv sync --extra {c.id}）"

    # ------------------------------------------------------------ 安装

    async def install(
        self,
        c: Component,
        pypi: str,
        on_progress: Callable[[float], None] = lambda _p: None,
        cancelled: Callable[[], bool] = lambda: False,
    ) -> None:
        """用附带的 uv 把组件清单装进运行环境目录（带哈希校验）。同一组件同时只装一次，后来者等待后直接返回。

        取消时结束 uv 并抛出 InstallCancelled；失败抛出 RuntimeError（中文原因）。
        """
        if not self.installable(c):
            raise RuntimeError(f"当前环境无法安装 {c.name} 运行组件，请运行 uv sync --extra {c.id}")
        lock = self._locks.setdefault(c.id, asyncio.Lock())
        async with lock:
            self._installed.pop(c.id, None)
            if self.installed(c):
                return
            await self._install(c, pypi, on_progress, cancelled)

    async def _install(
        self, c: Component, pypi: str, on_progress: Callable[[float], None], cancelled: Callable[[], bool]
    ) -> None:
        runtime: Path = self.runtime_dir  # type: ignore[assignment]
        req: Path = self.requirements(c)  # type: ignore[assignment]
        # 下载缓存放在运行环境目录内（与日志、标记文件一样以 .audioer-component 开头，不是合法的包名，不影响导入）：
        # 全机安装时只有运行环境目录对普通用户可写，它旁边（安装目录根下）不可写；同一磁盘还能以硬链接安装，
        # 结束后删除缓存不影响已装的文件
        cache = runtime / ".audioer-component-cache"
        log_path = runtime / LOG_FILE.format(id=c.id)
        cmd = [
            *self.uv,  # type: ignore[misc]
            "pip", "install",
            "--python", self.python,
            "--target", str(runtime),
            "--no-deps", "--require-hashes",
            "--index-url", pypi,
            "-r", str(req),
        ]  # fmt: skip
        env = {
            **os.environ,
            "UV_CACHE_DIR": str(cache),
            "UV_LINK_MODE": "hardlink",
            "UV_NO_PROGRESS": "1",
            # 使用系统证书库：网络中有 HTTPS 检查（安全软件 / 代理）时，其根证书只在系统证书库里
            "UV_NATIVE_TLS": "1",
            "UV_HTTP_TIMEOUT": "120",
            "NO_COLOR": "1",
        }
        log.info("安装运行组件 %s（PyPI：%s）", c.name, pypi)
        cache.mkdir(parents=True, exist_ok=True)
        flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
        with log_path.open("w", encoding="utf-8", errors="replace") as out:
            proc = subprocess.Popen(cmd, stdout=out, stderr=subprocess.STDOUT, env=env, creationflags=flags)
        # 后端崩溃时随之结束，不留下继续改动运行环境的 uv
        self._job = self._job or KillOnCloseJob()
        self._job.assign(proc)
        self._procs[c.id] = proc
        started = time.monotonic()
        try:
            while proc.poll() is None:
                if cancelled():
                    proc.kill()
                    await asyncio.to_thread(proc.wait)
                    raise InstallCancelled
                # 进度按已下载到缓存的大小估算（安装阶段几乎不耗时）
                on_progress(min(0.99, _dir_size_mb(cache) / c.download_mb))
                await asyncio.sleep(0.5)
            if proc.returncode != 0:
                tail = log_path.read_text(encoding="utf-8", errors="replace").strip().splitlines()[-6:]
                raise RuntimeError(f"{c.name} 运行组件安装失败（uv 退出码 {proc.returncode}）：" + " / ".join(tail))
            (runtime / MARKER.format(id=c.id)).write_text(
                json.dumps({"requirements": _file_hash(req), "pypi": pypi, "installedAt": int(time.time())}),
                encoding="utf-8",
            )
        finally:
            self._procs.pop(c.id, None)
            await asyncio.to_thread(shutil.rmtree, cache, True)
        # 新装的包需要刷新导入系统的目录缓存才能被找到
        importlib.invalidate_caches()
        self._installed.pop(c.id, None)
        if not self.installed(c):
            raise RuntimeError(f"{c.name} 运行组件安装后仍无法导入 {c.module}")
        log.info("运行组件 %s 已安装（%.0f 秒）", c.name, time.monotonic() - started)


_manager = ComponentManager.from_env()


def manager() -> ComponentManager:
    """进程内唯一的组件管理器（由环境变量配置；测试可替换 _manager）。"""
    return _manager
