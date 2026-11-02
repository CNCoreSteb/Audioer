import time

import numpy as np
import pytest
from fastapi.testclient import TestClient

from audioer_backend.app import build_state, create_app
from audioer_backend.config import Settings
from audioer_backend.models.store import COMPLETE_MARKER

from .fakes import EnergyVad, FakeEngine, silence, to_pcm16, tone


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
        decoder=lambda path: audio,
        vad=lambda a: [(0.0, 3.0), (6.0, 8.0)],
    )
    # 伪装 whisper turbo 已安装
    d = state.store.dir_for("whisper-large-v3-turbo")
    d.mkdir(parents=True)
    (d / COMPLETE_MARKER).write_text("ok")
    media = tmp_path / "会议.wav"
    media.write_bytes(b"fake")
    with TestClient(create_app(state)) as client:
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
