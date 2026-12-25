"""内置 llama-server 托管：用假的 llama-server 脚本（fake_llama_server.py）验证启停、切换、开放设置与故障处理。"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pytest

from audioer_backend.llm.runtime import LlamaRuntime
from audioer_backend.llm.server import LlamaServer, LlmServerError, LlmStoppedError, ServedModel
from audioer_backend.translate import BuiltinTranslator, TranslationError
from audioer_backend.translate.profiles import GlossaryTerm

FAKE = Path(__file__).with_name("fake_llama_server.py")


def make_server(
    tmp_path: Path, monkeypatch, *, free_vram: int | None = None, startup_timeout: float = 20, **env
) -> tuple[LlamaServer, list[str]]:
    """free_vram：假装的空闲显存（MB），None 表示没有 CUDA（测试不依赖真实显卡）。"""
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
        startup_timeout=startup_timeout,
        free_vram_mb=lambda: free_vram,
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
        # 放到 GPU 的层数交给 llama.cpp 按空闲显存决定
        assert argv[argv.index("-ngl") + 1] == "auto"
        assert info.low_vram is None  # 没有 CUDA 时不检查显存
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


async def test_api_key_starting_with_dash_is_passed_as_value(tmp_path, monkeypatch):
    """随机生成的 Key 可能以 "-" 开头：仍作为 --api-key 的取值传给 llama-server，服务正常启动"""
    from audioer_backend.llm import server as server_mod

    monkeypatch.setattr(server_mod.secrets, "token_urlsafe", lambda n=None: "-leading-dash-key")
    server, _ = make_server(tmp_path, monkeypatch)
    try:
        await server.update_config(idle_seconds=0, expose=True, port=server_mod._free_port())
        ep = await server.ensure("a")
        assert server.info().status == "running" and ep.api_key == "-leading-dash-key"
    finally:
        await server.shutdown()


async def test_startup_failure_reports_log_tail(tmp_path, monkeypatch):
    server, _ = make_server(tmp_path, monkeypatch, FAKE_LLAMA_FAIL="1")
    with pytest.raises(LlmServerError, match="failed to load model"):
        await server.ensure("a")
    assert server.info().status == "error"
    # 经翻译器调用时转为 TranslationError（实时翻译只提示一次）
    with pytest.raises(TranslationError):
        await BuiltinTranslator(server, "a").translate("x", source="zh", target="en", context=[])


async def test_low_vram_is_reported_while_running(tmp_path, monkeypatch):
    """空闲显存不够把模型全部放进显存：照常启动（llama.cpp 会把部分层留在 CPU 上），状态里带上 low_vram 提示界面。"""
    (tmp_path / "a.gguf").write_bytes(b"\0" * (3 * 2**20))  # 3 MB
    server, _ = make_server(tmp_path, monkeypatch, free_vram=1000)
    try:
        await server.ensure("a")
        low = server.info().low_vram
        assert low is not None and low.free_mb == 1000 and low.need_mb == 3 + 512 + 1024
        assert server.info().model_dump(by_alias=True)["lowVram"] == {"needMB": 3 + 512 + 1024, "freeMB": 1000}
        await server.stop()
        assert server.info().low_vram is None  # 停止后不再提示
    finally:
        await server.shutdown()

    roomy, _ = make_server(tmp_path, monkeypatch, free_vram=20000)
    try:
        await roomy.ensure("a")
        assert roomy.info().low_vram is None
    finally:
        await roomy.shutdown()


async def test_startup_timeout_suggests_low_vram_and_skips_unused_tensor_noise(tmp_path, monkeypatch):
    server, _ = make_server(
        tmp_path, monkeypatch, free_vram=6144, startup_timeout=1.5, FAKE_LLAMA_LOAD_SECONDS="60", FAKE_LLAMA_NOISE="1"
    )
    with pytest.raises(LlmServerError) as exc:
        await server.ensure("a")
    msg = str(exc.value)
    assert "显存不足" in msg and "6.0 GB" in msg
    assert "threadpool init" in msg and "unused tensor" not in msg
    assert server.info().status == "error"
    await server.shutdown()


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


async def test_remove_model_while_loading_interrupts_and_stops(tmp_path, monkeypatch):
    """加载中删除：及时打断加载并结束进程，已删除的模型不会继续占用显存。"""
    server, _ = make_server(tmp_path, monkeypatch, FAKE_LLAMA_LOAD_SECONDS="60")
    try:
        loading = asyncio.create_task(server.ensure("a"))
        while server._proc is None:
            await asyncio.sleep(0.02)
        proc = server._proc
        await asyncio.wait_for(server.remove_model("a", lambda: None), 5)
        with pytest.raises(LlmStoppedError):
            await loading
        assert server.info().status == "stopped" and server.info().error is None
        assert server._proc is None and proc.poll() is not None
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


async def test_stop_during_loading_interrupts_waiters_without_cancelling_or_restarting(tmp_path, monkeypatch):
    """停止加载：发起加载与排在锁后的翻译请求都得到明确错误，而不是被取消或悬挂；停止后新请求仍可启动。"""
    server, _ = make_server(tmp_path, monkeypatch, FAKE_LLAMA_LOAD_SECONDS="60")

    async def use_model() -> None:
        async with server.lease("a"):
            pass

    try:
        loading = asyncio.create_task(server.ensure("a"))
        while server._proc is None:
            await asyncio.sleep(0.02)
        proc = server._proc
        waiting = asyncio.create_task(use_model())
        await asyncio.sleep(0)  # 让 waiting 进入锁等待；它排队在 stop 前，不能之后又自动启动模型
        await asyncio.wait_for(server.stop(), 5)
        with pytest.raises(LlmStoppedError, match="停止"):
            await loading
        with pytest.raises(LlmStoppedError, match="停止"):
            await waiting
        assert not loading.cancelled() and not waiting.cancelled()  # 没有把调用方自己的协程取消掉
        assert server.info().status == "stopped" and server.info().error is None
        assert server._proc is None and proc.poll() is not None
        monkeypatch.setenv("FAKE_LLAMA_LOAD_SECONDS", "0")
        await server.ensure("a")
        assert server.info().status == "running"
    finally:
        await server.shutdown()


async def test_stop_racing_load_completion_wins(tmp_path, monkeypatch):
    """停止与“刚好加载完成”同时发生：最终结果仍是 stopped，而不是 running。"""
    server, _ = make_server(tmp_path, monkeypatch)
    stopping: list[asyncio.Task] = []

    async def healthy(port: int) -> None:
        # 下一轮事件循环就“加载完成”，stop 也在这一轮发出信号
        stopping.append(asyncio.create_task(server.stop()))
        await asyncio.sleep(0)

    monkeypatch.setattr(server, "_wait_healthy", healthy)
    try:
        with pytest.raises(LlmStoppedError, match="停止"):
            await server.ensure("a")
        assert stopping
        await asyncio.wait_for(stopping[0], 5)
        assert server.info().status == "stopped" and server.info().error is None and server._proc is None
    finally:
        await server.shutdown()


async def test_request_for_other_model_does_not_abort_loading(tmp_path, monkeypatch):
    """文件翻译用 9B、实时翻译用 2B：加载中请求另一个模型时排队等候，不打断，否则两边互相打断谁都加载不完。"""
    server, _ = make_server(tmp_path, monkeypatch, FAKE_LLAMA_LOAD_SECONDS="0.5")
    served: list[str] = []

    async def use(model_id: str) -> None:
        async with server.lease(model_id) as endpoint:
            served.append(endpoint.model)

    try:
        first = asyncio.create_task(use("a"))
        while server._proc is None:
            await asyncio.sleep(0.02)
        await asyncio.gather(first, use("b"))
        assert served == ["a", "b"]
    finally:
        await server.shutdown()


async def test_stop_interrupts_switch_waiting_for_running_request(tmp_path, monkeypatch):
    """切换正在等在途请求时也能停止：不会因为某个请求一直不结束而卡住。"""
    server, _ = make_server(tmp_path, monkeypatch)
    try:
        await server.ensure("a")
        async with server.lease("a"):
            switching = asyncio.create_task(server.ensure("b"))
            while not server._lock.locked():
                await asyncio.sleep(0.02)
            await asyncio.wait_for(server.stop(), 5)
            with pytest.raises(LlmStoppedError, match="停止"):
                await switching
        assert server.info().status == "stopped" and server.info().error is None
    finally:
        await server.shutdown()


async def test_remove_model_waits_for_running_requests(tmp_path, monkeypatch):
    """删除正在使用的模型：先等已取得的请求结束，再停止进程并删除。"""
    server, _ = make_server(tmp_path, monkeypatch)
    try:
        await server.ensure("a")
        real_stop = server._stop_process
        stop_started = asyncio.Event()

        async def stop_spy() -> None:
            stop_started.set()
            await real_stop()

        monkeypatch.setattr(server, "_stop_process", stop_spy)
        deleted: list[str] = []
        async with server.lease("a"):
            removing = asyncio.create_task(server.remove_model("a", lambda: deleted.append("a")))
            for _ in range(20):
                if server._lock.locked():
                    break
                await asyncio.sleep(0)
            assert server._lock.locked()  # 删除已持锁，新请求无法进入
            await asyncio.sleep(0)
            assert not stop_started.is_set() and not deleted  # 仍在等这次请求结束
        await asyncio.wait_for(removing, 5)
        assert stop_started.is_set() and deleted == ["a"]
        assert server.info().status == "stopped"
    finally:
        await server.shutdown()


async def test_remove_model_does_not_wait_forever_for_requests(tmp_path, monkeypatch):
    """请求迟迟不结束时，等待有上限，之后照常停止并删除。"""
    monkeypatch.setattr("audioer_backend.llm.server.REMOVE_WAIT", 0.05)
    server, _ = make_server(tmp_path, monkeypatch)
    try:
        deleted: list[str] = []
        async with server.lease("a"):
            await asyncio.wait_for(server.remove_model("a", lambda: deleted.append("a")), 5)
            assert deleted == ["a"] and server.info().status == "stopped"
    finally:
        await server.shutdown()


def test_check_requires_runtime_when_not_injected(tmp_path):
    runtime = LlamaRuntime(tmp_path / "runtimes", lambda: None, unavailable_reason=lambda: None)
    server = LlamaServer(runtime, lambda mid: ServedModel(mid, tmp_path / "x.gguf", "generic"), tmp_path, lambda: None)
    with pytest.raises(LlmServerError, match="推理程序未安装"):
        server.check("a")


async def test_switching_model_waits_for_running_requests(tmp_path, monkeypatch):
    """两处使用不同模型（文件翻译 9B + 实时翻译 2B）：切换前等进行中的请求结束，不会中途结束进程。"""
    server, _ = make_server(tmp_path, monkeypatch)
    try:
        async with server.lease("a") as ep_a:
            switching = asyncio.create_task(server.ensure("b"))
            await asyncio.sleep(0.3)
            assert not switching.done()
            assert server.info().model_id == "a" and server.info().status == "running"
        ep_b = await asyncio.wait_for(switching, 20)
        assert ep_b.model != ep_a.model and server.info().model_id == "b"
        # 并发使用同一模型不互相等待
        async with server.lease("b"), server.lease("b"):
            pass
        # 用户主动停止不等待
        async with server.lease("b"):
            await asyncio.wait_for(server.stop(), 10)
        assert server.info().status == "stopped"
    finally:
        await server.shutdown()
