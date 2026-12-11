import time

import numpy as np
import pytest
from fastapi.testclient import TestClient

from audioer_backend.app import build_state, create_app
from audioer_backend.config import Settings
from audioer_backend.llm.server import LlmServerError
from audioer_backend.models.store import COMPLETE_MARKER

from .fakes import EnergyVad, FakeEngine, FakeTranslator, silence, to_pcm16, tone


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("AUDIOER_DATA_DIR", str(tmp_path / "data"))
    settings = Settings()
    engine = FakeEngine(language="zh")
    # 两段语音间隔 3 s（超过 2 s 合并阈值），会作为两个推理块分别识别
    audio = np.concatenate([tone(3.0), silence(3.0), tone(2.0)])
    state = build_state(
        settings,
        engine_loader=lambda model_id: engine,
        vad_factory=EnergyVad,
        decoder=lambda path, **kw: audio,
        vad=lambda a: [(0.0, 3.0), (6.0, 8.0)],
    )
    # 伪装 whisper turbo 已安装
    d = state.store.dir_for("whisper-large-v3-turbo")
    d.mkdir(parents=True)
    (d / COMPLETE_MARKER).write_text("ok")
    media = tmp_path / "会议.wav"
    media.write_bytes(b"fake")
    # TestClient 的连接来源为 "testclient"，需显式放行（真实运行时只允许本机）
    with TestClient(create_app(state, extra_allowed_clients=frozenset({"testclient"}))) as client:
        yield client, state, engine, media


def wait_for(client, task_id, status, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        task = next(t for t in client.get("/v1/tasks").json() if t["id"] == task_id)
        if task["status"] == status:
            return task
        time.sleep(0.05)
    raise AssertionError(f"task stayed {task['status']}")


def test_health_and_models(env):
    client, *_ = env
    h = client.get("/v1/health").json()
    assert h["status"] == "ok"
    assert h["engines"]["hf-transformers"] != "ok"
    models = {m["id"]: m for m in client.get("/v1/models").json()}
    assert models["whisper-large-v3-turbo"]["status"] == "installed"
    assert models["qwen3-asr-1.7b"]["status"] == "available"
    assert models["qwen3-asr-1.7b"]["sizeMB"] > 6000  # 含对齐器
    assert "unavailableReason" in models["kotoba-whisper-v2.2"]


def test_file_task_runs_to_done_with_camel_case_fields(env):
    client, state, engine, media = env
    body = {
        "inputs": [{"filePath": str(media), "fileName": media.name, "kind": "audio"}],
        "options": {"modelId": "auto", "language": "zh", "task": "transcribe", "wordTimestamps": True, "vad": True, "prompt": ""},
    }
    created = client.post("/v1/tasks", json=body).json()
    assert created[0]["status"] == "queued"
    task = wait_for(client, created[0]["id"], "done")
    assert task["resolvedModelId"] == "whisper-large-v3-turbo"
    assert task["media"]["duration"] == pytest.approx(8.0)
    assert [s["text"] for s in task["segments"]] == ["第1句。", "第2句。"]
    # 第二块从 6.0 s 开始，时间戳要加上偏移
    assert task["segments"][1]["start"] == pytest.approx(6.0)
    assert task["segments"][0]["words"][0]["probability"] == 0.9
    assert [c["seconds"] for c in engine.calls] == [3.0, 2.0]

    # 编辑后保存，重启（重新加载 tasks.json）仍在
    seg = task["segments"][0] | {"text": "改过的"}
    assert client.put(f"/v1/tasks/{task['id']}/segments", json=[seg]).status_code == 204
    assert state.tasks.get(task["id"]).segments[0].text == "改过的"
    assert state.settings.tasks_file.exists()


def test_missing_file_fails_with_message(env, tmp_path):
    client, *_ = env
    body = {
        "inputs": [{"filePath": str(tmp_path / "nope.wav"), "fileName": "nope.wav", "kind": "audio"}],
        "options": {},
    }
    task = client.post("/v1/tasks", json=body).json()[0]
    failed = wait_for(client, task["id"], "failed")
    assert "找不到文件" in failed["error"]
    assert client.post(f"/v1/tasks/{task['id']}/retry").status_code == 204


def test_import_live_session(env):
    client, *_ = env
    task = client.post(
        "/v1/tasks/import",
        json={
            "fileName": "live.webm",
            "duration": 10,
            "segments": [{"id": "a", "start": 0, "end": 2, "text": "こんにちは", "language": "ja", "translation": "你好"}],
        },
    ).json()
    assert task["status"] == "done"
    assert task["detectedLanguage"] == "ja"
    assert task["segments"][0]["translation"] == "你好"


def test_realtime_websocket_end_to_end(env):
    client, *_ = env
    with client.websocket_connect("/v1/realtime") as ws:
        ws.send_json({"type": "start", "config": {"language": "zh", "modelId": "auto", "endpointMs": 400, "translation": {"enabled": False}}})
        assert ws.receive_json()["type"] == "ready"
        audio = np.concatenate([tone(1.5), silence(1.0)])
        for i in range(0, len(audio), 1600):
            ws.send_bytes(to_pcm16(audio[i : i + 1600]))
        ws.send_json({"type": "stop"})
        events = []
        while True:
            msg = ws.receive_json()
            events.append(msg)
            if msg["type"] == "ended":
                break
    finals = [e for e in events if e["type"] == "final"]
    assert len(finals) == 1 and finals[0]["segment"]["text"] == "第1句。"
    assert any(e["type"] == "stats" for e in events)


def _speak_and_stop(ws) -> list[dict]:
    """送入一句话（1.5 s 语音 + 1 s 停顿）后结束会话，返回收到的全部事件。"""
    audio = np.concatenate([tone(1.5), silence(1.0)])
    for i in range(0, len(audio), 1600):
        ws.send_bytes(to_pcm16(audio[i : i + 1600]))
    ws.send_json({"type": "stop"})
    events = []
    while True:
        msg = ws.receive_json()
        events.append(msg)
        if msg["type"] == "ended":
            return events


def test_realtime_translation_enabled_mid_session(env):
    """开始转写后再打开翻译：之后的句子要翻译。"""
    client, state, *_ = env
    translators: list[FakeTranslator] = []

    def factory(cfg, secrets, timeout=None):
        translators.append(FakeTranslator())
        return translators[-1]

    state.translator_factory = factory
    with client.websocket_connect("/v1/realtime") as ws:
        ws.send_json({"type": "start", "config": {"language": "zh", "endpointMs": 400, "translation": {"enabled": False}}})
        assert ws.receive_json()["type"] == "ready"
        assert translators == []
        translation = {"enabled": True, "target": "en", "engine": "local"}
        ws.send_json({"type": "update-translation", "translation": translation, "translator": {"engine": "local"}})
        events = _speak_and_stop(ws)
    tr = [e for e in events if e["type"] == "translation"]
    assert [e["text"] for e in tr] == ["[en]第1句。"]
    assert len(translators) == 1 and translators[0].closed


def test_realtime_builtin_model_loads_when_translation_enabled_mid_session(env):
    """内置翻译：会话中途打开翻译时立即启动翻译服务（预加载模型），而不是等到第一句定稿。"""
    from audioer_backend.translate import BuiltinTranslator

    client, state, *_ = env

    class FakeServer:
        def __init__(self) -> None:
            self.ensured: list[str] = []

        async def ensure(self, model_id: str):
            self.ensured.append(model_id)
            raise LlmServerError("测试中不启动服务")

    server = FakeServer()
    state.translator_factory = lambda cfg, secrets, timeout=None: BuiltinTranslator(server, cfg.model_id)
    with client.websocket_connect("/v1/realtime") as ws:
        ws.send_json({"type": "start", "config": {"language": "zh", "translation": {"enabled": False}}})
        assert ws.receive_json()["type"] == "ready"
        translator = {"engine": "builtin", "modelId": "index-translate-2b"}
        translation = {"enabled": True, "target": "en", "engine": "builtin"}
        ws.send_json({"type": "update-translation", "translation": translation, "translator": translator})
        # 配置没变（只是再发一次）：不重复加载
        ws.send_json({"type": "update-translation", "translation": translation, "translator": translator})
        ws.send_json({"type": "stop"})
        while ws.receive_json()["type"] != "ended":
            pass
    assert server.ensured == ["index-translate-2b"]


def test_realtime_translation_error_does_not_block_start(env):
    """翻译配置有误时照常开始转写（先 ready 再提示错误），前端不会把它当成启动失败。"""
    from audioer_backend.translate import TranslationError

    client, state, *_ = env

    def factory(cfg, secrets, timeout=None):
        raise TranslationError("未设置云端翻译 API Key")

    state.translator_factory = factory
    with client.websocket_connect("/v1/realtime") as ws:
        ws.send_json({"type": "start", "config": {"language": "zh", "translation": {"enabled": True, "engine": "cloud"}}})
        assert ws.receive_json()["type"] == "ready"
        err = ws.receive_json()
        assert err["type"] == "error" and "未设置云端翻译 API Key" in err["message"]
        events = _speak_and_stop(ws)
    assert [e["segment"]["text"] for e in events if e["type"] == "final"] == ["第1句。"]
    assert not any(e["type"] == "translation" for e in events)


def test_realtime_requires_start_message(env):
    client, *_ = env
    with client.websocket_connect("/v1/realtime") as ws:
        ws.send_json({"type": "bogus"})
        assert ws.receive_json()["type"] == "error"


def test_secrets_are_write_only(env):
    client, state, *_ = env
    assert client.put("/v1/secrets", json={"secrets": {"translation.deepl.apiKey": "x"}}).status_code == 204
    assert state.secrets == {"translation.deepl.apiKey": "x"}
    assert client.get("/v1/secrets").status_code in (404, 405)


# ---------------------------------------------------------------- 仅限本机访问


def test_loopback_detection():
    from audioer_backend.net import is_loopback

    for host in ("127.0.0.1", "127.8.9.10", "::1", "[::1]", "::ffff:127.0.0.1", "localhost", "LOCALHOST"):
        assert is_loopback(host), host
    for host in ("0.0.0.0", "192.168.1.5", "10.0.0.1", "::", "example.com", "", None, "testclient"):
        assert not is_loopback(host), host


def test_rejects_non_local_clients(env):
    _client, state, *_ = env
    app = create_app(state)  # 不放行 testclient：等同于来自非本机的连接
    with TestClient(app, client=("192.168.1.20", 50000)) as remote:
        r = remote.get("/v1/health")
        assert r.status_code == 403 and "本机" in r.text
        # CORS 预检同样被拒绝（中间件在最外层）
        assert remote.options("/v1/tasks", headers={"Origin": "http://evil", "Access-Control-Request-Method": "POST"}).status_code == 403
        from starlette.websockets import WebSocketDisconnect

        with pytest.raises(WebSocketDisconnect):
            with remote.websocket_connect("/v1/realtime"):
                pass
    with TestClient(app, client=("127.0.0.1", 50000)) as local:
        assert local.get("/v1/health").status_code == 200


def test_entry_point_refuses_non_loopback_host(monkeypatch, tmp_path):
    from audioer_backend import __main__ as entry

    monkeypatch.setenv("AUDIOER_HOST", "0.0.0.0")
    monkeypatch.setenv("AUDIOER_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(entry.uvicorn, "run", lambda *a, **k: pytest.fail("不应启动服务"))
    with pytest.raises(SystemExit, match="不是本机回环地址"):
        entry.main()


def test_media_formats_endpoint(env):
    client, *_ = env
    formats = {f["ext"]: f for f in client.get("/v1/media/formats").json()["formats"]}
    assert formats["mp3"] == {"ext": "mp3", "kind": "audio", "handler": "pyav"}
    assert formats["mkv"]["kind"] == "video"
