"""默认处理器：PyAV（wheel 自带 FFmpeg 库，无需系统安装 ffmpeg）。"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from ..audio import SAMPLE_RATE
from .base import DecodeCancelled, DecodeError, MediaFormat, MediaHandler, ShouldStop

AUDIO_EXTS = ("mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "wma")
VIDEO_EXTS = ("mp4", "mkv", "mov", "avi", "webm", "flv", "wmv", "m4v", "ts")

# 每解码这么多个音频帧检查一次取消（一帧约 20–60 ms 音频，检查开销可忽略）
STOP_CHECK_EVERY = 32


class PyAVHandler(MediaHandler):
    """FFmpeg 能打开的绝大多数音视频格式都能处理。

    优先级最低且对任何扩展名都尝试：作为兜底，挂载的专用 handler 处理不了时最后由它尝试。
    不复用 faster_whisper.audio.decode_audio：它传入的 metadata_errors 参数在 PyAV 19 中已移除。
    """

    name = "pyav"
    priority = -100
    formats = tuple(MediaFormat(e, "audio") for e in AUDIO_EXTS) + tuple(MediaFormat(e, "video") for e in VIDEO_EXTS)

    def can_handle(self, path: Path) -> bool:
        return True

    def decode(self, path: Path, *, should_stop: ShouldStop | None = None) -> np.ndarray:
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
                for i, frame in enumerate(container.decode(stream)):
                    if should_stop is not None and i % STOP_CHECK_EVERY == 0 and should_stop():
                        raise DecodeCancelled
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
