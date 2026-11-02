"""音频解码与格式转换。所有内部处理统一为 16 kHz 单声道 float32。"""

from __future__ import annotations

from pathlib import Path

import numpy as np

SAMPLE_RATE = 16000


class DecodeError(RuntimeError):
    pass


def decode_file(path: str | Path) -> np.ndarray:
    """把任意音视频文件解码为 16 kHz 单声道 float32。

    使用 PyAV（wheel 自带 ffmpeg 库，无需系统安装 ffmpeg）。
    不复用 faster_whisper.audio.decode_audio：它传入的 metadata_errors 参数在 PyAV 19 中已移除。
    """
    import av

    try:
        container = av.open(str(path), mode="r")
    except av.error.FFmpegError as exc:
        raise DecodeError(f"无法打开媒体文件：{exc}") from exc

    with container:
        if not container.streams.audio:
            raise DecodeError("文件中没有音频轨")
        stream = container.streams.audio[0]
        stream.thread_type = "AUTO"
        resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
        chunks: list[np.ndarray] = []
        try:
            for frame in container.decode(stream):
                for out in resampler.resample(frame):
                    chunks.append(out.to_ndarray().reshape(-1))
        except av.error.InvalidDataError:
            # 文件尾部损坏时保留已解码的部分（常见于未正常结束的录音）
            pass
        for out in resampler.resample(None):  # 冲刷重采样器缓冲
            chunks.append(out.to_ndarray().reshape(-1))

    if not chunks:
        raise DecodeError("没有解码出任何音频")
    return np.concatenate(chunks).astype(np.float32) / 32768.0


def pcm16_to_float(data: bytes) -> np.ndarray:
    """实时协议中的 PCM16 小端字节流 -> float32 [-1, 1]。"""
    if len(data) % 2:
        data = data[:-1]
    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0


def duration_of(audio: np.ndarray) -> float:
    return len(audio) / SAMPLE_RATE
