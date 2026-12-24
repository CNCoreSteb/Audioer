import asyncio
import threading
import time

import numpy as np
import pytest

from audioer_backend.engines.manager import NoModelError, PriorityLock
from audioer_backend.live import LiveSession
from audioer_backend.schemas import LiveConfig, LiveTranslation

from .fakes import EnergyVad, FakeEngine, FakeTranslator, silence, to_pcm16, tone


class FakeManager:
    def __init__(self, engine: FakeEngine | None = None, fail: bool = False) -> None:
        self.engine = engine or FakeEngine()
        self.fail = fail

    def resolve(self, model_id: str, language: str) -> str:
        if self.fail:
            raise NoModelError("没有可用的识别模型")
        return "fake"

    def get(self, model_id: str):
        return self.engine

    def transcribe(self, model_id, audio, *, high_priority, **kw):
        return self.engine.transcribe(audio, **kw)


async def run_session(chunks: list[np.ndarray], *, translate=True, target="zh", engine=None, endpoint_ms=500):
    events: list[dict] = []

    async def send(msg: dict) -> None:
        events.append(msg)

    cfg = LiveConfig(language="auto", endpoint_ms=endpoint_ms, translation=LiveTranslation(enabled=translate, target=target))
    translator = FakeTranslator()
    session = LiveSession(cfg, FakeManager(engine), send, vad=EnergyVad(), translator=translator)
    assert await session.start()
    for c in chunks:
        # 按 100 ms 一帧送入，与前端一致
        for i in range(0, len(c), 1600):
            await session.feed(to_pcm16(c[i : i + 1600]))
            await asyncio.sleep(0)
    await session.stop()
    return events, translator


def types(events):
    return [e["type"] for e in events]


async def test_speech_then_pause_produces_partials_final_and_translation():
    events, translator = await run_session([silence(0.5), tone(2.0), silence(1.0)])
    t = types(events)
    assert t[0] == "ready"
    assert "partial" in t
    finals = [e for e in events if e["type"] == "final"]
    assert len(finals) == 1
    seg = finals[0]["segment"]
    assert seg["text"] == "第1句。"
    assert seg["language"] == "ja"
    # 句首保留了 0.3 s 预读，句尾补 0.15 s
    assert 0.1 <= seg["start"] <= 0.5
    assert 2.4 <= seg["end"] <= 2.8
    tr = [e for e in events if e["type"] == "translation"]
    assert tr == [{"type": "translation", "id": seg["id"], "text": "[zh]第1句。"}]
    assert t.index("final") < t.index("translation")
    assert t[-1] == "ended"


async def test_two_utterances_pass_previous_sentence_as_translation_context():
    events, translator = await run_session([tone(1.0), silence(0.8), tone(1.0), silence(0.8)])
    assert len([e for e in events if e["type"] == "final"]) == 2
    assert translator.calls[0][3] == []
    assert translator.calls[1][3] == ["第1句。"]


async def test_no_translation_into_source_language():
    events, translator = await run_session([tone(1.0), silence(0.8)], target="ja")
    assert "final" in types(events)
    assert "translation" not in types(events)
    assert translator.calls == []


async def test_translation_settings_can_change_mid_session():
    """会话开始时没开翻译，中途打开、改目标语言、换翻译器：只影响之后定稿的句子，换下的翻译器在结束时关闭。"""
    events: list[dict] = []

    async def send(msg: dict) -> None:
        events.append(msg)

    async def utterance() -> None:
        for c in (tone(1.0), silence(0.8)):
            for i in range(0, len(c), 1600):
                await session.feed(to_pcm16(c[i : i + 1600]))
                await asyncio.sleep(0)
        await asyncio.sleep(0.05)  # 等定稿与翻译完成

    cfg = LiveConfig(language="auto", endpoint_ms=500, translation=LiveTranslation(enabled=False, target="zh"))
    session = LiveSession(cfg, FakeManager(), send, vad=EnergyVad())
    assert await session.start()
    await utterance()  # 第 1 句：未开翻译

    first = FakeTranslator()
    session.set_translation(LiveTranslation(enabled=True, target="zh"), first)
    await utterance()  # 第 2 句：译为中文
    session.set_translation(LiveTranslation(enabled=True, target="en"), first)
    await utterance()  # 第 3 句：同一翻译器，改译为英文

    second = FakeTranslator()
    session.set_translation(LiveTranslation(enabled=True, target="en"), second)
    await utterance()  # 第 4 句：新翻译器
    session.set_translation(LiveTranslation(enabled=False, target="en"), second)
    await utterance()  # 第 5 句：关闭翻译
    await session.stop()

    finals = [e["segment"]["id"] for e in events if e["type"] == "final"]
    translations = {e["id"]: e["text"] for e in events if e["type"] == "translation"}
    assert len(finals) == 5
    assert finals[0] not in translations and finals[4] not in translations
    assert translations[finals[1]] == "[zh]第2句。"
    assert translations[finals[2]] == "[en]第3句。"
    assert translations[finals[3]] == "[en]第4句。"
    assert [c[2] for c in first.calls] == ["zh", "en"] and [c[2] for c in second.calls] == ["en"]
    assert first.closed and second.closed


async def test_stop_flushes_unfinished_utterance():
    events, _ = await run_session([tone(1.5)])  # 没有停顿就结束
    assert len([e for e in events if e["type"] == "final"]) == 1
    assert types(events)[-1] == "ended"


async def test_short_noise_is_ignored():
    events, _ = await run_session([tone(0.1), silence(1.0)])
    assert "final" not in types(events)


async def test_long_speech_is_force_split():
    engine = FakeEngine()
    events, _ = await run_session([tone(26.0), silence(1.0)], engine=engine, translate=False)
    finals = [e for e in events if e["type"] == "final"]
    assert len(finals) == 3  # 12 s + 12 s + 2 s
    assert all(c["seconds"] <= 12.5 for c in engine.calls if not c["fast"])


class SlowService(FakeEngine):
    """外部服务：每句要 0.6 秒，先发出的反而后返回；记录同时进行的请求数。"""

    remote = True

    def __init__(self) -> None:
        super().__init__()
        self.lock, self.now, self.peak, self.count = threading.Lock(), 0, 0, 0

    def transcribe(self, audio, *, fast=False, **kw):
        with self.lock:
            self.count += not fast
            n, self.now = self.count, self.now + 1
            self.peak = max(self.peak, self.now)
        time.sleep(0.6 - 0.1 * (n % 3))
        with self.lock:
            self.now -= 1
        if n == 2:
            raise RuntimeError("服务出错")
        result = super().transcribe(audio, fast=fast, **kw)
        for s in result.sentences:
            s.text = f"第{n}句。"
        return result


async def test_slow_service_recognizes_several_sentences_at_once_in_order():
    engine = SlowService()
    engine.live_partials = False
    started = time.perf_counter()
    events, _ = await run_session([silence(0.3), *[x for _ in range(6) for x in (tone(0.6), silence(0.8))]], engine=engine, translate=False)
    assert engine.peak == 3 and time.perf_counter() - started < 2.5  # 逐句等待至少要 3 秒
    assert [e["segment"]["text"] for e in events if e["type"] == "final"] == ["第1句。", "第3句。", "第4句。", "第5句。", "第6句。"]
    assert [e["message"] for e in events if e["type"] == "error"] == ["识别失败：服务出错"]
    assert types(events)[-1] == "ended"


async def test_stop_does_not_wait_for_a_partial_result():
    release = threading.Event()

    class Engine(FakeEngine):
        def transcribe(self, audio, *, fast=False, **kw):
            if fast:
                release.wait(5)
            return super().transcribe(audio, fast=fast, **kw)

    started = time.perf_counter()
    events, _ = await run_session([silence(0.3), tone(1.5)], engine=Engine(), translate=False)
    took = time.perf_counter() - started
    release.set()
    assert took < 2 and types(events).count("final") == 1 and types(events)[-1] == "ended"


async def test_start_reports_missing_model():
    events: list[dict] = []

    async def send(msg):
        events.append(msg)

    session = LiveSession(LiveConfig(), FakeManager(fail=True), send, vad=EnergyVad())
    assert not await session.start()
    assert events[0]["type"] == "error"


def test_priority_lock_lets_high_priority_go_first():
    import threading
    import time

    lock = PriorityLock()
    order: list[str] = []
    lock.acquire(high=False)

    def worker(name: str, high: bool) -> None:
        lock.acquire(high)
        order.append(name)
        time.sleep(0.01)
        lock.release()

    low = threading.Thread(target=worker, args=("low", False))
    low.start()
    time.sleep(0.05)
    high = threading.Thread(target=worker, args=("high", True))
    high.start()
    time.sleep(0.05)
    lock.release()
    low.join(1)
    high.join(1)
    assert order == ["high", "low"]
