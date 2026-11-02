"""模型目录（后端为准，前端只负责展示）。

大小取自 Hugging Face 仓库实际文件；显存为 fp16/bf16 推理的经验估计。
"""

from __future__ import annotations

from dataclasses import dataclass, field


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

# 'auto' 时各语言的首选顺序（只会选中已安装且引擎可用的模型）
PREFERENCE: dict[str, tuple[str, ...]] = {
    "zh": ("qwen3-asr-1.7b", "qwen3-asr-0.6b", "whisper-large-v3-turbo", "whisper-large-v3"),
    "ja": ("kotoba-whisper-v2.0", "qwen3-asr-1.7b", "qwen3-asr-0.6b", "whisper-large-v3-turbo", "whisper-large-v3"),
    "en": ("whisper-large-v3-turbo", "qwen3-asr-1.7b", "whisper-large-v3", "qwen3-asr-0.6b"),
    # 语言未知时用多语种能力最强、自带语种识别的模型
    "auto": ("qwen3-asr-1.7b", "qwen3-asr-0.6b", "whisper-large-v3-turbo", "whisper-large-v3"),
}
