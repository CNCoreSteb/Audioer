"""用户自己的语音识别模型：格式识别、登记、下载、转换（用假的转换函数，不需要真实模型）与删除。"""

import asyncio
import json
import shutil
import struct
import time
from pathlib import Path

import pytest

from audioer_backend import components
from audioer_backend.engines.manager import EngineManager, NoModelError
from audioer_backend.models import custom
from audioer_backend.models.catalog import ALIGNER
from audioer_backend.models.ct2 import Ct2Error, read_whisper_shape
from audioer_backend.models.custom import CustomModelError, detect, detect_dir, parse_repo, select_files
from audioer_backend.models.store import COMPLETE_MARKER, ModelDeleteError
from tests import test_models
from tests.test_models import hub, store  # noqa: F401 - pytest 夹具


def fake_ct2(*, encoder_layers=2, decoder_layers=2, mels=80, vocab=51866, width=1280, spec="WhisperSpec") -> bytes:
    """只有变量名与形状、权重各 4 字节的 model.bin（格式见 ctranslate2 的 ModelSpec._serialize）。"""
    text = lambda s: struct.pack("<H", len(s) + 1) + s.encode() + b"\0"  # noqa: E731
    shapes = {"encoder/conv1/weight": (width, mels, 3), "decoder/embeddings/weight": (vocab, width), "decoder/num_heads": ()}
    shapes |= {f"encoder/layer_{i}/ffn/linear_0/weight": (4, 4) for i in range(encoder_layers)}
    shapes |= {f"decoder/layer_{i}/ffn/linear_0/weight": (4, 4) for i in range(decoder_layers)}
    out = struct.pack("<I", 6) + text(spec) + struct.pack("<II", 3, len(shapes))
    for name, dims in shapes.items():
        out += text(name) + struct.pack(f"<B{len(dims)}I", len(dims), *dims) + struct.pack("<BI", 0, 4) + b"\0" * 4
    return out + struct.pack("<I", 0)


CT2_CONFIG = {"alignment_heads": [[1, 0]], "lang_ids": [50259], "suppress_ids": []}
HF_CONFIG = {"model_type": "whisper", "vocab_size": 51866, "encoder_layers": 32, "decoder_layers": 32}
QWEN_CONFIG = {"model_type": "qwen3_asr", "thinker_config": {"model_type": "qwen3_asr"}}
QWEN_FILES = ["preprocessor_config.json", "tokenizer_config.json", "vocab.json", "merges.txt", "model.safetensors"]


def write(folder: Path, config: dict | None, files: dict[str, bytes] | list[str] = ()) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    if config is not None:
        (folder / "config.json").write_text(json.dumps(config), encoding="utf-8")
    for name in files:
        (folder / name).write_bytes(files[name] if isinstance(files, dict) else b"{}")
    return folder


def ct2_folder(folder: Path, **shape) -> Path:
    return write(folder, CT2_CONFIG, {"model.bin": fake_ct2(**shape), "tokenizer.json": b"{}", "vocabulary.txt": b"a"})


def listing(*names: str) -> list[tuple[str, int]]:
    return [(n, 10) for n in names]


# ---------------------------------------------------------------- 识别


def test_read_whisper_shape(tmp_path):
    f = tmp_path / "model.bin"
    f.write_bytes(fake_ct2(encoder_layers=32, decoder_layers=2, mels=128))
    shape = read_whisper_shape(f)
    assert (shape.encoder_layers, shape.decoder_layers, shape.heads, shape.mels, shape.multilingual) == (32, 2, 20, 128, True)


@pytest.mark.parametrize(
    ("data", "message"),
    [
        (b"", "已损坏"),
        (b"weights that are not a model", "不是 CTranslate2"),
        (fake_ct2(spec="TransformerSpec"), "不是 Whisper"),
        (fake_ct2(decoder_layers=0), "缺少 Whisper"),
        (fake_ct2()[:-6], "不完整"),
    ],
)
def test_bad_weights_are_rejected(tmp_path, data, message):
    (tmp_path / "model.bin").write_bytes(data)
    with pytest.raises(Ct2Error, match=message):
        read_whisper_shape(tmp_path / "model.bin")


def test_detect_local_whisper_uses_real_structure(tmp_path):
    full = detect_dir(ct2_folder(tmp_path / "full", encoder_layers=4, decoder_layers=4))
    assert (full.format, full.engine, full.languages, full.can_translate) == ("ct2", "faster-whisper", ("zh", "en", "ja"), True)
    # 蒸馏模型（解码器层数更少）没有翻译能力；英语专用模型只有英语
    assert not detect_dir(ct2_folder(tmp_path / "distil", encoder_layers=32, decoder_layers=2)).can_translate
    english = detect_dir(ct2_folder(tmp_path / "en", vocab=51864))
    assert english.languages == ("en",) and not english.can_translate


def test_detect_other_formats(tmp_path):
    found = detect_dir(write(tmp_path / "hf", HF_CONFIG, ["model.safetensors", "tokenizer.json"]))
    assert (found.format, found.can_translate) == ("whisper", True)
    turbo = detect(listing("config.json", "pytorch_model.bin", "vocab.json", "merges.txt"), {**HF_CONFIG, "decoder_layers": 4})
    assert (turbo.format, turbo.can_translate) == ("whisper", False)
    qwen = detect_dir(write(tmp_path / "qwen", QWEN_CONFIG, QWEN_FILES))
    assert (qwen.format, qwen.engine, qwen.can_translate) == ("qwen3-asr", "qwen3-asr", False)


@pytest.mark.parametrize(
    ("config", "names", "message"),
    [
        (None, ["adapter_config.json", "adapter_model.safetensors"], "LoRA"),
        (None, ["ggml-large-v3.bin"], "没有找到 config.json"),
        ({"model_type": "wav2vec2"}, ["model.safetensors"], "不支持的模型类型：wav2vec2"),
        ({"bos_token": "<s>"}, ["model.bin", "tokenizer.json", "vocabulary.json"], "不是 Whisper"),
        ({"model_type": "qwen3_asr", "thinker_config": {"model_type": "qwen3_forced_aligner"}}, QWEN_FILES, "对齐器"),
        (HF_CONFIG, ["tokenizer.json"], "缺少文件：model.safetensors"),
        (HF_CONFIG, ["model.safetensors"], "缺少文件：tokenizer.json"),
        (CT2_CONFIG, ["model.bin", "vocabulary.txt"], "缺少文件：tokenizer.json"),
        (QWEN_CONFIG, ["pytorch_model.bin"], "缺少文件：model.safetensors"),
        ([], ["model.bin"], "内容不正确"),
    ],
)
def test_unusable_models_are_explained(config, names, message):
    files = listing(*names, *(["config.json"] if config is not None else []))
    with pytest.raises(CustomModelError, match=message):
        detect(files, config)


def test_only_one_copy_of_the_weights_is_downloaded():
    """openai/whisper-large-v3 仓库里同时放着多种框架与精度的权重（共 20 多 GB），只下载其中一份。"""
    names = (
        "config.json", "generation_config.json", "tokenizer.json", "README.md", "flax_model.msgpack", "model.safetensors",
        "model.fp32-00001-of-00002.safetensors", "pytorch_model.bin", "pytorch_model.fp32-00001-of-00002.bin", "runs/config.json",
    )  # fmt: skip
    chosen = [n for n, _s in select_files("whisper", listing(*names))]
    assert chosen == ["config.json", "generation_config.json", "model.safetensors", "tokenizer.json"]
    shards = ("model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors", "model.safetensors.index.json")
    chosen = [n for n, _s in select_files("whisper", listing("config.json", "tokenizer.json", "pytorch_model.bin", *shards))]
    assert set(shards) <= set(chosen) and "pytorch_model.bin" not in chosen


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (" owner/my-model.v2 ", ("huggingface", "owner/my-model.v2")),
        ("https://huggingface.co/owner/name/tree/main", ("huggingface", "owner/name")),
        ("https://hf-mirror.com/owner/name?x=1", ("huggingface", "owner/name")),
        ("https://www.modelscope.cn/models/owner/name/files", ("modelscope", "owner/name")),
    ],
)
def test_parse_repo(text, expected):
    assert parse_repo(text) == expected


@pytest.mark.parametrize(
    "text",
    ["", "name", "a/b/c", "../x", "a/..", "owner/name?x=1", "https://example.com/owner/name", "https://huggingface.co/datasets/a/b", "中文/模型"],
)
def test_parse_repo_rejects_other_input(text):
    with pytest.raises(CustomModelError):
        parse_repo(text)


def test_default_name(tmp_path):
    snapshot = tmp_path / "models--owner--whisper-ja" / "snapshots" / "0123abcd"
    assert custom.default_name(snapshot, None) == "whisper-ja"
    assert custom.default_name(tmp_path / "My Model", None) == "My Model"
    assert custom.default_name(None, "owner/name") == "name"
    assert len(custom.default_name(tmp_path / ("长" * 150), None)) == 100  # 界面原样填入后仍能提交


# ---------------------------------------------------------------- 登记与使用


async def test_local_folder_is_used_in_place(store, tmp_path):  # noqa: F811
    s, events = store
    folder = ct2_folder(tmp_path / "my-whisper")
    seen = await s.inspect_custom(str(folder), None)
    assert (seen.name, seen.format, seen.needs_component) == ("my-whisper", "ct2", None)
    assert s.custom_ids() == []  # 识别不做任何改动

    info = await s.add_custom(str(folder), None, name="会议", languages=["ja"], can_translate=True)
    assert (info.status, info.name, info.languages, info.can_translate) == ("installed", "会议", ["ja"], True)
    assert (info.imported, info.file_path) == (True, str(folder))
    assert s.dir_for(info.id) == folder and [m.id for m in s.list()].count(info.id) == 1
    assert events[-1].id == info.id
    engines = EngineManager(s, "cpu")
    assert engines.resolve(info.id, "ja") == info.id and engines.can_translate(info.id)
    with pytest.raises(NoModelError, match="不参与自动选择"):
        engines.resolve("auto", "ja")

    # 重复添加同一文件夹：更新信息，不产生第二个
    again = await s.add_custom(str(folder), None, languages=["zh", "en"])
    assert (again.id, again.name, again.languages, again.can_translate) == (info.id, "my-whisper", ["zh", "en"], False)

    s.delete(info.id)
    assert s.custom_ids() == [] and not s.home_for(info.id).exists()
    assert (folder / "model.bin").is_file()  # 不动用户的文件
    with pytest.raises(KeyError):
        s.info(info.id)


async def test_folder_changed_to_another_format(store, tmp_path):  # noqa: F811
    s, _ = store
    folder = ct2_folder(tmp_path / "m")
    info = await s.add_custom(str(folder), None, languages=["en"])
    (folder / "model.bin").unlink()
    write(folder, HF_CONFIG, ["model.safetensors"])
    again = await s.add_custom(str(folder), None, languages=["en"])
    assert again.id == info.id and again.status == "available" and again.needs_conversion
    assert s.dir_for(info.id) == s.home_for(info.id)
    assert again.name == "m"


async def test_missing_folder_is_reported(store, tmp_path):  # noqa: F811
    s, _ = store
    folder = ct2_folder(tmp_path / "usb")
    info = await s.add_custom(str(folder), None, languages=["en"])
    folder.rename(tmp_path / "moved")
    assert "文件夹不存在" in s.info(info.id).unavailable_reason
    with pytest.raises(NoModelError, match="usb"):
        EngineManager(s, "cpu").resolve(info.id, "en")
    s.delete(info.id)  # 仍可移除


async def test_missing_linked_aligner_makes_custom_qwen_unavailable(store, tmp_path):  # noqa: F811
    s, _ = store
    folder = write(tmp_path / "qwen-ft", QWEN_CONFIG, QWEN_FILES)
    info = await s.add_custom(str(folder), None, languages=["zh"])
    aligner = write(tmp_path / "aligner", QWEN_CONFIG, QWEN_FILES)
    s.import_dir("qwen3-asr-1.7b", ALIGNER.id, str(aligner))
    assert s.is_installed(info.id)

    moved = tmp_path / "aligner-moved"
    aligner.rename(moved)
    assert not s.is_installed(info.id)
    assert "文件夹不存在" in s.info(info.id).unavailable_reason
    moved.rename(aligner)
    assert s.is_installed(info.id)


async def test_local_qwen_downloads_only_the_aligner(store, tmp_path, monkeypatch):  # noqa: F811
    s, _ = store
    monkeypatch.setattr(components, "_manager", components.ComponentManager(components=()))
    folder = write(tmp_path / "qwen-ft", QWEN_CONFIG, QWEN_FILES)
    assert (await s.inspect_custom(str(folder), None)).aligner_mb == ALIGNER.size_mb
    info = await s.add_custom(str(folder), None, languages=["zh"], can_translate=True)
    assert info.status == "available" and not info.can_translate  # Qwen 不支持直接译为英文
    requested = []

    async def fake_download(dl, entry, *_args):
        requested.append(entry.id)
        s.home_for(entry.id).mkdir(parents=True, exist_ok=True)
        (s.home_for(entry.id) / COMPLETE_MARKER).write_text("ok")

    monkeypatch.setattr(s, "_download_entry", fake_download)
    await s.download(info.id, source="test")
    await asyncio.wait_for(s._downloads[info.id].task, 30)
    assert requested == [ALIGNER.id] and s.info(info.id).status == "installed"
    # 精选的 Qwen 模型被删除时，对齐器仍由自己的模型使用
    s.delete("qwen3-asr-0.6b")
    assert s.is_installed(info.id)
    s.delete(info.id)
    assert not s._entry_installed(ALIGNER.id)


async def test_custom_model_stays_listed_when_aligner_cannot_be_removed(store, tmp_path, monkeypatch):  # noqa: F811
    """对齐器被占用而删不掉：模型仍在列表中，之后可以再次删除，不会只剩一个没人用的对齐器。"""
    s, _ = store
    folder = write(tmp_path / "qwen-ft", QWEN_CONFIG, QWEN_FILES)
    info = await s.add_custom(str(folder), None, languages=["zh"])
    aligner_home = s.home_for(ALIGNER.id)
    aligner_home.mkdir(parents=True, exist_ok=True)
    (aligner_home / COMPLETE_MARKER).write_text("ok")
    monkeypatch.setattr("audioer_backend.files.time.sleep", lambda _seconds: None)
    with open(aligner_home / COMPLETE_MARKER, "rb"):
        with pytest.raises(ModelDeleteError, match="稍后重试"):
            s.delete(info.id)
    assert s.is_installed(info.id)

    s.delete(info.id)
    assert s.entry(info.id) is None and not aligner_home.exists()


# ---------------------------------------------------------------- 从仓库下载、转换


async def finish(s, model_id: str):
    dl = s._downloads.get(model_id)
    if dl is not None:
        await asyncio.wait_for(dl.task, 60)
    return s.info(model_id)


async def test_repo_download(store, hub, monkeypatch):  # noqa: F811
    s, _ = store
    files = {"config.json": json.dumps(CT2_CONFIG).encode(), "model.bin": fake_ct2(), "tokenizer.json": b"{}", "vocabulary.json": b"[]",
             "README.md": b"x"}  # fmt: skip
    monkeypatch.setattr(test_models, "FILES", files)
    seen = await s.inspect_custom(None, "https://huggingface.co/owner/fw-ja", "test-ms")  # 选了魔搭时改用 HF 镜像
    assert (seen.name, seen.format) == ("fw-ja", "ct2")
    info = await s.add_custom(None, "owner/fw-ja", "test", languages=["ja"])
    assert (info.status, info.repo, info.file_path) == ("available", "owner/fw-ja", None)
    await s.download(info.id, source="test")
    info = await finish(s, info.id)
    assert info.status == "installed", info.download_error
    home = s.dir_for(info.id)
    assert (home / "model.bin").read_bytes() == files["model.bin"] and not (home / "README.md").exists()
    assert set(hub.api_calls) == {"/api/models/owner/fw-ja"}
    s.delete(info.id)
    assert not home.exists()


async def test_modelscope_url_always_uses_modelscope(store, hub, monkeypatch):  # noqa: F811
    s, _ = store
    monkeypatch.setitem(test_models.sources_mod.MODELSCOPE_ENDPOINTS, "modelscope", hub.url)
    monkeypatch.setattr(test_models, "FILES", {"config.json": json.dumps(HF_CONFIG).encode(), "model.safetensors": b"x", "tokenizer.json": b"{}"})
    seen = await s.inspect_custom(None, "https://modelscope.cn/models/owner/hf", "test")
    assert seen.format == "whisper" and hub.api_calls == ["/api/v1/models/owner/hf/repo/files"]


async def test_downloaded_weights_are_checked(store, monkeypatch):  # noqa: F811
    """config.json 看起来正确，下载后发现权重不是 Whisper：报告原因，不标记为已安装。"""
    s, _ = store
    files = {"config.json": json.dumps(CT2_CONFIG).encode(), "model.bin": fake_ct2(spec="TransformerSpec"), "tokenizer.json": b"{}",
             "vocabulary.json": b"[]"}  # fmt: skip
    monkeypatch.setattr(test_models, "FILES", files)
    info = await s.add_custom(None, "owner/bad", "test", languages=["ja"])
    await s.download(info.id, source="test")
    info = await finish(s, info.id)
    assert info.status == "available" and "不是 Whisper" in info.download_error


async def test_unknown_repo_and_source(store, monkeypatch):  # noqa: F811
    s, _ = store
    monkeypatch.setitem(test_models.sources_mod.HF_ENDPOINTS, "test", test_models.sources_mod.HF_ENDPOINTS["test"] + "/nope")
    with pytest.raises((CustomModelError, ValueError)):
        await s.inspect_custom(None, "owner/none", "unknown-source")
    for path, repo in ((None, None), ("D:/x", "a/b")):
        with pytest.raises(CustomModelError, match="请选择模型文件夹或填写仓库名"):
            await s.inspect_custom(path, repo, "test")


def fake_convert(source: str, output: str, error_file: str) -> None:
    """代替真实转换（子进程中运行）：文件夹里有 slow / fail 标记时模拟耗时与失败。"""
    src = Path(source)
    if (src / "slow").exists():
        time.sleep(60)
    if (src / "fail").exists():
        Path(error_file).write_text("ValueError: 权重形状不符", encoding="utf-8")
        raise SystemExit(1)
    ct2_folder(Path(output))


@pytest.fixture
def converter(monkeypatch):
    """用假转换代替真实转换。不检查运行组件：是否装了 Qwen3-ASR 依赖因环境而异（CI 上没有）。"""
    monkeypatch.setattr(custom, "convert_worker", fake_convert)
    monkeypatch.setattr(components, "_manager", components.ComponentManager(components=()))


async def test_original_whisper_is_converted(store, converter, tmp_path):  # noqa: F811
    s, events = store
    folder = write(tmp_path / "hf", HF_CONFIG, ["model.safetensors", "tokenizer.json", "fail"])
    info = await s.add_custom(str(folder), None, languages=["zh"])
    assert info.status == "available" and info.needs_conversion
    await s.download(info.id, source="test")
    info = await finish(s, info.id)
    assert info.status == "available" and "权重形状不符" in info.download_error  # 失败：显示原因，可重试

    (folder / "fail").unlink()
    await s.download(info.id, source="test")
    info = await finish(s, info.id)
    assert info.status == "installed" and not info.needs_conversion and info.download_error is None
    assert "convert" in [e.download_phase for e in events]
    home = s.dir_for(info.id)
    assert home == s.home_for(info.id) and (home / "model.bin").is_file() and not (home / ".converting").exists()
    # 转换后不再依赖原文件夹；重新添加（改名）不需要再转换
    renamed = await s.add_custom(str(folder), None, name="新名称", languages=["zh"])
    assert (renamed.status, renamed.name) == ("installed", "新名称")
    folder.rename(tmp_path / "gone")
    assert s.is_installed(info.id) and s.info(info.id).unavailable_reason is None


async def test_updated_weights_are_converted_again(store, converter, tmp_path):  # noqa: F811
    """训练后更新了同一文件夹里的权重：重新添加时重新转换，已加载的旧模型也要换掉。"""
    s, _ = store
    unloaded = []
    s._before_delete = unloaded.append
    folder = write(tmp_path / "hf", HF_CONFIG, ["model.safetensors", "tokenizer.json"])
    info = await s.add_custom(str(folder), None, languages=["zh"])
    await s.download(info.id, source="test")
    assert (await finish(s, info.id)).status == "installed" and unloaded == [info.id]
    (folder / "model.safetensors").write_bytes(b"new weights")
    again = await s.add_custom(str(folder), None, languages=["zh"])
    assert again.id == info.id and again.needs_conversion and unloaded == [info.id] * 2
    await s.download(info.id, source="test")
    assert (await finish(s, info.id)).status == "installed" and len(unloaded) == 3


async def test_process_is_stopped_when_progress_update_fails(store, converter, tmp_path, monkeypatch):  # noqa: F811
    """推送进度时出错：子进程不能留在后台继续写入，否则会与下一次下载冲突。"""
    s, _ = store
    folder = write(tmp_path / "hf", HF_CONFIG, ["model.safetensors", "tokenizer.json", "slow"])
    info = await s.add_custom(str(folder), None, languages=["zh"])
    procs = []
    real = s._wait_process

    async def failing(dl, proc, interval, on_tick=None):
        procs.append(proc)

        def broken():
            raise OSError("磁盘出错")

        await real(dl, proc, interval, broken)

    monkeypatch.setattr(s, "_wait_process", failing)
    await s.download(info.id, source="test")
    info = await finish(s, info.id)
    assert "磁盘出错" in info.download_error and not procs[0].is_alive()


async def test_cancel_before_conversion_starts(store, converter, tmp_path, monkeypatch):  # noqa: F811
    s, _ = store
    folder = write(tmp_path / "hf", HF_CONFIG, ["model.safetensors", "tokenizer.json", "slow"])
    info = await s.add_custom(str(folder), None, languages=["zh"])
    real = shutil.rmtree

    def rmtree(path, *a, **k):  # 转换前清理上次的残留时点了取消
        if s._downloads.get(info.id):
            s._downloads[info.id].cancelled = True
        return real(path, *a, **k)

    monkeypatch.setattr("audioer_backend.models.store.shutil.rmtree", rmtree)
    started = time.perf_counter()
    await s.download(info.id, source="test")
    info = await finish(s, info.id)
    assert time.perf_counter() - started < 5 and info.status == "available" and info.download_error is None


@pytest.mark.parametrize("bad", [{"addedAt": "昨天"}, {"path": 5, "repo": None}, {"languages": "zh"}, {"sizeBytes": {}}])
async def test_broken_registration_does_not_hide_other_models(store, tmp_path, bad):  # noqa: F811
    s, _ = store
    good = await s.add_custom(str(ct2_folder(tmp_path / "good")), None, languages=["en"])
    broken = await s.add_custom(str(ct2_folder(tmp_path / "broken")), None, languages=["en"])
    file = s.home_for(broken.id) / custom.META_FILE
    file.write_text(json.dumps({**json.loads(file.read_text(encoding="utf-8")), **bad}), encoding="utf-8")
    assert [m.id for m in s.list() if m.id.startswith("custom-")] == [good.id]


async def test_repo_source_files_are_removed_after_conversion(store, converter, monkeypatch):  # noqa: F811
    s, _ = store
    monkeypatch.setattr(test_models, "FILES", {"config.json": json.dumps(HF_CONFIG).encode(), "model.safetensors": b"w", "tokenizer.json": b"{}"})
    info = await s.add_custom(None, "owner/hf", "test", languages=["zh"])
    await s.download(info.id, source="test")
    info = await finish(s, info.id)
    assert info.status == "installed", info.download_error
    assert not (s.home_for(info.id) / custom.SOURCE_DIR).exists()


async def test_conversion_can_be_cancelled(store, converter, tmp_path):  # noqa: F811
    s, _ = store
    folder = write(tmp_path / "hf", HF_CONFIG, ["model.safetensors", "tokenizer.json", "slow"])
    info = await s.add_custom(str(folder), None, languages=["zh"])
    await s.download(info.id, source="test")
    while s.info(info.id).download_phase != "convert":
        await asyncio.sleep(0.05)
    await asyncio.sleep(0.5)
    await asyncio.wait_for(s.cancel(info.id), 10)
    info = s.info(info.id)
    assert info.status == "available" and info.download_error is None
    assert not (s.home_for(info.id) / ".converting").exists() and (folder / "model.safetensors").is_file()


async def test_conversion_requires_component(store, tmp_path, monkeypatch):  # noqa: F811
    """开发环境没有 transformers：说明原因，不开始转换。"""
    s, _ = store
    comp = components.Component(id="qwen", name="Qwen3-ASR", module="no_such_module", engines=("whisper-convert",), download_mb=1)
    monkeypatch.setattr(components, "_manager", components.ComponentManager(components=(comp,)))
    folder = write(tmp_path / "hf", HF_CONFIG, ["model.safetensors", "tokenizer.json"])
    assert (await s.inspect_custom(str(folder), None)).needs_component.id == "qwen"
    info = await s.add_custom(str(folder), None, languages=["zh"])
    assert "uv sync --extra qwen" in info.unavailable_reason
    with pytest.raises(RuntimeError):
        await s.download(info.id, source="test")
