"""媒体处理器注册表：按优先级挑选 handler，失败时依次尝试下一个。"""

from __future__ import annotations

import logging
from pathlib import Path

import numpy as np

from .base import DecodeCancelled, DecodeError, MediaHandler, ShouldStop

log = logging.getLogger(__name__)


class MediaRegistry:
    def __init__(self) -> None:
        self._handlers: list[MediaHandler] = []

    def register(self, handler: MediaHandler) -> None:
        """挂载 handler；同名的会被替换。按 priority 从高到低排列（同优先级先注册的在前）。"""
        if not handler.name:
            raise ValueError("handler 必须有 name")
        self._handlers = [h for h in self._handlers if h.name != handler.name]
        self._handlers.append(handler)
        self._handlers.sort(key=lambda h: -h.priority)  # sort 是稳定的

    def unregister(self, name: str) -> None:
        self._handlers = [h for h in self._handlers if h.name != name]

    def handlers(self) -> list[MediaHandler]:
        return list(self._handlers)

    def candidates(self, path: Path) -> list[MediaHandler]:
        return [h for h in self._handlers if h.can_handle(path)]

    def formats(self) -> list[dict]:
        """所有 handler 声明的格式（同一扩展名取优先级最高的 handler），供前端过滤可添加的文件。"""
        seen: dict[str, dict] = {}
        for h in self._handlers:
            for f in h.formats:
                seen.setdefault(f.ext, {"ext": f.ext, "kind": f.kind, "handler": h.name})
        return sorted(seen.values(), key=lambda f: (f["kind"], f["ext"]))

    def decode(self, path: str | Path, *, should_stop: ShouldStop | None = None) -> np.ndarray:
        """解码为 16 kHz 单声道 float32。依次尝试能处理的 handler，全部失败时汇总原因。"""
        path = Path(path)
        handlers = self.candidates(path)
        if not handlers:
            raise DecodeError(f"不支持的文件格式：{path.suffix or path.name}")
        errors: list[tuple[str, str]] = []
        for h in handlers:
            try:
                audio = h.decode(path, should_stop=should_stop)
            except DecodeCancelled:
                raise
            except DecodeError as exc:
                log.info("%s 无法解码 %s：%s", h.name, path.name, exc)
                errors.append((h.name, str(exc)))
                continue
            except Exception as exc:  # noqa: BLE001 - 某个 handler 的缺陷不应挡住其它 handler
                log.exception("%s 解码 %s 时出错", h.name, path.name)
                errors.append((h.name, f"{type(exc).__name__}: {exc}"))
                continue
            if len(audio) == 0:
                errors.append((h.name, "没有解码出任何音频"))
                continue
            return audio
        if len(errors) == 1:
            raise DecodeError(errors[0][1])
        raise DecodeError("；".join(f"{name}：{msg}" for name, msg in errors))
