"""faster-whisper（CTranslate2）引擎：Whisper large-v3 / turbo、kotoba-whisper。"""

from __future__ import annotations

import gc
import json
import logging
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np

from ..chunking import TimedSentence, TimedToken, align_sentences, split_sentences
from .base import AsrEngine, EngineResult

if TYPE_CHECKING:
    from faster_whisper import WhisperModel

log = logging.getLogger(__name__)

# Whisper 没有上文提示时常输出不带标点的小写英文、繁体中文。
# 用一句符合目标风格（带标点、简体、正常大小写）的提示引导输出风格，用户的热词接在后面。
_STYLE_PROMPTS = {
    "zh": "以下是普通话的句子，使用简体中文和标点符号。",
    "en": "Hello, and welcome. Let's get started with today's topic.",
    "ja": "こんにちは。今日は、よろしくお願いします。",
}

# 词级时间戳用到的对齐头 [解码器层, 注意力头]，覆盖模型 config.json 中的错误配置。
# kotoba-whisper v2.0 是蒸馏模型，解码器只有 2 层（每层 20 个头），官方转换版的 config.json 却照搬了 large-v3
# （32 层）的对齐头，层号为 7~25。CTranslate2 不检查层号，计算词级时间戳时越界访问内存，整个后端进程直接崩溃
# （0xC0000005，Python 捕获不到）。改用最后一层的全部头：同为 2 层解码器的 distil-large-v3 官方配置即如此。
_ALIGNMENT_HEADS: dict[str, list[list[int]]] = {
    "kotoba-whisper-v2.0": [[1, head] for head in range(20)],
}


def _load_model(model_id: str, model_dir: Path, device: str, compute_type: str) -> WhisperModel:
    """加载模型；需要修正对齐头的模型只在内存中替换 config.json，不改磁盘文件（手动导入的目录属于用户）。"""
    from faster_whisper import WhisperModel

    heads = _ALIGNMENT_HEADS.get(model_id)
    if heads is None:
        return WhisperModel(str(model_dir), device=device, compute_type=compute_type)
    config = json.loads((model_dir / "config.json").read_text(encoding="utf-8"))
    config["alignment_heads"] = heads
    # 传入 files 后 CTranslate2 不再读取目录，它需要的文件都要给出；
    # tokenizer.json 与 preprocessor_config.json 由 faster-whisper 读取，未给出时仍从目录中读
    files: dict[str, object] = {p.name: p.read_bytes() for p in model_dir.glob("vocabulary.*")}
    files["config.json"] = json.dumps(config).encode("utf-8")
    with open(model_dir / "model.bin", "rb") as weights:  # 传文件句柄边读边加载，不把 1.4 GB 权重整个读进内存
        files["model.bin"] = weights
        return WhisperModel(str(model_dir), device=device, compute_type=compute_type, files=files)


class FasterWhisperEngine(AsrEngine):
    def __init__(self, model_id: str, model_dir: Path, device: str, vram_mb: float) -> None:
        self.model_id = model_id
        self.vram_mb = vram_mb
        compute_type = "float16" if device == "cuda" else "int8"
        log.info("加载 faster-whisper 模型 %s（%s/%s）", model_id, device, compute_type)
        self._model = _load_model(model_id, model_dir, device, compute_type)

    def transcribe(
        self,
        audio: np.ndarray,
        *,
        language: str | None,
        prompt: str = "",
        word_timestamps: bool = False,
        fast: bool = False,
        task: str = "transcribe",
    ) -> EngineResult:
        model = self._model  # 识别中途用户删除该模型时 unload 只解除引用，这一次照常完成
        if language is None and not fast:
            # 先检测语种（只跑一次编码器），这样自动模式下也能套用对应语言的风格提示
            try:
                language, _prob, _all = model.detect_language(audio)
            except Exception:  # noqa: BLE001 - 检测失败就交给 transcribe 自己判断
                language = None
        style = _STYLE_PROMPTS.get(language or "", "")
        initial_prompt = " ".join(p for p in (style, prompt.strip()) if p) or None
        segments, info = model.transcribe(
            audio,
            language=language,
            task=task,
            beam_size=1 if fast else 5,
            initial_prompt=initial_prompt,
            word_timestamps=word_timestamps and not fast,
            without_timestamps=fast,
            condition_on_previous_text=False,
            vad_filter=False,  # 切分由上层 VAD 完成
            # 抑制静音段上的幻觉输出
            no_speech_threshold=0.6,
            log_prob_threshold=-1.0,
            compression_ratio_threshold=2.4,
        )
        sentences: list[TimedSentence] = []
        for seg in segments:
            text = seg.text.strip()
            if not text:
                continue
            tokens = [
                TimedToken(text=w.word, start=w.start, end=w.end, probability=w.probability)
                for w in (seg.words or [])
            ]
            # Whisper 的一个 segment 可能包含多句，再按标点细分
            sentences.extend(
                align_sentences(split_sentences(text), tokens, fallback_start=seg.start, fallback_end=seg.end)
            )
        return EngineResult(sentences=sentences, language=info.language)

    def unload(self) -> None:
        del self._model
        gc.collect()
