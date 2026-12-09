"""内置 llama-server 托管：用假的 llama-server 脚本（fake_llama_server.py）验证启停、切换、开放设置与故障处理。"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pytest

from audioer_backend.llm.runtime import LlamaRuntime
from audioer_backend.llm.server import LlamaServer, LlmServerError, ServedModel
from audioer_backend.translate import BuiltinTranslator, TranslationError
from audioer_backend.translate.profiles import GlossaryTerm

FAKE = Path(__file__).with_name("fake_llama_server.py")


def make_server(tmp_path: Path, monkeypatch, **env) -> tuple[LlamaServer, list[str]]:
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    models = {
        "a": ServedModel("a", tmp_path / "a.gguf", "index-translate"),
        "b": ServedModel("b", tmp_path / "b.gguf", "generic"),
    }
    changes: list[str] = []
    runtime = LlamaRuntime(tmp_path / "runtimes", lambda: None, unavailable_reason=lambda: None)

    def resolve(model_id: str) -> ServedModel:
        if model_id not in models:
            raise KeyError(model_id)
        return models[model_id]

    server = LlamaServer(
        runtime,
        resolve,
        tmp_path,
        lambda: changes.append("x"),
        command=lambda: [sys.executable, str(FAKE)],
        startup_timeout=20,
    )
    return server, changes


async def test_ensure_starts_server_and_builtin_translator_uses_model_profile(tmp_path, monkeypatch):
    record = tmp_path / "requests.jsonl"
    server, changes = make_server(tmp_path, monkeypatch, FAKE_LLAMA_RECORD=str(record), FAKE_LLAMA_LOAD_SECONDS="0.5")
    try:
        tr = BuiltinTranslator(server, "a", glossary=[GlossaryTerm("世界", "world")])
        assert await tr.translate("你好", source="zh", target="en", context=[]) == "<a>你好"
        info = server.info()
        assert info.status == "running" and info.model_id == "a"
        # 未开放时不返回地址与 Key
        assert info.base_url is None and info.api_key is None
        req = json.loads(record.read_text(encoding="utf-8").splitlines()[-1])
        argv = req["argv"]
        assert argv[argv.index("--host") + 1] == "127.0.0.1"
        assert "--reasoning" in argv and argv[argv.index("--sleep-idle-seconds") + 1] == "600"
        # 模型绑定 index-translate 档案：单条中文指令、温度 0
        assert [m["role"] for m in req["body"]["messages"]] == ["user"]
        assert req["body"]["temperature"] == 0.0
        assert changes  # 状态变化已推送
        await tr.aclose()
    finally:
        await server.shutdown()


async def test_switching_model_restarts_process(tmp_path, monkeypatch):
    server, _ = make_server(tmp_path, monkeypatch)
    try:
        ep_a = await server.ensure("a")
        pid_a = server._proc.pid  # type: ignore[union-attr]
        assert await server.ensure("a") == ep_a  # 同一模型不重启
        ep_b = await server.ensure("b")
        assert ep_b.model == "b" and ep_b.profile == "generic"
        assert server._proc.pid != pid_a  # type: ignore[union-attr]
    finally:
        await server.shutdown()


async def test_expose_uses_fixed_port_and_persisted_key(tmp_path, monkeypatch):
    from audioer_backend.llm.server import _free_port

    port = _free_port()
    server, _ = make_server(tmp_path, monkeypatch)
    try:
        await server.ensure("a")
        await server.update_config(idle_seconds=0, expose=True, port=port)  # 运行中：用新设置重启
        info = server.info()
        assert info.status == "running"
        assert info.base_url == f"http://127.0.0.1:{port}/v1" and info.api_key
        ep = await server.ensure("a")
        assert ep.base_url == info.base_url and ep.api_key == info.api_key
        saved = json.loads((tmp_path / "llm.json").read_text(encoding="utf-8"))
        assert saved["apiKey"] == info.api_key and saved["lastModelId"] == "a"
        assert saved["config"]["expose"] is True
    finally:
        await server.shutdown()

    # 重新创建（相当于后端重启）：设置与 Key 保留，开放模式下自动加载上次的模型
    again, _ = make_server(tmp_path, monkeypatch)
    try:
        await again.autostart()
        assert again.info().status == "running" and again.info().model_id == "a"
        assert again.info().api_key == info.api_key
    finally:
        await again.shutdown()


async def test_startup_failure_reports_log_tail(tmp_path, monkeypatch):
    server, _ = make_server(tmp_path, monkeypatch, FAKE_LLAMA_FAIL="1")
    with pytest.raises(LlmServerError, match="failed to load model"):
        await server.ensure("a")
    assert server.info().status == "error"
    # 经翻译器调用时转为 TranslationError（实时翻译只提示一次）
    with pytest.raises(TranslationError):
        await BuiltinTranslator(server, "a").translate("x", source="zh", target="en", context=[])


async def test_crash_is_detected_and_next_ensure_restarts(tmp_path, monkeypatch):
    import audioer_backend.llm.server as server_mod

    monkeypatch.setattr(server_mod, "WATCH_INTERVAL", 0.05)
    server, _ = make_server(tmp_path, monkeypatch)
    try:
        await server.ensure("a")
        server._proc.kill()  # type: ignore[union-attr]
        for _ in range(100):
            if server.info().status == "error":
                break
            await asyncio.sleep(0.05)
        assert server.info().status == "error" and "意外退出" in (server.info().error or "")
        await server.ensure("a")
        assert server.info().status == "running"
    finally:
        await server.shutdown()


async def test_remove_model_stops_server_and_unknown_model_is_rejected(tmp_path, monkeypatch):
    server, _ = make_server(tmp_path, monkeypatch)
    try:
        with pytest.raises(LlmServerError, match="未知"):
            await server.ensure("zzz")
        await server.ensure("a")
        proc = server._proc
        deleted: list[str] = []
        await server.remove_model("a", lambda: deleted.append("a"))
        assert deleted == ["a"]
        assert server.info().status == "stopped" and proc.poll() is not None  # type: ignore[union-attr]
        # 删除其它模型不影响运行中的服务
        await server.ensure("a")
        await server.remove_model("b", lambda: deleted.append("b"))
        assert server.info().status == "running" and server.model_id == "a"
    finally:
        await server.shutdown()


async def test_remove_model_while_loading_waits_then_stops(tmp_path, monkeypatch):
    """加载中删除：等加载结束后停止并删除，不会留下运行着已删除模型的进程。"""
    server, _ = make_server(tmp_path, monkeypatch, FAKE_LLAMA_LOAD_SECONDS="1")
    try:
        loading = asyncio.create_task(server.ensure("a"))
        while server.info().status != "starting":
            await asyncio.sleep(0.02)
        await server.remove_model("a", lambda: None)
        await loading  # 加载本身正常完成，随后被删除流程停止
        assert server.info().status == "stopped" and server._proc is None
    finally:
        await server.shutdown()


async def test_cancelled_start_kills_process(tmp_path, monkeypatch):
    """调用方在加载中被取消（如实时会话结束）：结束进程、状态回到 stopped，下次可正常启动。"""
    server, _ = make_server(tmp_path, monkeypatch, FAKE_LLAMA_LOAD_SECONDS="3")
    try:
        loading = asyncio.create_task(server.ensure("a"))
        while server._proc is None:
            await asyncio.sleep(0.02)
        proc = server._proc
        loading.cancel()
        with pytest.raises(asyncio.CancelledError):
            await loading
        assert server.info().status == "stopped" and server._proc is None
        for _ in range(100):  # 结束进程在线程池中进行
            if proc.poll() is not None:
                break
            await asyncio.sleep(0.05)
        assert proc.poll() is not None
        monkeypatch.setenv("FAKE_LLAMA_LOAD_SECONDS", "0")
        await server.ensure("a")
        assert server.info().status == "running"
    finally:
        await server.shutdown()


def test_check_requires_runtime_when_not_injected(tmp_path):
    runtime = LlamaRuntime(tmp_path / "runtimes", lambda: None, unavailable_reason=lambda: None)
    server = LlamaServer(runtime, lambda mid: ServedModel(mid, tmp_path / "x.gguf", "generic"), tmp_path, lambda: None)
    with pytest.raises(LlmServerError, match="推理程序未安装"):
        server.check("a")
