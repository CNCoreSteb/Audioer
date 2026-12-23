"""faster-whisper 引擎的模型加载：错误的对齐头只在内存中修正（用假的 WhisperModel，不需要真实模型）。"""

import json

import faster_whisper
import pytest

from audioer_backend.engines.faster_whisper_engine import FasterWhisperEngine

# 官方 kotoba 转换版中照搬自 large-v3 的对齐头（节选），层号超出它的 2 层解码器
BAD_HEADS = [[7, 0], [10, 17], [25, 6]]


@pytest.fixture
def model_dir(tmp_path):
    (tmp_path / "config.json").write_text(json.dumps({"alignment_heads": BAD_HEADS, "lang_ids": [50259]}), encoding="utf-8")
    (tmp_path / "vocabulary.json").write_bytes(b'["a"]')
    (tmp_path / "model.bin").write_bytes(b"weights")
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
    assert config["alignment_heads"] and all(layer < 2 and head < 20 for layer, head in config["alignment_heads"])
    assert config["lang_ids"] == [50259]  # 其余配置保持不变
    assert files["model.bin"] == b"weights"
    assert files["vocabulary.json"] == b'["a"]'
    assert (model_dir / "config.json").read_bytes() == original  # 不改用户磁盘上的文件


def test_other_models_load_from_directory(model_dir, loaded):
    FasterWhisperEngine("whisper-large-v3-turbo", model_dir, "cpu", 0)
    assert loaded == [(str(model_dir), None)]
