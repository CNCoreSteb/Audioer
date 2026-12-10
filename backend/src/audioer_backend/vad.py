"""Silero VAD 封装：离线切分（文件转写）与流式检测（实时转写）。

Silero 模型在 CPU 上运行，单个 512 采样窗口推理约 0.1 ms，不占用显存。
"""

from __future__ import annotations

import threading
from dataclasses import dataclass

import numpy as np

from .audio import SAMPLE_RATE

WINDOW = 512  # Silero 在 16 kHz 下要求的窗口长度（32 ms）

_shared_model = None
_shared_lock = threading.Lock()


def _load_model():
    from silero_vad import load_silero_vad

    return load_silero_vad(onnx=False)


def speech_regions(
    audio: np.ndarray,
    *,
    threshold: float = 0.5,
    min_silence_ms: int = 500,
    speech_pad_ms: int = 200,
) -> list[tuple[float, float]]:
    """离线检测整段音频中的语音区间，返回 [(开始秒, 结束秒), ...]。"""
    global _shared_model
    import torch
    from silero_vad import get_speech_timestamps

    with _shared_lock:
        if _shared_model is None:
            _shared_model = _load_model()
        stamps = get_speech_timestamps(
            torch.from_numpy(audio),
            _shared_model,
            sampling_rate=SAMPLE_RATE,
            threshold=threshold,
            min_silence_duration_ms=min_silence_ms,
            speech_pad_ms=speech_pad_ms,
            return_seconds=False,
        )
    return [(s["start"] / SAMPLE_RATE, s["end"] / SAMPLE_RATE) for s in stamps]


@dataclass
class VadFrame:
    """一个 32 ms 窗口的检测结果。"""

    end_sample: int  # 该窗口结束位置（相对会话起点的采样数）
    speech: bool


class StreamingVad:
    """流式 VAD：喂入任意长度的音频块，按 32 ms 窗口输出是否为语音。

    带滞回：进入语音用 threshold，退出语音用 threshold - 0.15，避免在边界抖动。
    每个实时会话使用独立的模型实例（Silero 模型内部带状态）。
    """

    def __init__(self, threshold: float = 0.5, model=None) -> None:
        self.threshold = threshold
        self.model = model if model is not None else _load_model()
        self._rest = np.zeros(0, dtype=np.float32)
        self._consumed = 0
        self._speaking = False

    def feed(self, chunk: np.ndarray) -> list[VadFrame]:
        import torch

        buf = np.concatenate([self._rest, chunk]) if self._rest.size else chunk
        frames: list[VadFrame] = []
        n = len(buf) // WINDOW
        for i in range(n):
            window = buf[i * WINDOW : (i + 1) * WINDOW]
            prob = float(self.model(torch.from_numpy(window.copy()), SAMPLE_RATE).item())
            if self._speaking:
                self._speaking = prob >= self.threshold - 0.15
            else:
                self._speaking = prob >= self.threshold
            self._consumed += WINDOW
            frames.append(VadFrame(end_sample=self._consumed, speech=self._speaking))
        self._rest = buf[n * WINDOW :].copy()
        return frames

    def reset(self) -> None:
        if hasattr(self.model, "reset_states"):
            self.model.reset_states()
        self._rest = np.zeros(0, dtype=np.float32)
        self._consumed = 0
        self._speaking = False
