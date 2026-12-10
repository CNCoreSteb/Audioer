import wave

import numpy as np
import pytest

from audioer_backend.audio import pcm16_to_float
from audioer_backend.media import DecodeCancelled, DecodeError, decode_file


def write_wav(path, samples: np.ndarray, rate: int, channels: int = 1) -> None:
    data = (np.clip(samples, -1, 1) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(data.tobytes())


def test_decode_resamples_stereo_44k_to_mono_16k(tmp_path):
    rate = 44100
    t = np.arange(rate * 2) / rate
    mono = 0.5 * np.sin(2 * np.pi * 440 * t)
    stereo = np.stack([mono, mono], axis=1).reshape(-1)  # 交错的双声道
    path = tmp_path / "s.wav"
    write_wav(path, stereo, rate, channels=2)
    audio = decode_file(path)
    assert audio.dtype == np.float32
    assert len(audio) == pytest.approx(32000, abs=200)  # 2 秒 @ 16 kHz
    assert 0.3 < float(np.abs(audio).max()) <= 0.55


def test_decode_rejects_non_media(tmp_path):
    path = tmp_path / "x.wav"
    path.write_bytes(b"not a wav file at all")
    with pytest.raises(DecodeError):
        decode_file(path)


def test_decode_stops_when_cancelled(tmp_path):
    path = tmp_path / "long.wav"
    write_wav(path, np.zeros(16000 * 5), 16000)
    with pytest.raises(DecodeCancelled):
        decode_file(path, should_stop=lambda: True)


def test_pcm16_to_float_handles_odd_length():
    data = np.array([0, 16384, -32768], dtype="<i2").tobytes() + b"\x01"
    out = pcm16_to_float(data)
    assert out.tolist() == [0.0, 0.5, -1.0]
