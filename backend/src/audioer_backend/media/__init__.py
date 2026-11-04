"""音视频格式兼容层：把各种音视频文件解码为内部统一格式（16 kHz 单声道 float32）。

挂载新的格式处理方式：实现 `MediaHandler`（声明 name / priority / formats，实现 decode），
然后 `register_handler(MyHandler())`。调用方只使用 `decode_file`，不关心具体由哪个 handler 处理；
新 handler 声明的格式会经 `/v1/media/formats` 告知前端，文件选择与拖放随之放行。
默认只有 `PyAVHandler`（FFmpeg），它优先级最低并对任何文件兜底尝试。
"""

from __future__ import annotations

from .base import DecodeCancelled, DecodeError, MediaFormat, MediaHandler, ShouldStop
from .pyav import PyAVHandler
from .registry import MediaRegistry

registry = MediaRegistry()
registry.register(PyAVHandler())

register_handler = registry.register
decode_file = registry.decode
supported_formats = registry.formats

__all__ = [
    "DecodeCancelled",
    "DecodeError",
    "MediaFormat",
    "MediaHandler",
    "MediaRegistry",
    "PyAVHandler",
    "ShouldStop",
    "decode_file",
    "register_handler",
    "registry",
    "supported_formats",
]
