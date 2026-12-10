"""媒体处理器（handler）接口。

一个 handler 负责把某些音视频文件解码为内部统一格式（16 kHz 单声道 float32）。
注册到 `media.registry` 后，`decode_file` 按优先级挑选能处理该文件的 handler，
失败时依次尝试下一个，因此可以在不改动调用方的情况下挂载新的格式处理方式，例如：
专有 / 加密音频格式、调用外部 ffmpeg 的兜底解码、远程流媒体等。
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Literal

import numpy as np

# 返回 True 表示调用方已取消，handler 应尽快抛出 DecodeCancelled
ShouldStop = Callable[[], bool]


class DecodeError(RuntimeError):
    """无法解码（格式不支持、文件损坏、没有音轨等）。消息为中文，会直接显示给用户。"""


class DecodeCancelled(Exception):
    """解码过程中收到取消请求。"""


@dataclass(frozen=True)
class MediaFormat:
    """handler 声明支持的格式：小写扩展名（不含点）与音频 / 视频类别。"""

    ext: str
    kind: Literal["audio", "video"]


class MediaHandler(ABC):
    """一种格式处理方式。子类至少设置 name、formats 并实现 decode。"""

    #: 唯一名称（日志、/v1/media/formats 中使用；同名注册会替换旧的）
    name: str = ""
    #: 多个 handler 都能处理同一文件时，数值大的先尝试
    priority: int = 0
    #: 声明支持的格式：经 /v1/media/formats 告知前端，用于文件选择与拖放过滤
    formats: tuple[MediaFormat, ...] = ()

    def can_handle(self, path: Path) -> bool:
        """是否尝试处理该文件；默认按扩展名匹配 formats。"""
        ext = path.suffix.lower().lstrip(".")
        return any(f.ext == ext for f in self.formats)

    @abstractmethod
    def decode(self, path: Path, *, should_stop: ShouldStop | None = None) -> np.ndarray:
        """解码为 16 kHz 单声道 float32（取值 [-1, 1]）。

        无法处理时抛出 DecodeError（注册表会继续尝试其它 handler）；
        should_stop 返回 True 时应尽快抛出 DecodeCancelled（长文件解码可能需要十几秒）。
        """
