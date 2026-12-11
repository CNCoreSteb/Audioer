"""测试替身：不依赖 GPU / 模型文件 / 网络。"""

from __future__ import annotations

import numpy as np

from audioer_backend.audio import SAMPLE_RATE
from audioer_backend.chunking import TimedSentence, TimedToken
from audioer_backend.engines.base import AsrEngine, EngineResult
from audioer_backend.vad import WINDOW, VadFrame


def tone(seconds: float, amp: float = 0.3) -> np.ndarray:
    t = np.arange(int(seconds * SAMPLE_RATE)) / SAMPLE_RATE
    return (amp * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


def silence(seconds: float) -> np.ndarray:
    return np.zeros(int(seconds * SAMPLE_RATE), dtype=np.float32)


def to_pcm16(audio: np.ndarray) -> bytes:
    return (np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes()


class EnergyVad:
    """按能量判断语音的假 VAD（与 StreamingVad 接口相同）。"""

    def __init__(self) -> None:
        self._rest = np.zeros(0, dtype=np.float32)
        self._consumed = 0

    def feed(self, chunk: np.ndarray) -> list[VadFrame]:
        buf = np.concatenate([self._rest, chunk])
        n = len(buf) // WINDOW
        frames = []
        for i in range(n):
            w = buf[i * WINDOW : (i + 1) * WINDOW]
            self._consumed += WINDOW
            frames.append(VadFrame(end_sample=self._consumed, speech=float(np.sqrt(np.mean(w**2))) > 0.02))
        self._rest = buf[n * WINDOW :]
        return frames


class FakeEngine(AsrEngine):
    """输出“第 N 句”这样的文本；语言由构造参数决定。记录每次调用便于断言。"""

    def __init__(self, model_id: str = "fake", language: str = "ja") -> None:
        self.model_id = model_id
        self.vram_mb = 0
        self.language = language
        self.calls: list[dict] = []
        self.unloaded = False

    def transcribe(self, audio, *, language, prompt="", word_timestamps=False, fast=False, task="transcribe"):
        self.calls.append({"seconds": len(audio) / SAMPLE_RATE, "fast": fast, "language": language, "task": task})
        dur = len(audio) / SAMPLE_RATE
        if float(np.sqrt(np.mean(audio**2))) < 0.01:
            return EngineResult(language=self.language)
        text = "部分" if fast else f"第{sum(not c['fast'] for c in self.calls)}句。"
        words = [TimedToken(text=text, start=0.0, end=dur, probability=0.9)] if word_timestamps else []
        return EngineResult(sentences=[TimedSentence(text=text, start=0.0, end=dur, words=words)], language=self.language)

    def unload(self) -> None:
        self.unloaded = True


class FakeTranslator:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str | None, str, list[str]]] = []
        self.closed = False

    async def translate(self, text, *, source, target, context):
        self.calls.append((text, source, target, context))
        return f"[{target}]{text}"

    async def aclose(self) -> None:
        self.closed = True
