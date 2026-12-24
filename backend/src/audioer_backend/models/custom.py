"""用户自己的语音识别模型（不在精选目录中）：本地文件夹，或 Hugging Face / 魔搭上的仓库。

支持三种格式：
    ct2         faster-whisper（CTranslate2）格式的 Whisper，直接使用
    whisper     原版（transformers）格式的 Whisper，先转换成 ct2 再使用
    qwen3-asr   Qwen3-ASR 及其微调模型，直接使用（与精选的 Qwen3-ASR 共用对齐器）

本模块只负责识别格式与登记信息的读写；下载、转换的调度与状态在 store.py。
外部语音识别服务（openai-api，见 remote.py）也登记在这里，只有地址与模型名，没有文件。
登记信息存于 ``<models_dir>/custom-<哈希>/.audioer-custom.json``：本地文件夹原地引用，不复制也不会被删除。
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from ..files import read_text_with_retry, replace_with_retry
from ..schemas import MODEL_NAME_MAX
from .catalog import ALIGNER, REQUIRED_FILES, CatalogEntry
from .ct2 import MULTILINGUAL_VOCAB, Ct2Error, read_whisper_shape

CUSTOM_PREFIX = "custom-"
META_FILE = ".audioer-custom.json"
# 原版 Whisper 从仓库下载的原始文件放在这个子目录，转换成功后删除
SOURCE_DIR = "source"
# 转换原版 Whisper 需要 transformers，它随 Qwen3-ASR 运行组件安装（components.py 中该组件也登记了这个名字）
CONVERT_ENGINE = "whisper-convert"
LANGUAGES = ("zh", "en", "ja")

_ENGINES = {"ct2": "faster-whisper", "whisper": "faster-whisper", "qwen3-asr": "qwen3-asr", "openai-api": "openai-api"}
_SUPPORTED = "支持 Whisper（faster-whisper 格式或原版格式）与 Qwen3-ASR"
# 各格式除权重外需要的文件（有则下载，缺少必需文件时报错）
_CT2_FILES = ("config.json", "model.bin", "tokenizer.json", "preprocessor_config.json", "vocabulary.json", "vocabulary.txt")
_WHISPER_FILES = (
    "config.json", "generation_config.json", "preprocessor_config.json", "tokenizer.json", "tokenizer_config.json",
    "vocab.json", "merges.txt", "normalizer.json", "added_tokens.json", "special_tokens_map.json",
)  # fmt: skip
_SHARD = re.compile(r"^(model|pytorch_model)-\d{5}-of-\d{5}\.(safetensors|bin)$")
_REPO = re.compile(r"^[A-Za-z0-9][\w.-]*/[A-Za-z0-9][\w.-]*$", re.ASCII)
_HF_HOSTS = ("huggingface.co", "hf.co", "hf-mirror.com")
_MODELSCOPE_HOSTS = ("modelscope.cn",)


class CustomModelError(ValueError):
    """无法使用的模型（中文原因，直接显示给用户）。"""


@dataclass(frozen=True)
class Detected:
    format: str  # ct2 / whisper / qwen3-asr
    size_bytes: int  # 需要的文件总大小
    languages: tuple[str, ...]  # 建议的语言，用户可修改
    can_translate: bool  # 建议值：能否直接译为英文

    @property
    def engine(self) -> str:
        return _ENGINES[self.format]


# ---------------------------------------------------------------- 识别格式


def detect_dir(path: Path) -> Detected:
    """识别本地文件夹中的模型。"""
    if not path.is_dir():
        raise CustomModelError(f"文件夹不存在：{path}")
    files = [(p.name, p.stat().st_size) for p in path.iterdir() if p.is_file()]
    config: dict | None = None
    if any(name == "config.json" for name, _size in files):
        try:
            config = json.loads((path / "config.json").read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise CustomModelError("config.json 无法读取") from exc
    detected = detect(files, config)
    if detected.format != "ct2":
        return detected
    try:
        shape = read_whisper_shape(path / "model.bin")
    except Ct2Error as exc:
        raise CustomModelError(str(exc)) from exc
    # 本地文件能读到真实结构，比只看 config.json 准确
    return Detected("ct2", detected.size_bytes, *_whisper_defaults(shape.multilingual, shape.encoder_layers, shape.decoder_layers))


def detect(files: list[tuple[str, int]], config: object) -> Detected:
    """按文件列表（根目录下的文件名与大小，未知大小为 -1）与 config.json 识别格式，并确认必需的文件齐全。"""
    names = {name for name, _size in files}
    if config is None:
        if "adapter_config.json" in names:
            raise CustomModelError("这是 LoRA 适配器，不是完整的模型：请先与原模型合并，再添加合并后的模型")
        raise CustomModelError(f"没有找到 config.json，请选择直接包含模型文件的文件夹或仓库。{_SUPPORTED}")
    if not isinstance(config, dict):
        raise CustomModelError("config.json 内容不正确")
    model_type = config.get("model_type")
    if "model.bin" in names and (model_type is None or not _weights(names, "whisper")):
        # CTranslate2 的 config.json 没有 model_type；Whisper 的转换结果含以下字段（它也能转换翻译模型等）
        if model_type is None and not {"alignment_heads", "lang_ids", "suppress_ids"} & config.keys():
            raise CustomModelError(f"这是 CTranslate2 格式，但不是 Whisper 模型。{_SUPPORTED}")
        fmt, languages, can_translate = "ct2", LANGUAGES, False
    elif model_type == "whisper":
        multilingual = int(config.get("vocab_size") or 0) >= MULTILINGUAL_VOCAB
        fmt = "whisper"
        languages, can_translate = _whisper_defaults(multilingual, config.get("encoder_layers"), config.get("decoder_layers"))
    elif model_type == "qwen3_asr":
        if (config.get("thinker_config") or {}).get("model_type") == "qwen3_forced_aligner":
            raise CustomModelError("这是 Qwen3 的对齐器（只用于生成时间戳），不能单独识别语音")
        fmt, languages, can_translate = "qwen3-asr", LANGUAGES, False
    else:
        raise CustomModelError(f"不支持的模型类型：{model_type or '未知'}。{_SUPPORTED}")
    chosen = select_files(fmt, files)
    return Detected(fmt, sum(max(0, size) for _name, size in chosen), languages, can_translate)


def _whisper_defaults(multilingual: bool, encoder_layers: object, decoder_layers: object) -> tuple[tuple[str, ...], bool]:
    """（语言, 能否直接译为英文）的建议值。解码器比编码器层数少的是蒸馏模型（turbo、kotoba、distil），没有翻译能力。"""
    return (LANGUAGES if multilingual else ("en",)), multilingual and encoder_layers == decoder_layers


def _weights(names: set[str], fmt: str) -> list[str]:
    """权重文件：优先 safetensors，单文件优先于分片（仓库里常同时放着多份不同格式 / 精度的权重）。"""
    for single, prefix in (("model.safetensors", "model"), ("pytorch_model.bin", "pytorch_model")):
        if prefix == "pytorch_model" and fmt != "whisper":
            break
        if single in names:
            return [single]
        shards = sorted(n for n in names if (m := _SHARD.match(n)) and m[1] == prefix)
        index = f"{single}.index.json"
        if shards and index in names:
            return [*shards, index]
    return []


def select_files(fmt: str, files: list[tuple[str, int]]) -> list[tuple[str, int]]:
    """选出需要的文件（只看根目录）；缺少必需文件时抛出 CustomModelError。"""
    root = {name: size for name, size in files if "/" not in name}
    names = set(root)
    missing: list[str] = []
    if fmt == "ct2":
        chosen = [n for n in _CT2_FILES if n in names]
        missing += [n for n in ("config.json", "model.bin", "tokenizer.json") if n not in names]
        if not names & {"vocabulary.json", "vocabulary.txt"}:
            missing.append("vocabulary.json")
    else:
        weights = _weights(names, fmt)
        if not weights:
            missing.append("model.safetensors")
        if fmt == "whisper":
            chosen = [n for n in _WHISPER_FILES if n in names]
            if "tokenizer.json" not in names and not {"vocab.json", "merges.txt"} <= names:
                missing.append("tokenizer.json")
        else:
            chosen = [n for n in names if n.endswith((".json", ".txt", ".jinja")) and not n.endswith(".index.json")]
            missing += [n for n in REQUIRED_FILES[fmt] if "*" not in n and n not in names]
        chosen += weights
    if missing:
        raise CustomModelError(f"缺少文件：{', '.join(missing)}")
    return [(n, root[n]) for n in sorted(chosen)]


# ---------------------------------------------------------------- 来源


def parse_repo(text: str) -> tuple[str, str]:
    """把“作者/名称”或模型页面网址解析为（站点, 仓库名），站点为 huggingface / modelscope。"""
    value = text.strip()
    host = "huggingface"
    if "://" in value:
        url = urlsplit(value)
        name = (url.hostname or "").removeprefix("www.")
        parts = [p for p in url.path.split("/") if p]
        if name in _MODELSCOPE_HOSTS:
            host = "modelscope"
            parts = parts[1:] if parts[:1] == ["models"] else []
        elif name not in _HF_HOSTS or parts[:1] in (["datasets"], ["spaces"]):
            parts = []
        value = "/".join(parts[:2])
    if not _REPO.match(value) or ".." in value:
        raise CustomModelError("请填写“作者/模型名”，或粘贴 Hugging Face、hf-mirror、魔搭的模型页面网址")
    return host, value


def default_name(path: Path | None, repo: str | None) -> str:
    """建议的名称，不超过允许的长度（文件夹名可以更长，界面会原样填入再提交）。"""
    if path is None:
        name = (repo or "").split("/")[-1]
    else:
        # Hugging Face 缓存目录：models--作者--名称/snapshots/<提交哈希>
        cached = path.parent.parent.name if path.parent.name == "snapshots" else ""
        name = cached.split("--")[-1] if cached.startswith("models--") else (path.name or str(path))
    return name[:MODEL_NAME_MAX]


def model_id(path: Path | None, host: str | None, repo: str | None) -> str:
    """同一文件夹 / 仓库总是得到同一个 id：重复添加即更新名称、语言等信息。"""
    key = f"path:{path}" if path is not None else f"{host}:{repo}"
    return CUSTOM_PREFIX + hashlib.sha1(key.lower().encode("utf-8")).hexdigest()[:12]


# ---------------------------------------------------------------- 登记信息


def read_meta(home: Path) -> dict | None:
    """读取登记信息；没有登记或内容不完整时返回 None（只忽略这一个模型，不能让整个模型列表打不开）。"""
    try:
        meta = json.loads(read_text_with_retry(home / META_FILE, attempts=4, delay=0.02))
    except (OSError, ValueError):
        return None
    return meta if _valid_meta(meta) else None


def _valid_meta(meta: object) -> bool:
    if not isinstance(meta, dict) or meta.get("format") not in _ENGINES:
        return False
    source = ("baseUrl",) if meta["format"] == "openai-api" else ("path", "repo")
    return (
        any(isinstance(meta.get(k), str) and meta[k] for k in source)
        and all(isinstance(meta.get(k, 0), (int, float)) for k in ("addedAt", "sizeBytes"))
        and isinstance(meta.get("languages", []), list)
    )


def write_meta(home: Path, meta: dict) -> None:
    home.mkdir(parents=True, exist_ok=True)
    tmp = home / f"{META_FILE}.tmp"
    tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    replace_with_retry(tmp, home / META_FILE)  # 下载进度推送会频繁读取它，可能恰好正被读取


def weights_stamp(folder: Path) -> str:
    """本地文件夹中权重与配置文件的大小和修改时间：重新添加时据此判断内容是否更新过，要不要重新转换。"""
    files = sorted(f for f in folder.iterdir() if f.is_file() and f.suffix in (".safetensors", ".bin", ".json"))
    return hashlib.sha1("|".join(f"{f.name}:{(s := f.stat()).st_size}:{s.st_mtime_ns}" for f in files).encode()).hexdigest()[:16]


def catalog_entry(custom_id: str, meta: dict) -> CatalogEntry:
    """按登记信息构造目录条目，之后的流程（下载、加载、选择）与精选模型相同。"""
    qwen = meta["format"] == "qwen3-asr"
    remote = meta["format"] == "openai-api"
    size_mb = round(float(meta.get("sizeBytes") or 0) / 2**20)
    return CatalogEntry(
        id=custom_id,
        name=str(meta.get("name") or custom_id),
        engine=_ENGINES[meta["format"]],
        repo=meta.get("repo") or "",
        languages=tuple(x for x in LANGUAGES if x in (meta.get("languages") or ())),
        recommended_for=(),  # 不参与“自动选择”，只在用户指定时使用
        size_mb=size_mb + (ALIGNER.size_mb if qwen else 0),
        # 经验估计，按精选模型的实测值拟合；外部服务不占本机显存
        vram_mb=0 if remote else round(size_mb * 1.2 + 300 + ALIGNER.vram_mb) if qwen else round(size_mb * 1.3 + 200),
        speed=0,
        accuracy=0,
        aux=(ALIGNER.id,) if qwen else (),
        can_translate=bool(meta.get("canTranslate")) and not qwen,
    )


# ---------------------------------------------------------------- 转换（子进程）


def convert_worker(source: str, output: str, error_file: str) -> None:
    """子进程入口：把原版 Whisper 转换为 faster-whisper 格式（半精度，体积约为单精度的一半）。

    放在子进程中：加载权重要占用数 GB 内存，且可以随时取消。必须是模块级函数（Windows spawn 需要可 pickle）。
    """
    from .store import _exit_with_parent

    threading.Thread(target=_exit_with_parent, daemon=True).start()
    try:
        from ctranslate2.converters import TransformersConverter

        src, out = Path(source), Path(output)
        copy = [n for n in ("tokenizer.json", "preprocessor_config.json") if (src / n).is_file()]
        converter = TransformersConverter(str(src), copy_files=copy, load_as_float16=True, low_cpu_mem_usage=True)
        converter.convert(str(out), quantization="float16", force=True)
        if "tokenizer.json" not in copy:
            # 早期的仓库只有 vocab.json + merges.txt；faster-whisper 找不到 tokenizer.json 时会联网下载
            from transformers import WhisperTokenizerFast

            WhisperTokenizerFast.from_pretrained(str(src)).backend_tokenizer.save(str(out / "tokenizer.json"))
    except BaseException as exc:
        # 子进程的异常无法直接传回，写入文件供父进程读取并展示给用户
        Path(error_file).write_text(f"{type(exc).__name__}: {exc}"[:500], encoding="utf-8")
        raise
