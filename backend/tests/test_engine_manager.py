"""引擎管理：驻留上限与使用中的模型。"""

from __future__ import annotations

import threading

from audioer_backend.engines.manager import EngineManager


class Engine:
    remote = False

    def __init__(self, model_id: str) -> None:
        self.model_id = model_id
        self.unloaded = False
        self.started = threading.Event()
        self.finish = threading.Event()
        self.finish.set()

    def transcribe(self, audio, **_kw):
        self.started.set()
        self.finish.wait(5)
        assert not self.unloaded, "识别过程中模型被卸载"
        return self.model_id

    def unload(self) -> None:
        self.unloaded = True


def make(max_loaded: int):
    engines: dict[str, Engine] = {}

    def load(model_id: str) -> Engine:
        engines[model_id] = Engine(model_id)
        return engines[model_id]

    return EngineManager(None, "cpu", max_loaded, loader=load), engines


def test_least_recently_used_model_is_unloaded():
    m, engines = make(2)
    for model_id in ("a", "b", "a", "c"):
        assert m.transcribe(model_id, None, high_priority=False) == model_id
    assert [k for k, e in engines.items() if e.unloaded] == ["b"]


def test_model_in_use_is_not_unloaded():
    m, engines = make(1)
    m.get("a")
    engines["a"].finish.clear()
    results = []
    t = threading.Thread(target=lambda: results.append(m.transcribe("a", None, high_priority=False)))
    t.start()
    assert engines["a"].started.wait(5)
    m.get("b")  # 超出上限，但 a 正在使用：暂时都保留
    assert not engines["a"].unloaded
    engines["a"].finish.set()
    t.join(5)
    assert results == ["a"]
    m.get("c")  # 用完后可以卸载，恢复到上限以内
    assert engines["a"].unloaded and engines["b"].unloaded and not engines["c"].unloaded


def test_failed_transcribe_releases_model():
    m, engines = make(1)
    m.get("a").transcribe = lambda *_a, **_k: 1 / 0
    try:
        m.transcribe("a", None, high_priority=False)
    except ZeroDivisionError:
        pass
    m.get("b")
    assert engines["a"].unloaded
