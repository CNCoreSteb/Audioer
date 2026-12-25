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


# ---------------------------------------------------------------- PyAV：损坏的文件与中途变化的音轨


def encode(path, layouts=("stereo",), seconds=20, rate=48000, codec="aac", fmt=None):
    """生成测试音频：每段 seconds 秒，声道布局依次为 layouts；第 n 秒的音量不同，便于核对时间位置。"""
    import av

    for i, layout in enumerate(layouts):
        with av.open(str(path) + f".{i}", "w", format=fmt) as out:
            stream = out.add_stream(codec, rate=rate, layout=layout)
            channels = stream.layout.nb_channels
            t = np.arange(rate * seconds) / rate
            mono = np.where(t % 5 < 1, 0.5 * np.sin(2 * np.pi * 440 * t), 0).astype(np.float32)  # 每 5 秒响 1 秒
            for start in range(0, len(mono), 1024):
                block = np.tile(mono[start : start + 1024], (channels, 1))
                frame = av.AudioFrame.from_ndarray(block, format="fltp", layout=layout)
                frame.sample_rate = rate
                frame.pts = start
                out.mux(stream.encode(frame))
            out.mux(stream.encode(None))
    path.write_bytes(b"".join((path.parent / f"{path.name}.{i}").read_bytes() for i in range(len(layouts))))


def encode_two_audio_tracks(path, seconds=2, rate=48000):
    """生成两条音轨的 MKV：第一条静音，第二条 880 Hz 并标记为默认音轨。"""
    import av
    from av.stream import Disposition

    with av.open(str(path), "w", format="matroska") as out:
        streams = [out.add_stream("aac", rate=rate, layout="mono") for _ in range(2)]
        streams[0].disposition = Disposition(0)
        streams[1].disposition = Disposition.default
        for start in range(0, rate * seconds, 1024):
            n = min(1024, rate * seconds - start)
            t = (np.arange(n) + start) / rate
            for index, stream in enumerate(streams):
                samples = 0.5 * np.sin(2 * np.pi * 880 * t) if index == 1 else np.zeros(n)
                frame = av.AudioFrame.from_ndarray(samples.astype(np.float32)[None, :], format="fltp", layout="mono")
                frame.sample_rate = rate
                frame.pts = start
                out.mux(stream.encode(frame))
        for stream in streams:
            out.mux(stream.encode(None))


def test_decodes_default_audio_track(tmp_path):
    """多音轨视频优先解容器标记的默认音轨；第一条静音、第二条有声，选错会很明显。"""
    import av
    from av.stream import Disposition

    path = tmp_path / "two-tracks.mkv"
    encode_two_audio_tracks(path)
    with av.open(str(path)) as container:  # 顺便确认当前 PyAV 写出 / 读回 disposition 的方式
        assert not container.streams.audio[0].disposition & Disposition.default
        assert container.streams.audio[1].disposition & Disposition.default

    audio = PyAVHandler().decode(path)
    assert len(audio) / 16000 == pytest.approx(2, abs=0.3)
    assert np.max(np.abs(audio)) > 0.1


def onsets(audio):
    """每次响起的时刻（秒）。"""
    level = np.abs(audio[: len(audio) // 1600 * 1600]).reshape(-1, 1600).max(axis=1) > 0.1
    return [round(i / 10, 1) for i in range(len(level)) if level[i] and (i == 0 or not level[i - 1])]


@pytest.mark.parametrize(("name", "codec", "fmt"), [("a.ts", "aac", "mpegts"), ("a.mp3", "libmp3lame", "mp3"), ("a.m4a", "aac", "mp4")])
def test_damaged_part_is_skipped_and_timeline_kept(tmp_path, name, codec, fmt):
    path = tmp_path / name
    encode(path, codec=codec, fmt=fmt)
    data = bytearray(path.read_bytes())
    pos = len(data) // 5  # 在 20% 处破坏 2 KB
    data[pos : pos + 2048] = bytes((i * 37 + 11) % 256 for i in range(2048))
    path.write_bytes(data)
    audio = PyAVHandler().decode(path)
    assert len(audio) / 16000 == pytest.approx(20, abs=0.5)
    # 损坏处之后的声音仍在原来的时间
    assert [t for t in onsets(audio) if t > 8] == pytest.approx([10.0, 15.0], abs=0.25)


def test_audio_parameters_may_change_midway(tmp_path):
    """电视录像在节目与广告之间切换立体声 / 5.1 声道。"""
    path = tmp_path / "tv.ts"
    encode(path, layouts=("stereo", "5.1"), seconds=10, fmt="mpegts")
    audio = PyAVHandler().decode(path)
    assert len(audio) / 16000 == pytest.approx(20, abs=0.5)
    assert onsets(audio) == pytest.approx([0.0, 5.0, 10.0, 15.0], abs=0.3)


def test_lost_ogg_pages_keep_the_timeline(tmp_path):
    """Ogg 损坏一页时解码器不会报错，只是时间戳跳过一段：同样要补静音，否则后面的字幕全部提前。"""
    path = tmp_path / "a.ogg"
    encode(path, codec="libopus", fmt="ogg")
    data = bytearray(path.read_bytes())
    pos = len(data) // 5
    data[pos : pos + 2048] = bytes(2048)
    path.write_bytes(data)
    audio = PyAVHandler().decode(path)
    assert len(audio) / 16000 == pytest.approx(20, abs=0.5)
    assert [t for t in onsets(audio) if t > 8] == pytest.approx([10.0, 15.0], abs=0.25)


def test_frame_that_cannot_be_converted_is_skipped(tmp_path, monkeypatch):
    """损坏的数据包偶尔会“成功”解出不存在的声道布局：只跳过这一帧，不能让整个文件失败。"""
    import av

    path = tmp_path / "a.m4a"
    encode(path, fmt="mp4")
    real, calls = av.AudioResampler, []

    class Resampler:
        def __init__(self, **kw):
            self._inner = real(**kw)

        def resample(self, frame):
            calls.append(frame)
            if len(calls) in (100, 101):
                raise ValueError("Invalid argument")
            return self._inner.resample(frame)

    monkeypatch.setattr(av, "AudioResampler", Resampler)
    audio = PyAVHandler().decode(path)
    assert len(audio) / 16000 == pytest.approx(20, abs=0.5)
    assert onsets(audio) == pytest.approx([0.0, 5.0, 10.0, 15.0], abs=0.25)


def test_unreadable_file_reports_error(tmp_path):
    path = tmp_path / "bad.mp3"
    path.write_bytes(b"not audio" * 100)
    with pytest.raises(DecodeError):
        PyAVHandler().decode(path)
