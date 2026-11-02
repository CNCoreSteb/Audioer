"""模型目录（后端为准，前端只负责展示）。

大小取自 Hugging Face 仓库实际文件；显存为 fp16/bf16 推理的经验估计。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path


@dataclass(frozen=True)
class CatalogEntry:
    id: str
    name: str
    engine: str  # faster-whisper / qwen3-asr / hf-transformers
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


ALIGNER = CatalogEntry(
    id="qwen3-forced-aligner-0.6b",
    name="Qwen3-ForcedAligner 0.6B",
    engine="qwen3-asr",
    repo="Qwen/Qwen3-ForcedAligner-0.6B",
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

ALL_ENTRIES: dict[str, CatalogEntry] = {e.id: e for e in (*CATALOG, ALIGNER)}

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


def validate_model_dir(entry: CatalogEntry, path: Path) -> list[str]:
    """检查目录是否包含该模型的必要文件，返回缺失项（空列表表示完整）。"""
    if not path.is_dir():
        return [str(path)]
    missing: list[str] = []
    for pattern in REQUIRED_FILES.get(entry.engine, ()):
        if "*" in pattern:
            if not any(p.is_file() for p in path.glob(pattern)):
                missing.append(pattern)
        elif not (path / pattern).is_file():
            missing.append(pattern)
    # 分片权重：索引里列出的每个分片都必须存在
    index = path / "model.safetensors.index.json"
    if index.is_file():
        try:
            shards = set(json.loads(index.read_text(encoding="utf-8"))["weight_map"].values())
        except (ValueError, KeyError):
            shards = set()
        missing += sorted(s for s in shards if not (path / s).is_file())
    return missing

# 'auto' 时各语言的首选顺序（只会选中已安装且引擎可用的模型）
PREFERENCE: dict[str, tuple[str, ...]] = {
    "zh": ("qwen3-asr-1.7b", "qwen3-asr-0.6b", "whisper-large-v3-turbo", "whisper-large-v3"),
    "ja": ("kotoba-whisper-v2.0", "qwen3-asr-1.7b", "qwen3-asr-0.6b", "whisper-large-v3-turbo", "whisper-large-v3"),
    "en": ("whisper-large-v3-turbo", "qwen3-asr-1.7b", "whisper-large-v3", "qwen3-asr-0.6b"),
    # 语言未知时用多语种能力最强、自带语种识别的模型
    "auto": ("qwen3-asr-1.7b", "qwen3-asr-0.6b", "whisper-large-v3-turbo", "whisper-large-v3"),
}
