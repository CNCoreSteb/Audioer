"""模型目录（后端为准，前端只负责展示）。

两类模型：
- 语音识别（kind="asr"）：CATALOG，大小取自 Hugging Face 仓库实际文件；显存为 fp16/bf16 推理的经验估计。
- 翻译大模型（kind="llm"）：LLM_CATALOG，精选的 GGUF 量化模型，由内置 llama-server 运行（见 llm/）。
  只下载 files 中列出的文件（GGUF 仓库里有十几种量化版本），并绑定一个翻译档案（translate/profiles.py），
  选用该模型时自动套用档案中的提示词格式、采样参数与服务启动参数。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path


@dataclass(frozen=True)
class CatalogEntry:
    id: str
    name: str
    engine: str  # faster-whisper / qwen3-asr / hf-transformers / llama.cpp / openai-api（外部服务）
    repo: str
    languages: tuple[str, ...]
    recommended_for: tuple[str, ...]
    size_mb: float
    vram_mb: float
    speed: int
    accuracy: int
    # 需要一并下载的辅助模型（如 Qwen3-ASR 的强制对齐器，用于字级时间戳）
    aux: tuple[str, ...] = field(default=())
    # 支持 Whisper 的 translate 任务（译为英文）
    can_translate: bool = False
    # asr：语音识别模型；llm：翻译大模型（内置 llama-server 运行）
    kind: str = "asr"
    # 非空时只下载这些文件（GGUF 仓库只取一种量化），同时作为手动下载 / 导入时的必需文件
    files: tuple[str, ...] = field(default=())
    # 翻译档案 id（kind="llm"），见 translate/profiles.py
    profile: str | None = None
    # 量化方式（展示用），如 Q4_K_M
    quant: str | None = None
    # 魔搭 ModelScope 上的同名仓库（已核对文件与 HuggingFace 一致）；None 表示魔搭没有，选魔搭时改用 hf-mirror
    modelscope_repo: str | None = None


ALIGNER = CatalogEntry(
    id="qwen3-forced-aligner-0.6b",
    name="Qwen3-ForcedAligner 0.6B",
    engine="qwen3-asr",
    repo="Qwen/Qwen3-ForcedAligner-0.6B",
    modelscope_repo="Qwen/Qwen3-ForcedAligner-0.6B",
    languages=("zh", "en", "ja"),
    recommended_for=(),
    size_mb=1755,
    vram_mb=1500,
    speed=5,
    accuracy=5,
)

CATALOG: tuple[CatalogEntry, ...] = (
    CatalogEntry(
        id="qwen3-asr-1.7b",
        name="Qwen3-ASR 1.7B",
        engine="qwen3-asr",
        repo="Qwen/Qwen3-ASR-1.7B",
        modelscope_repo="Qwen/Qwen3-ASR-1.7B",
        languages=("zh", "en", "ja"),
        recommended_for=("zh",),
        size_mb=4485 + ALIGNER.size_mb,
        vram_mb=5500 + ALIGNER.vram_mb,
        speed=3,
        accuracy=5,
        aux=(ALIGNER.id,),
    ),
    CatalogEntry(
        id="qwen3-asr-0.6b",
        name="Qwen3-ASR 0.6B",
        engine="qwen3-asr",
        repo="Qwen/Qwen3-ASR-0.6B",
        modelscope_repo="Qwen/Qwen3-ASR-0.6B",
        languages=("zh", "en", "ja"),
        recommended_for=(),
        size_mb=1793 + ALIGNER.size_mb,
        vram_mb=2500 + ALIGNER.vram_mb,
        speed=4,
        accuracy=4,
        aux=(ALIGNER.id,),
    ),
    CatalogEntry(
        id="whisper-large-v3-turbo",
        name="Whisper large-v3 turbo",
        engine="faster-whisper",
        # 原 mobiuslabsgmbh 仓库已迁移到此处
        repo="dropbox-dash/faster-whisper-large-v3-turbo",
        languages=("zh", "en", "ja"),
        recommended_for=("en",),
        size_mb=1547,
        vram_mb=2200,
        speed=5,
        accuracy=4,
        # turbo 版去掉了翻译能力的训练，不提供 translate
    ),
    CatalogEntry(
        id="whisper-large-v3",
        name="Whisper large-v3",
        engine="faster-whisper",
        repo="Systran/faster-whisper-large-v3",
        modelscope_repo="Systran/faster-whisper-large-v3",
        languages=("zh", "en", "ja"),
        recommended_for=(),
        size_mb=2948,
        vram_mb=4000,
        speed=3,
        accuracy=4,
        can_translate=True,
    ),
    CatalogEntry(
        id="kotoba-whisper-v2.0",
        name="kotoba-whisper v2.0",
        engine="faster-whisper",
        repo="kotoba-tech/kotoba-whisper-v2.0-faster",
        languages=("ja",),
        recommended_for=("ja",),
        size_mb=1446,
        vram_mb=2200,
        speed=5,
        accuracy=5,
    ),
    CatalogEntry(
        id="kotoba-whisper-v2.2",
        name="kotoba-whisper v2.2",
        engine="hf-transformers",
        repo="kotoba-tech/kotoba-whisper-v2.2",
        languages=("ja",),
        recommended_for=(),
        size_mb=2892,
        vram_mb=4000,
        speed=3,
        accuracy=5,
    ),
)

# 精选翻译大模型。大小为 GGUF 文件实际大小；显存为 RTX 4090 上实测（4096 上下文、4 个并发槽位）
LLM_CATALOG: tuple[CatalogEntry, ...] = (
    CatalogEntry(
        id="index-translate-9b",
        name="Index-Translate 9B",
        engine="llama.cpp",
        repo="IndexTeam/Index-Translate-9B-GGUF",
        modelscope_repo="IndexTeam/Index-Translate-9B-GGUF",
        languages=("zh", "en", "ja"),
        recommended_for=(),
        size_mb=5512,
        vram_mb=5600,
        speed=4,
        accuracy=5,
        kind="llm",
        files=("Index-Translate-9B.Q4_K_M.gguf",),
        profile="index-translate",
        quant="Q4_K_M",
    ),
    CatalogEntry(
        id="index-translate-2b",
        name="Index-Translate 2B",
        engine="llama.cpp",
        repo="IndexTeam/Index-Translate-2B-GGUF",
        modelscope_repo="IndexTeam/Index-Translate-2B-GGUF",
        languages=("zh", "en", "ja"),
        recommended_for=(),
        size_mb=1251,
        vram_mb=1700,
        speed=5,
        accuracy=3,
        kind="llm",
        files=("Index-Translate-2B.Q4_K_M.gguf",),
        profile="index-translate",
        quant="Q4_K_M",
    ),
)

ALL_ENTRIES: dict[str, CatalogEntry] = {e.id: e for e in (*CATALOG, *LLM_CATALOG, ALIGNER)}

# 手动下载时必须存在的关键文件（其余小文件建议一并下载）
REQUIRED_FILES: dict[str, tuple[str, ...]] = {
    "faster-whisper": ("config.json", "model.bin", "tokenizer.json", "preprocessor_config.json"),
    "qwen3-asr": (
        "config.json",
        "preprocessor_config.json",
        "tokenizer_config.json",
        "vocab.json",
        "merges.txt",
        "*.safetensors",
    ),
    "hf-transformers": ("config.json", "*.safetensors"),
}


def required_files(entry: CatalogEntry) -> tuple[str, ...]:
    """该条目必须存在的文件：指定了 files 的（GGUF）以 files 为准，否则按引擎。"""
    return entry.files or REQUIRED_FILES.get(entry.engine, ())


def validate_model_dir(entry: CatalogEntry, path: Path) -> list[str]:
    """检查目录是否包含该模型的必要文件，返回缺失项（空列表表示完整）。"""
    if not path.is_dir():
        return [str(path)]
    missing: list[str] = []
    for pattern in required_files(entry):
        if "*" in pattern:
            if not any(p.is_file() for p in path.glob(pattern)):
                missing.append(pattern)
        elif not (path / pattern).is_file():
            missing.append(pattern)

    # 分片权重要靠索引加载，索引与其中列出的每个分片都必须存在。有 model.safetensors 时优先用它，不看分片
    # （有的仓库另附一套 fp32 分片）
    if not (path / "model.safetensors").is_file() and any(path.glob("*-of-*.safetensors")):
        index = path / "model.safetensors.index.json"
        try:
            shards = set(json.loads(index.read_text(encoding="utf-8"))["weight_map"].values())
            missing += sorted(s for s in shards if not (path / s).is_file())
        except FileNotFoundError:
            missing.append(index.name)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            missing.append(f"{index.name}（已损坏，请重新下载）")
    return missing

# 'auto' 时各语言的首选顺序（只会选中已安装且引擎可用的模型）
PREFERENCE: dict[str, tuple[str, ...]] = {
    "zh": ("qwen3-asr-1.7b", "qwen3-asr-0.6b", "whisper-large-v3-turbo", "whisper-large-v3"),
    "ja": ("kotoba-whisper-v2.0", "qwen3-asr-1.7b", "qwen3-asr-0.6b", "whisper-large-v3-turbo", "whisper-large-v3"),
    "en": ("whisper-large-v3-turbo", "qwen3-asr-1.7b", "whisper-large-v3", "qwen3-asr-0.6b"),
    # 语言未知时用多语种能力最强、自带语种识别的模型
    "auto": ("qwen3-asr-1.7b", "qwen3-asr-0.6b", "whisper-large-v3-turbo", "whisper-large-v3"),
}
