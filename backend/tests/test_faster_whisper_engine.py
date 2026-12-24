"""faster-whisper 引擎的模型加载：与权重不符的配置只在内存中修正（用假的 WhisperModel，不需要真实模型）。"""

import json

import faster_whisper
import pytest

from audioer_backend.engines.faster_whisper_engine import FasterWhisperEngine
from tests.test_custom_models import fake_ct2

# 官方 kotoba 转换版中照搬自 large-v3 的对齐头（节选），层号超出它的 2 层解码器
BAD_HEADS = [[7, 0], [10, 17], [25, 6]]


@pytest.fixture
def model_dir(tmp_path):
    (tmp_path / "config.json").write_text(json.dumps({"alignment_heads": BAD_HEADS, "lang_ids": [50259]}), encoding="utf-8")
    (tmp_path / "vocabulary.json").write_bytes(b'["a"]')
    (tmp_path / "model.bin").write_bytes(fake_ct2(decoder_layers=2))  # kotoba：2 层解码器、每层 20 个头
    return tmp_path


@pytest.fixture
def loaded(monkeypatch):
    """记录 WhisperModel 的构造参数；文件句柄在构造期间读出内容（引擎随后会关闭它）。"""
    calls = []

    class FakeWhisperModel:
        def __init__(self, path, *, device, compute_type, files=None):
            if files is not None:
                files = {k: v if isinstance(v, bytes) else v.read() for k, v in files.items()}
            calls.append((path, files))

    monkeypatch.setattr(faster_whisper, "WhisperModel", FakeWhisperModel)
    return calls


def test_kotoba_alignment_heads_fixed_in_memory(model_dir, loaded):
    original = (model_dir / "config.json").read_bytes()
    FasterWhisperEngine("kotoba-whisper-v2.0", model_dir, "cpu", 0)
    path, files = loaded[0]
    assert path == str(model_dir)
    config = json.loads(files["config.json"])
    assert config["alignment_heads"] == [[1, head] for head in range(20)]
    assert config["lang_ids"] == [50259]  # 其余配置保持不变
    assert files["model.bin"] == fake_ct2(decoder_layers=2)
    assert files["vocabulary.json"] == b'["a"]'
    assert (model_dir / "config.json").read_bytes() == original  # 不改用户磁盘上的文件


@pytest.mark.parametrize("heads", [[[2, 4], [3, 19]], None])
def test_valid_config_loads_from_directory(model_dir, loaded, heads):
    """配置与权重相符，或没有对齐头（CTranslate2 自行选择）：不做改动，直接从文件夹加载。"""
    (model_dir / "model.bin").write_bytes(fake_ct2(decoder_layers=4))
    (model_dir / "config.json").write_text(json.dumps({"alignment_heads": heads} if heads else {}), encoding="utf-8")
    FasterWhisperEngine("whisper-large-v3-turbo", model_dir, "cpu", 0)
    assert loaded == [(str(model_dir), None)]


@pytest.mark.parametrize("heads", [[], [[1, 20]], [[-1, 0]], [[1]], "x"])
def test_malformed_heads_are_replaced(model_dir, loaded, heads):
    (model_dir / "config.json").write_text(json.dumps({"alignment_heads": heads}), encoding="utf-8")
    FasterWhisperEngine("custom-x", model_dir, "cpu", 0)
    assert json.loads(loaded[0][1]["config.json"])["alignment_heads"] == [[1, head] for head in range(20)]


def test_missing_preprocessor_config_uses_mel_count_from_weights(model_dir, loaded):
    """128 个梅尔频带的模型缺少 preprocessor_config.json 时，faster-whisper 会按 80 计算而无法识别。"""
    (model_dir / "model.bin").write_bytes(fake_ct2(decoder_layers=2, mels=128))
    FasterWhisperEngine("custom-x", model_dir, "cpu", 0)
    assert json.loads(loaded[0][1]["preprocessor_config.json"]) == {"feature_size": 128}


def test_unreadable_weights_are_left_to_the_library(model_dir, loaded):
    (model_dir / "model.bin").write_bytes(b"weights")
    FasterWhisperEngine("custom-x", model_dir, "cpu", 0)
    assert loaded == [(str(model_dir), None)]
