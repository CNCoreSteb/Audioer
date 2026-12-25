"""翻译大模型：GGUF 元数据读取、导入本地 GGUF、精选目录条目，以及与语音识别模型的隔离。"""

from __future__ import annotations

import json
import struct
from pathlib import Path

import pytest

from audioer_backend.engines.manager import EngineManager
from audioer_backend.llm.gguf import MAX_STRING, GgufError, read_gguf
from audioer_backend.models.store import COMPLETE_MARKER, GGUF_IMPORT_FILE, ModelStore, gguf_display_name

# ---------------------------------------------------------------- 构造 GGUF


def _s(text: str) -> bytes:
    raw = text.encode("utf-8")
    return struct.pack("<Q", len(raw)) + raw


def write_gguf(path: Path, kv: list[tuple[str, str, object]]) -> Path:
    """写一个只含元数据的 GGUF v3 文件。类型：str / u32 / strs（字符串数组）/ i32s（int32 数组）。"""
    body = b""
    for key, kind, value in kv:
        body += _s(key)
        if kind == "str":
            body += struct.pack("<I", 8) + _s(value)  # type: ignore[arg-type]
        elif kind == "u32":
            body += struct.pack("<I", 4) + struct.pack("<I", value)
        elif kind == "strs":
            items = list(value)  # type: ignore[call-overload]
            body += struct.pack("<I", 9) + struct.pack("<I", 8) + struct.pack("<Q", len(items))
            body += b"".join(_s(x) for x in items)
        elif kind == "i32s":
            items = list(value)  # type: ignore[call-overload]
            body += struct.pack("<I", 9) + struct.pack("<I", 5) + struct.pack("<Q", len(items))
            body += struct.pack(f"<{len(items)}i", *items)
    header = b"GGUF" + struct.pack("<I", 3) + struct.pack("<Q", 0) + struct.pack("<Q", len(kv))
    path.write_bytes(header + body + b"\0" * 64)  # 末尾随便放点“张量数据”
    return path


def index_like_gguf(path: Path, name: str = "9b") -> Path:
    # 与真实 Index-Translate GGUF 一致：general.name 只有 "9b"，靠文件名识别
    return write_gguf(
        path,
        [
            ("general.architecture", "str", "qwen35"),
            ("general.name", "str", name),
            ("general.file_type", "u32", 7),
            ("qwen35.context_length", "u32", 262144),
            ("tokenizer.ggml.tokens", "strs", [f"t{i}" for i in range(2000)]),
            ("tokenizer.ggml.token_type", "i32s", list(range(2000))),
            ("tokenizer.chat_template", "str", "x" * (MAX_STRING + 10)),
        ],
    )


# ---------------------------------------------------------------- 读取


def test_read_gguf_metadata_skips_large_arrays(tmp_path):
    info = read_gguf(index_like_gguf(tmp_path / "m.gguf"))
    assert info.architecture == "qwen35" and info.display_name == "9b"
    assert info.context_length == 262144
    assert info.metadata["tokenizer.ggml.tokens.len"] == 2000
    assert "tokenizer.ggml.tokens" not in info.metadata  # 大数组不保存
    assert len(info.metadata["tokenizer.chat_template"]) == MAX_STRING  # type: ignore[arg-type]


def test_read_gguf_rejects_other_files(tmp_path):
    bad = tmp_path / "x.gguf"
    bad.write_bytes(b"NOTGGUF")
    with pytest.raises(GgufError, match="不是 GGUF"):
        read_gguf(bad)
    truncated = tmp_path / "t.gguf"
    truncated.write_bytes(index_like_gguf(tmp_path / "full.gguf").read_bytes()[:40])
    with pytest.raises(GgufError):
        read_gguf(truncated)
    # 层层嵌套的数组（构造的恶意文件）：报 GgufError 而不是递归过深崩溃
    nested = _s("evil") + struct.pack("<I", 9) + (struct.pack("<I", 9) + struct.pack("<Q", 1)) * 5000
    deep = tmp_path / "deep.gguf"
    deep.write_bytes(b"GGUF" + struct.pack("<I", 3) + struct.pack("<Q", 0) + struct.pack("<Q", 1) + nested)
    with pytest.raises(GgufError, match="嵌套"):
        read_gguf(deep)


@pytest.mark.parametrize(
    "file_name, expected",
    [
        ("Index-Translate-2B.Q4_K_M.gguf", ("Index-Translate-2B", "Q4_K_M")),
        ("qwen3.5-9b-instruct-q8_0.gguf", ("qwen3.5-9b-instruct", "Q8_0")),
        ("Some-Model-IQ4_XS-00001-of-00003.gguf", ("Some-Model", "IQ4_XS")),
        ("plain.gguf", ("plain", None)),
    ],
)
def test_gguf_display_name(file_name, expected):
    assert gguf_display_name(file_name, None) == expected


# ---------------------------------------------------------------- 导入与目录


@pytest.fixture
def store(tmp_path):
    published, removed = [], []
    s = ModelStore(
        tmp_path / "models",
        publish=published.append,
        engine_unavailable_reason=lambda e: None,
        publish_removed=removed.append,
    )
    return s, published, removed


def test_import_gguf_detects_profile_from_file_name(store, tmp_path):
    s, published, removed = store
    path = index_like_gguf(tmp_path / "Index-Translate-9B.Q8_0.gguf")
    info = s.import_gguf(str(path))
    assert info.kind == "llm" and info.imported and info.status == "installed"
    assert info.name == "Index-Translate-9B" and info.quant == "Q8_0"
    assert info.profile == "index-translate"
    assert info.file_path == str(path.resolve())
    assert published[-1].id == info.id
    # 重复导入同一文件：同一个 id，不会重复出现
    assert s.import_gguf(str(path)).id == info.id
    assert [m.id for m in s.list()].count(info.id) == 1

    served = s.llm_model(info.id)
    assert served.path == path.resolve() and served.profile == "index-translate"

    # 移除：只删登记，不动用户文件
    s.delete(info.id)
    assert path.exists() and removed == [info.id]
    assert info.id not in [m.id for m in s.list()]


def test_import_sharded_gguf_uses_first_shard_and_counts_all_shards(store, tmp_path):
    s, *_ = store
    first = index_like_gguf(tmp_path / "Index-Translate-9B.Q8_0-00001-of-00003.gguf")
    second = index_like_gguf(tmp_path / "Index-Translate-9B.Q8_0-00002-of-00003.gguf")
    third = index_like_gguf(tmp_path / "Index-Translate-9B.Q8_0-00003-of-00003.gguf")

    info = s.import_gguf(str(second))
    assert info.file_path == str(first.resolve())
    assert s.llm_model(info.id).path == first.resolve()
    meta = json.loads((s.home_for(info.id) / GGUF_IMPORT_FILE).read_text(encoding="utf-8"))
    assert meta["sizeBytes"] == sum(p.stat().st_size for p in (first, second, third))


def test_import_sharded_gguf_requires_all_shards(store, tmp_path):
    s, *_ = store
    first = index_like_gguf(tmp_path / "Index-Translate-9B.Q8_0-00001-of-00003.gguf")
    index_like_gguf(tmp_path / "Index-Translate-9B.Q8_0-00003-of-00003.gguf")
    with pytest.raises(ValueError, match="00002-of-00003"):
        s.import_gguf(str(first))
    assert s._gguf_ids() == []

    second = index_like_gguf(tmp_path / "Other-00002-of-00002.gguf")
    with pytest.raises(ValueError, match="00001-of-00002"):
        s.import_gguf(str(second))
    assert s._gguf_ids() == []


def test_import_gguf_generic_profile_and_quant_from_metadata(store, tmp_path):
    s, *_ = store
    path = index_like_gguf(tmp_path / "my-model.gguf", name="My Model")
    info = s.import_gguf(str(path))
    assert info.profile == "generic" and info.quant == "Q8_0"  # general.file_type = 7


def test_import_gguf_rejects_bad_input(store, tmp_path):
    s, *_ = store
    with pytest.raises(ValueError, match="不存在"):
        s.import_gguf(str(tmp_path / "nope.gguf"))
    not_gguf = tmp_path / "a.txt"
    not_gguf.write_text("x")
    with pytest.raises(ValueError, match=".gguf"):
        s.import_gguf(str(not_gguf))
    mmproj = write_gguf(tmp_path / "x.mmproj-Q8_0.gguf", [("general.type", "str", "mmproj")])
    with pytest.raises(ValueError, match="mmproj"):
        s.import_gguf(str(mmproj))


def test_catalog_llm_entries_and_isolation_from_asr(store):
    s, *_ = store
    models = {m.id: m for m in s.list()}
    m = models["index-translate-2b"]
    assert m.kind == "llm" and m.engine == "llama.cpp" and m.profile == "index-translate" and m.quant == "Q4_K_M"
    assert models["whisper-large-v3-turbo"].kind == "asr"
    with pytest.raises(ValueError, match="尚未下载"):
        s.llm_model("index-translate-2b")
    with pytest.raises(KeyError):
        s.llm_model("whisper-large-v3-turbo")  # 语音识别模型不能交给 llama-server

    # 已安装的翻译模型也不会被当作语音识别模型使用
    home = s.home_for("index-translate-2b")
    home.mkdir(parents=True)
    (home / "Index-Translate-2B.Q4_K_M.gguf").write_bytes(b"GGUF")
    (home / COMPLETE_MARKER).write_text("ok")
    assert s.llm_model("index-translate-2b").path == home / "Index-Translate-2B.Q4_K_M.gguf"
    assert not EngineManager(s, "cpu").usable("index-translate-2b")
