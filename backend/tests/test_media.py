"""格式处理器注册表：优先级、失败后换下一个、取消、格式声明。"""

from pathlib import Path

import numpy as np
import pytest

from audioer_backend.media import (
    DecodeCancelled,
    DecodeError,
    MediaFormat,
    MediaHandler,
    MediaRegistry,
    PyAVHandler,
    supported_formats,
)


class StubHandler(MediaHandler):
    def __init__(self, name, priority=0, exts=("abc",), result=None, error=None):
        self.name = name
        self.priority = priority
        self.formats = tuple(MediaFormat(e, "audio") for e in exts)
        self.result = result
        self.error = error
        self.calls = 0

    def decode(self, path, *, should_stop=None):
        self.calls += 1
        if should_stop is not None and should_stop():
            raise DecodeCancelled
        if self.error is not None:
            raise self.error
        return self.result


def test_picks_highest_priority_handler_that_can_handle():
    reg = MediaRegistry()
    low = StubHandler("low", priority=0, result=np.zeros(3, np.float32))
    high = StubHandler("high", priority=10, result=np.ones(2, np.float32))
    other = StubHandler("other", priority=99, exts=("xyz",), result=np.zeros(1, np.float32))
    for h in (low, high, other):
        reg.register(h)
    assert [h.name for h in reg.handlers()] == ["other", "high", "low"]
    assert reg.decode(Path("a.ABC")).tolist() == [1.0, 1.0]  # 扩展名不区分大小写
    assert (low.calls, high.calls, other.calls) == (0, 1, 0)


def test_falls_back_to_next_handler_and_reports_all_failures():
    reg = MediaRegistry()
    broken = StubHandler("broken", priority=10, error=RuntimeError("bug"))
    refuses = StubHandler("refuses", priority=5, error=DecodeError("加密格式"))
    ok = StubHandler("ok", priority=0, result=np.ones(4, np.float32))
    for h in (broken, refuses, ok):
        reg.register(h)
    assert len(reg.decode(Path("a.abc"))) == 4

    reg.unregister("ok")
    with pytest.raises(DecodeError) as exc:
        reg.decode(Path("a.abc"))
    assert "broken：RuntimeError: bug" in str(exc.value)
    assert "refuses：加密格式" in str(exc.value)


def test_cancellation_is_not_treated_as_failure():
    reg = MediaRegistry()
    first = StubHandler("first", priority=1, result=np.ones(1, np.float32))
    second = StubHandler("second", priority=0, result=np.ones(1, np.float32))
    reg.register(first)
    reg.register(second)
    with pytest.raises(DecodeCancelled):
        reg.decode(Path("a.abc"), should_stop=lambda: True)
    assert second.calls == 0  # 取消后不再尝试其它 handler


def test_unknown_format_and_replacing_by_name():
    reg = MediaRegistry()
    reg.register(StubHandler("x", result=np.ones(1, np.float32)))
    with pytest.raises(DecodeError, match="不支持的文件格式"):
        reg.decode(Path("a.zzz"))
    reg.register(StubHandler("x", exts=("zzz",), result=np.ones(2, np.float32)))
    assert len(reg.handlers()) == 1
    assert len(reg.decode(Path("a.zzz"))) == 2


def test_formats_prefer_higher_priority_handler():
    reg = MediaRegistry()
    reg.register(PyAVHandler())
    reg.register(StubHandler("amr", priority=5, exts=("amr", "mp3")))
    formats = {f["ext"]: f for f in reg.formats()}
    assert formats["amr"]["handler"] == "amr"
    assert formats["mp3"]["handler"] == "amr"
    assert formats["mp4"] == {"ext": "mp4", "kind": "video", "handler": "pyav"}


def test_default_registry_declares_common_formats():
    exts = {f["ext"]: f["kind"] for f in supported_formats()}
    assert exts["mp3"] == "audio" and exts["mkv"] == "video"
