"""取消文件任务：处理中先标记“正在取消”并立即推送，随后在解码中 / 等待 GPU / 块之间停止。"""

import threading
import time

import numpy as np
import pytest
from fastapi.testclient import TestClient

from audioer_backend.app import build_state, create_app
from audioer_backend.config import Settings
from audioer_backend.engines.manager import InferenceCancelled, PriorityLock
from audioer_backend.media import DecodeCancelled
from audioer_backend.models.store import COMPLETE_MARKER
from audioer_backend.schemas import NewTaskInput, TranscriptionOptions
from audioer_backend.tasks import TaskManager

from .fakes import EnergyVad, FakeEngine, silence, tone
from .test_api import wait_for


class GatedEngine(FakeEngine):
    """每次识别都等放行（最多 5 秒），模拟耗时的推理。"""

    def __init__(self) -> None:
        super().__init__(language="zh")
        self.gate = threading.Event()
        self.started = threading.Event()

    def transcribe(self, audio, **kwargs):
        self.started.set()
        self.gate.wait(5)
        return super().transcribe(audio, **kwargs)


@pytest.fixture
def make_env(tmp_path, monkeypatch):
    monkeypatch.setenv("AUDIOER_DATA_DIR", str(tmp_path / "data"))
    clients = []

    def make(decoder=None):
        engine = GatedEngine()
        audio = np.concatenate([tone(3.0), silence(3.0), tone(2.0)])
        state = build_state(
            Settings(),
            engine_loader=lambda model_id: engine,
            vad_factory=EnergyVad,
            decoder=decoder or (lambda path, **kw: audio),
            vad=lambda a: [(0.0, 3.0), (6.0, 8.0)],
        )
        d = state.store.dir_for("whisper-large-v3-turbo")
        d.mkdir(parents=True)
        (d / COMPLETE_MARKER).write_text("ok")
        media = tmp_path / "a.wav"
        media.write_bytes(b"fake")
        client = TestClient(create_app(state, extra_allowed_clients=frozenset({"testclient"})))
        client.__enter__()
        clients.append(client)
        body = {"inputs": [{"filePath": str(media), "fileName": "a.wav", "kind": "audio"}], "options": {"language": "zh"}}
        task_id = client.post("/v1/tasks", json=body).json()[0]["id"]
        return client, state, engine, task_id

    yield make
    for c in clients:
        c.__exit__(None, None, None)


def get(client, task_id):
    return next(t for t in client.get("/v1/tasks").json() if t["id"] == task_id)


def test_cancel_running_task_gives_immediate_feedback_then_stops(make_env):
    client, _state, engine, task_id = make_env()
    assert engine.started.wait(3)  # 第一块正在推理
    t0 = time.perf_counter()
    assert client.post(f"/v1/tasks/{task_id}/cancel").status_code == 204
    task = get(client, task_id)
    assert task["status"] == "transcribing"
    assert task["cancelRequested"] is True  # 立即可见，不用等推理停下
    assert time.perf_counter() - t0 < 0.5
    engine.gate.set()  # 当前块跑完后在块之间停止
    done = wait_for(client, task_id, "cancelled")
    assert "cancelRequested" not in done
    assert done["segments"] == []
    assert len(engine.calls) == 1  # 第二块没有再推理


def test_cancel_while_waiting_for_gpu(make_env):
    # 任务提交后立即开始处理：解码要等测试先占住 GPU 才返回，
    # 否则任务可能抢在测试之前拿到 GPU 锁直接开始推理（CI 上偶发）
    gpu_held = threading.Event()
    audio = np.concatenate([tone(3.0), silence(3.0), tone(2.0)])

    def decoder(path, **kw):
        gpu_held.wait(3)
        return audio

    client, state, engine, task_id = make_env(decoder=decoder)
    # 模拟实时转写占着 GPU：文件任务的推理块在等锁
    state.engines.gpu.acquire(True)
    gpu_held.set()
    try:
        time.sleep(0.3)
        assert not engine.started.is_set()
        client.post(f"/v1/tasks/{task_id}/cancel")
        wait_for(client, task_id, "cancelled", timeout=2)
    finally:
        state.engines.gpu.release()
    assert engine.calls == []


def test_cancel_during_decoding(make_env):
    entered = threading.Event()

    def slow_decoder(path, should_stop=None):
        entered.set()
        for _ in range(500):  # 最多 5 秒
            if should_stop and should_stop():
                raise DecodeCancelled
            time.sleep(0.01)
        return np.zeros(16000, np.float32)

    client, _state, engine, task_id = make_env(decoder=slow_decoder)
    assert entered.wait(3)
    assert get(client, task_id)["status"] == "preparing"
    t0 = time.perf_counter()
    client.post(f"/v1/tasks/{task_id}/cancel")
    wait_for(client, task_id, "cancelled", timeout=2)
    assert time.perf_counter() - t0 < 1.0
    assert engine.calls == []


def test_retry_after_cancel_clears_flag(make_env):
    client, _state, engine, task_id = make_env()
    assert engine.started.wait(3)
    client.post(f"/v1/tasks/{task_id}/cancel")
    engine.gate.set()
    wait_for(client, task_id, "cancelled")
    client.post(f"/v1/tasks/{task_id}/retry")
    done = wait_for(client, task_id, "done")
    assert "cancelRequested" not in done
    assert len(done["segments"]) == 2


class DummyEngines:
    pass


def test_cancelled_between_dequeue_and_start_does_not_run(tmp_path):
    """队列已取出任务、处理尚未开始时取消：不能再被“复活”成处理中。"""
    tm = TaskManager(tmp_path / "tasks.json", DummyEngines(), publish=lambda e: None)  # type: ignore[arg-type]
    task = tm.create([NewTaskInput(file_path="x.wav", file_name="x.wav", kind="audio")], TranscriptionOptions())[0]
    event = threading.Event()
    tm._cancel[task.id] = event  # 模拟 _run_queue 已取出该任务
    tm.cancel(task.id)
    assert task.status == "cancelled" and event.is_set()
    tm._process(task, event)  # 没有引擎也不会报错：直接返回
    assert task.status == "cancelled"


def test_priority_lock_wait_can_be_cancelled():
    lock = PriorityLock()
    lock.acquire(True)
    stop = threading.Event()
    errors = []

    def waiter():
        try:
            lock.acquire(False, stop.is_set)
        except InferenceCancelled:
            errors.append("cancelled")

    th = threading.Thread(target=waiter)
    th.start()
    time.sleep(0.1)
    stop.set()
    th.join(1)
    assert errors == ["cancelled"] and not th.is_alive()
    lock.release()
    lock.acquire(False, stop.is_set)  # 锁空闲时即使已取消也照常拿到（由调用方事先检查）
    lock.release()
