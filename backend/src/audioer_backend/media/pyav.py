"""默认处理器：PyAV（wheel 自带 FFmpeg 库，无需系统安装 ffmpeg）。"""

from __future__ import annotations

import logging
from pathlib import Path

import numpy as np

from ..audio import SAMPLE_RATE
from .base import DecodeCancelled, DecodeError, MediaFormat, MediaHandler, ShouldStop

AUDIO_EXTS = ("mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "wma")
VIDEO_EXTS = ("mp4", "mkv", "mov", "avi", "webm", "flv", "wmv", "m4v", "ts")

log = logging.getLogger(__name__)

# 每读取这么多个数据包检查一次取消（一个约 20–60 ms 音频，检查开销可忽略）
STOP_CHECK_EVERY = 32
# 读取连续失败这么多次后放弃剩余部分（文件尾部损坏时每次读取都会失败）
MAX_READ_ERRORS = 100
# 跳过损坏部分后补静音的最大长度（秒）：时间戳本身也可能损坏，跨度过大时不可信
MAX_GAP = 600.0
# 没有报告损坏、但时间戳跳过了这么多（秒）：Ogg 丢失一页时解码器不会报错，录屏暂停等也会留下空档。
# 更小的跳变是各容器时间戳取整的误差
SILENT_GAP = 0.1


class _Mono16k:
    """把解码出的音频帧重采样为 16 kHz 单声道并拼接。

    - 音轨参数中途变化（电视录像在节目与广告之间切换立体声 / 5.1 声道）时重建重采样器
    - 跳过损坏的数据、或时间戳中间有空档时，按时间戳补上等长的静音，后面字幕的时间不会提前
    """

    def __init__(self, total: float | None) -> None:
        self.total = total  # 容器声明的总时长（秒），用于判断时间戳是否可信
        self.chunks: list[np.ndarray] = []
        self.samples = 0
        self._resampler = None
        self._format: tuple | None = None
        self._end: float | None = None  # 上一帧结束的时间戳
        self._damaged = False

    def mark_damaged(self) -> None:
        self._damaged = True

    def _append(self, data: np.ndarray) -> None:
        self.chunks.append(data)
        self.samples += len(data)

    def flush(self) -> None:
        """取出重采样器缓冲中的剩余部分；之后的帧使用新的重采样器。"""
        if self._resampler is not None:
            for out in self._resampler.resample(None):
                self._append(out.to_ndarray().reshape(-1))
            self._resampler = None

    def add(self, frame) -> None:
        import av

        start = float(frame.pts * frame.time_base) if frame.pts is not None and frame.time_base else None
        if start is not None and self._end is not None:
            gap = start - self._end
            # 没有报告损坏时，只在能用总时长核对的情况下相信时间戳
            fits = self._damaged if self.total is None else self.samples / SAMPLE_RATE + gap <= self.total + 1
            if (0.01 if self._damaged else SILENT_GAP) < gap <= MAX_GAP and fits:
                self.flush()
                self._append(np.zeros(int(gap * SAMPLE_RATE), dtype=np.int16))
                self._end = start
        self._damaged = False

        fmt = (frame.format.name, frame.layout.name, frame.sample_rate)
        if fmt != self._format:
            self.flush()
            self._format = fmt
        if self._resampler is None:
            self._resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
        for out in self._resampler.resample(frame):
            self._append(out.to_ndarray().reshape(-1))
        self._end = start + frame.samples / frame.sample_rate if start is not None else None

    def skip_frame(self) -> None:
        """这一帧无法转换（损坏的数据偶尔会解出不存在的声道布局）：放弃它，之后的帧用新的重采样器。"""
        self._resampler = self._format = None
        self._damaged = True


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
            # 多音轨视频按容器标记解“默认”音轨（常见于配音 / 原声并存）；没有标记时沿用第一条
            stream = next(
                (s for s in container.streams.audio if s.disposition & av.stream.Disposition.default),
                container.streams.audio[0],
            )
            stream.thread_type = "AUTO"
            out = _Mono16k(container.duration / av.time_base if container.duration else None)
            # 逐个数据包解码：损坏的只跳过它自己。用 container.decode 的话第一处损坏就会结束解码，
            # 后面完好的内容全部丢失，而任务看起来是正常完成的
            damaged = read_errors = count = 0
            packets = container.demux(stream)
            while True:
                if should_stop is not None and count % STOP_CHECK_EVERY == 0 and should_stop():
                    raise DecodeCancelled
                count += 1
                try:
                    packet = next(packets)
                except StopIteration:
                    break
                except av.error.InvalidDataError:
                    # 容器结构损坏：从下一个可识别的位置继续读；连续失败说明剩余部分都无法读取
                    # （常见于未正常结束的录音），保留已解码的部分
                    out.mark_damaged()
                    damaged += 1
                    read_errors += 1
                    if read_errors >= MAX_READ_ERRORS:
                        break
                    packets = container.demux(stream)
                    continue
                read_errors = 0
                try:
                    frames = packet.decode()
                except av.error.FFmpegError:
                    out.mark_damaged()
                    damaged += 1
                    continue
                for frame in frames:
                    try:
                        out.add(frame)
                    except (av.error.FFmpegError, ValueError):
                        out.skip_frame()
                        damaged += 1
            out.flush()
            if damaged:
                log.warning("%s 有 %d 处数据损坏，已跳过", path.name, damaged)

        if not out.samples:
            raise DecodeError("没有解码出任何音频")
        return np.concatenate(out.chunks).astype(np.float32) / 32768.0
