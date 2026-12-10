"""内部音频格式：所有处理统一为 16 kHz 单声道 float32。

文件解码（各种音视频格式）见 `media` 包；这里只放与格式无关的小工具。
"""

from __future__ import annotations

import numpy as np

SAMPLE_RATE = 16000


def pcm16_to_float(data: bytes) -> np.ndarray:
    """实时协议中的 PCM16 小端字节流 -> float32 [-1, 1]。"""
    if len(data) % 2:
        data = data[:-1]
    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0


def duration_of(audio: np.ndarray) -> float:
    return len(audio) / SAMPLE_RATE
