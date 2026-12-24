"""引擎管理：驻留上限与使用中的模型。"""

from __future__ import annotations

import threading
import time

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


def test_model_changed_while_waiting_is_released_after_use():
    """识别途中模型被重新添加或删除：这一次照常完成，用完再释放；下次使用时重新加载。"""
    m, engines = make(1)
    m.get("a")
    old = engines["a"]
    old.finish.clear()
    results = []
    t = threading.Thread(target=lambda: results.append(m.transcribe("a", None, high_priority=False)))
    t.start()
    assert old.started.wait(5)
    m.unload("a")
    assert not old.unloaded and m.loaded_ids() == []
    old.finish.set()
    t.join(5)
    assert results == ["a"] and old.unloaded
    assert m.get("a") is not old


def test_loading_a_model_does_not_block_others(monkeypatch):
    """加载本机模型可能要十几秒：期间外部服务与已加载的模型照常可用。"""
    loading, finish = threading.Event(), threading.Event()

    def load(model_id: str) -> Engine:
        if model_id == "slow":
            loading.set()
            finish.wait(5)
        return Engine(model_id)

    m = EngineManager(None, "cpu", 2, loader=load)
    monkeypatch.setattr(m, "_is_remote", lambda mid: mid == "service")
    m.get("ready")
    t = threading.Thread(target=lambda: m.get("slow"))
    t.start()
    assert loading.wait(5)
    started = time.perf_counter()
    assert m.transcribe("service", None, high_priority=True) == "service"
    assert m.transcribe("ready", None, high_priority=True) == "ready"
    assert time.perf_counter() - started < 1
    finish.set()
    t.join(5)
    assert set(m._loaded) == {"ready", "slow", "service"}


def test_failed_transcribe_releases_model():
    m, engines = make(1)
    m.get("a").transcribe = lambda *_a, **_k: 1 / 0
    try:
        m.transcribe("a", None, high_priority=False)
    except ZeroDivisionError:
        pass
    m.get("b")
    assert engines["a"].unloaded


def test_listing_loaded_models_while_another_is_loading():
    """健康检查会在加载模型的同时列出已加载的模型（不加锁：加载可能要十几秒）。"""
    m, _ = make(2)

    class LoadsAnother(Engine):
        @property
        def remote(self) -> bool:  # 遍历到这里时恰好有另一个线程加载完一个模型
            m._loaded.setdefault("b", Engine("b"))
            return False

    m._loaded["a"] = LoadsAnother("a")
    m._loaded["c"] = Engine("c")
    assert m.loaded_ids() == ["a", "c"]
