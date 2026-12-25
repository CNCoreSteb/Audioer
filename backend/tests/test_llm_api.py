"""内置推理服务接口（/v1/llm、/v1/models/import-gguf）：用假 llama-server 走完整流程。"""

from __future__ import annotations

import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from audioer_backend.app import build_state, create_app
from audioer_backend.config import Settings
from audioer_backend.llm.runtime import COMPLETE_MARKER, SERVER_EXE
from audioer_backend.schemas import TranslatorConfig
from audioer_backend.translate import BuiltinTranslator, TranslationError, create_translator

from .fakes import EnergyVad, FakeEngine
from .test_llm_models import index_like_gguf

FAKE = Path(__file__).with_name("fake_llama_server.py")


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setenv("AUDIOER_DATA_DIR", str(tmp_path / "data"))
    state = build_state(
        Settings(),
        engine_loader=lambda model_id: FakeEngine(language="zh"),
        vad_factory=EnergyVad,
        llm_kwargs={"server_command": lambda: [sys.executable, str(FAKE)], "startup_timeout": 60, "free_vram_mb": lambda: None},
    )
    with TestClient(create_app(state, extra_allowed_clients=frozenset({"testclient"}))) as client:
        yield client, state


def wait_llm(client, status: str, timeout: float = 60.0) -> dict:
    # 上限放宽：机器负载高时假 llama-server（独立 Python 进程）启动可能明显变慢
    deadline = time.time() + timeout
    s: dict = {"server": {"status": "?"}}
    while time.time() < deadline:
        s = client.get("/v1/llm").json()
        if s["server"]["status"] == status:
            return s
        time.sleep(0.1)
    raise AssertionError(f"server stayed {s['server']['status']}: {s['server'].get('error')}")


def test_llm_state_defaults(api):
    client, _ = api
    s = client.get("/v1/llm").json()
    assert s["runtime"]["version"] and s["runtime"]["sizeMB"] > 300
    assert s["server"]["status"] == "stopped"
    assert s["server"]["config"] == {"idleSeconds": 600, "expose": False, "port": 8766}
    assert "apiKey" not in s["server"]  # 未开放时不返回
    models = {m["id"]: m for m in client.get("/v1/models").json()}
    assert models["index-translate-9b"]["kind"] == "llm"
    assert models["index-translate-9b"]["profile"] == "index-translate"


def test_import_start_configure_stop_and_remove(api, tmp_path):
    client, state = api
    gguf = index_like_gguf(tmp_path / "Index-Translate-2B.Q4_K_M.gguf")
    r = client.post("/v1/models/import-gguf", json={"path": str(gguf)})
    assert r.status_code == 200, r.text
    model = r.json()
    assert model["imported"] and model["profile"] == "index-translate" and model["kind"] == "llm"
    assert client.post("/v1/models/import-gguf", json={"path": str(tmp_path / "x.gguf")}).status_code == 400

    # 未知模型立即报错；已导入的模型在后台加载
    assert client.post("/v1/llm/server/start", json={"modelId": "nope"}).status_code == 400
    assert client.post("/v1/llm/server/start", json={"modelId": model["id"]}).status_code == 202
    s = wait_llm(client, "running")
    assert s["server"]["modelId"] == model["id"]

    # 开放给其他程序：返回固定地址与 Key，运行中自动重启
    r = client.put("/v1/llm/server/config", json={"expose": True, "port": 18766, "idleSeconds": 0})
    assert r.status_code == 200
    s = wait_llm(client, "running")
    assert s["server"]["baseUrl"] == "http://127.0.0.1:18766/v1" and s["server"]["apiKey"]

    assert client.post("/v1/llm/server/stop").status_code == 204
    assert client.get("/v1/llm").json()["server"]["status"] == "stopped"

    # 移除导入的模型：服务若在用会先停止；用户文件保留
    client.post("/v1/llm/server/start", json={"modelId": model["id"]})
    wait_llm(client, "running")
    assert client.delete(f"/v1/models/{model['id']}").status_code == 204
    assert client.get("/v1/llm").json()["server"]["status"] == "stopped"
    assert gguf.exists()


def test_remove_runtime_occupied_returns_409(api, monkeypatch):
    client, state = api
    rt = state.llm.runtime
    rt.install_dir.mkdir(parents=True)
    (rt.install_dir / SERVER_EXE).write_bytes(b"exe")
    (rt.install_dir / COMPLETE_MARKER).write_text("test", encoding="utf-8")
    monkeypatch.setattr("audioer_backend.files.time.sleep", lambda _seconds: None)
    with open(rt.install_dir / SERVER_EXE, "rb"):
        r = client.delete("/v1/llm/runtime")
    assert r.status_code == 409 and "其他程序占用" in r.json()["detail"]
    assert client.get("/v1/llm").json()["runtime"]["status"] == "installed"


def test_create_translator_builtin_validation(api, tmp_path):
    _client, state = api
    with pytest.raises(TranslationError, match="未选择"):
        create_translator(TranslatorConfig(engine="builtin"), {}, llm=state.llm)
    with pytest.raises(TranslationError, match="尚未下载"):
        create_translator(TranslatorConfig(engine="builtin", model_id="index-translate-2b"), {}, llm=state.llm)
    with pytest.raises(TranslationError, match="内置推理服务不可用"):
        create_translator(TranslatorConfig(engine="builtin", model_id="x"), {})
    info = state.store.import_gguf(str(index_like_gguf(tmp_path / "Index-Translate-9B.Q4_K_M.gguf")))
    tr = create_translator(TranslatorConfig(engine="builtin", model_id=info.id), {}, llm=state.llm)
    assert isinstance(tr, BuiltinTranslator)


def test_invalid_github_proxy_is_rejected_before_anything_starts(api):
    client, state = api
    r = client.post("/v1/llm/runtime/install", params={"github_proxy": "ftp://x"})
    assert r.status_code == 400 and "GitHub 代理" in r.json()["detail"]
    r = client.post("/v1/models/index-translate-2b/download", params={"source": "modelscope", "github_proxy": "nope"})
    assert r.status_code == 400
    assert client.get("/v1/llm").json()["runtime"]["status"] != "installing"
    assert state.store.info("index-translate-2b").status != "downloading"
