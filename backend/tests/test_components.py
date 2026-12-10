"""运行组件（按需安装的依赖）测试：用假的 uv 脚本代替真实安装，验证标记、进度、失败、取消，以及模型下载时先装组件。"""

import asyncio
import importlib.util
import json
import sys
import time
import uuid

import pytest

from audioer_backend import components
from audioer_backend.components import (
    MARKER,
    PYPI_OFFICIAL,
    Component,
    ComponentManager,
    InstallCancelled,
    normalize_pypi_index,
)
from audioer_backend.engines.manager import EngineManager, NoModelError
from audioer_backend.models import sources as sources_mod
from audioer_backend.models.store import COMPLETE_MARKER, ModelStore
from tests.test_models import FakeHub

# 假 uv：按命令行的 --target 写入一个包（模块名由环境变量给出），并往缓存目录写入 1 MB 模拟下载量
FAKE_UV = r"""
import os, sys, time
args = sys.argv[1:]
target = args[args.index("--target") + 1]
print("index", args[args.index("--index-url") + 1], "requirements", args[args.index("-r") + 1], flush=True)
cache = os.environ["UV_CACHE_DIR"]
os.makedirs(cache, exist_ok=True)
with open(os.path.join(cache, "blob"), "wb") as f:
    f.write(b"x" * 2**20)
time.sleep(float(os.environ.get("FAKE_UV_SLEEP", "0")))
if os.environ.get("FAKE_UV_FAIL"):
    print("error: hash mismatch for fakepkg", flush=True)
    sys.exit(2)
pkg = os.path.join(target, os.environ["FAKE_UV_MODULE"])
os.makedirs(pkg, exist_ok=True)
open(os.path.join(pkg, "__init__.py"), "w").close()
"""

MIRROR = "https://mirror.example/pypi/simple"


@pytest.fixture
def comp_env(tmp_path, monkeypatch):
    """可在应用内安装的“qwen”组件；为了复用假下载站的文件，让它被 faster-whisper 引擎依赖。"""
    module = f"audioer_fake_component_{uuid.uuid4().hex[:8]}"
    runtime = tmp_path / "runtime"
    runtime.mkdir()
    reqs = tmp_path / "components"
    reqs.mkdir()
    (reqs / "qwen.txt").write_text("fakepkg==1.0 \\\n    --hash=sha256:00\n", encoding="utf-8")
    script = tmp_path / "fake_uv.py"
    script.write_text(FAKE_UV, encoding="utf-8")
    monkeypatch.setenv("FAKE_UV_MODULE", module)
    monkeypatch.syspath_prepend(str(runtime))  # 打包版中运行环境目录在 PYTHONPATH 上
    comp = Component(id="qwen", name="Qwen3-ASR", module=module, engines=("faster-whisper",), download_mb=1)
    mgr = ComponentManager(runtime_dir=runtime, uv=[sys.executable, str(script)], requirements_dir=reqs, components=(comp,))
    monkeypatch.setattr(components, "_manager", mgr)
    return mgr, comp, runtime, reqs


def test_normalize_pypi_index():
    assert normalize_pypi_index(None) == PYPI_OFFICIAL
    assert normalize_pypi_index("  ") == PYPI_OFFICIAL
    assert normalize_pypi_index("https://mirrors.aliyun.com/pypi/simple/") == "https://mirrors.aliyun.com/pypi/simple"
    for bad in ("mirrors.aliyun.com/pypi/simple", "https://a b/simple", "https://x/simple?y=1", "file:///C:/wheels"):
        with pytest.raises(ValueError):
            normalize_pypi_index(bad)


def test_dev_environment_cannot_install_but_imports_count():
    """没有运行环境目录等变量（开发环境）：能导入即已安装；不能导入时给出 uv sync 的提示，模型不可下载。"""
    present = Component(id="qwen", name="Qwen3-ASR", module="json", engines=("qwen3-asr",), download_mb=1)
    absent = Component(id="qwen", name="Qwen3-ASR", module="no_such_module_xyz", engines=("qwen3-asr",), download_mb=1)
    assert ComponentManager(components=(present,)).missing("qwen3-asr") is None
    mgr = ComponentManager(components=(absent,))
    assert mgr.missing("qwen3-asr") is absent and not mgr.installable(absent)
    assert "uv sync --extra qwen" in (mgr.unavailable_reason("qwen3-asr") or "")
    assert mgr.missing("faster-whisper") is None  # 不依赖组件的引擎


async def test_install_writes_marker_and_makes_module_importable(comp_env):
    mgr, comp, runtime, _reqs = comp_env
    assert mgr.missing("faster-whisper") is comp
    assert mgr.unavailable_reason("faster-whisper") is None  # 可在应用内安装：不算不可用
    progress: list[float] = []
    await mgr.install(comp, MIRROR, progress.append)
    assert importlib.util.find_spec(comp.module) is not None
    assert mgr.missing("faster-whisper") is None
    marker = json.loads((runtime / MARKER.format(id="qwen")).read_text(encoding="utf-8"))
    assert marker["pypi"] == MIRROR
    assert MIRROR in (runtime / ".audioer-component-qwen.log").read_text(encoding="utf-8")
    assert not (runtime / ".audioer-component-cache").exists()  # 下载缓存已删除
    # 全机安装时运行环境旁边（安装目录根下）不可写：安装过程只能写运行环境目录本身
    assert sorted(p.name for p in runtime.parent.iterdir()) == ["components", "fake_uv.py", "runtime"]
    assert all(0 <= p < 1 for p in progress)
    # 再次安装直接返回（已装好）
    await mgr.install(comp, MIRROR)


async def test_changed_requirements_need_reinstall(comp_env):
    """应用升级改了组件清单：标记中的哈希对不上，视为未安装（下次使用时重装）。"""
    mgr, comp, runtime, reqs = comp_env
    await mgr.install(comp, MIRROR)
    (reqs / "qwen.txt").write_text("fakepkg==2.0 \\\n    --hash=sha256:11\n", encoding="utf-8")
    fresh = ComponentManager(runtime_dir=runtime, uv=mgr.uv, requirements_dir=reqs, components=(comp,))
    assert fresh.missing("faster-whisper") is comp


async def test_failed_install_reports_uv_output(comp_env, monkeypatch):
    mgr, comp, runtime, _reqs = comp_env
    monkeypatch.setenv("FAKE_UV_FAIL", "1")
    with pytest.raises(RuntimeError, match="hash mismatch"):
        await mgr.install(comp, MIRROR)
    assert not (runtime / MARKER.format(id="qwen")).exists()
    assert mgr.missing("faster-whisper") is comp


async def test_cancel_stops_uv(comp_env, monkeypatch):
    mgr, comp, _runtime, _reqs = comp_env
    monkeypatch.setenv("FAKE_UV_SLEEP", "30")
    t0 = time.monotonic()
    deadline = t0 + 1.0
    with pytest.raises(InstallCancelled):
        await mgr.install(comp, MIRROR, cancelled=lambda: time.monotonic() > deadline)
    assert time.monotonic() - t0 < 10
    assert mgr.missing("faster-whisper") is comp


# ---------------------------------------------------------------- 与模型下载的配合


@pytest.fixture
def comp_store(tmp_path, monkeypatch, comp_env):
    hub = FakeHub()
    monkeypatch.setitem(sources_mod.HF_ENDPOINTS, "test", hub.url)
    events = []
    s = ModelStore(tmp_path / "models", publish=events.append, engine_unavailable_reason=lambda e: None)
    yield s, events, hub, comp_env
    hub.close()


async def test_download_installs_component_before_model_files(comp_store):
    s, events, _hub, (mgr, comp, _runtime, _reqs) = comp_store
    mid = "whisper-large-v3-turbo"
    before = s.info(mid)
    assert before.needs_component is not None and before.needs_component.id == "qwen"
    await s.download(mid, source="test", threads=4, pypi=MIRROR)
    await asyncio.wait_for(s._downloads[mid].task, 120)
    phases = [e.download_phase for e in events if e.id == mid and e.download_phase]
    assert phases[0] == "component" and "files" in phases
    after = s.info(mid)
    assert after.status == "installed" and after.needs_component is None and after.download_error is None
    assert mgr.missing("faster-whisper") is None
    # 同样依赖该组件的其他模型也已刷新（不再显示需安装组件）
    assert any(e.id == "whisper-large-v3" and e.needs_component is None for e in events)


async def test_installed_model_missing_component_only_installs_component(comp_store):
    """模型文件已在（如运行环境重装后），只缺组件：识别不可用；“下载”只安装组件，不访问模型下载源。"""
    s, _events, hub, (_mgr, _comp, _runtime, _reqs) = comp_store
    mid = "whisper-large-v3-turbo"
    home = s.home_for(mid)
    home.mkdir(parents=True)
    (home / COMPLETE_MARKER).write_text("ok", encoding="utf-8")
    engines = EngineManager(s, "cpu")
    assert s.info(mid).status == "installed" and s.info(mid).needs_component is not None
    assert not engines.usable(mid)
    with pytest.raises(NoModelError, match="安装运行组件"):
        engines.resolve(mid, "en")
    await s.download(mid, source="test", threads=4, pypi=MIRROR)
    await asyncio.wait_for(s._downloads[mid].task, 60)
    assert hub.api_calls == []
    assert s.info(mid).needs_component is None and engines.usable(mid)


async def test_cancel_during_component_install(comp_store, monkeypatch):
    s, _events, _hub, (mgr, comp, _runtime, _reqs) = comp_store
    monkeypatch.setenv("FAKE_UV_SLEEP", "30")
    mid = "whisper-large-v3-turbo"
    await s.download(mid, source="test", threads=4, pypi=MIRROR)
    await asyncio.sleep(0.8)
    assert s.info(mid).download_phase == "component"
    await asyncio.wait_for(s.cancel(mid), 15)
    info = s.info(mid)
    assert info.status == "available" and info.download_error is None
    assert mgr.missing("faster-whisper") is comp
