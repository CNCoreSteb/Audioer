"""faster-whisper（CTranslate2）引擎：Whisper large-v3 / turbo、kotoba-whisper。"""

from __future__ import annotations

import gc
import logging
from pathlib import Path

import numpy as np

from ..chunking import TimedSentence, TimedToken, align_sentences, split_sentences
from .base import AsrEngine, EngineResult

log = logging.getLogger(__name__)

# Whisper 没有上文提示时常输出不带标点的小写英文、繁体中文。
# 用一句符合目标风格（带标点、简体、正常大小写）的提示引导输出风格，用户的热词接在后面。
_STYLE_PROMPTS = {
    "zh": "以下是普通话的句子，使用简体中文和标点符号。",
    "en": "Hello, and welcome. Let's get started with today's topic.",
    "ja": "こんにちは。今日は、よろしくお願いします。",
}


class FasterWhisperEngine(AsrEngine):
    def __init__(self, model_id: str, model_dir: Path, device: str, vram_mb: float) -> None:
        from faster_whisper import WhisperModel

        self.model_id = model_id
        self.vram_mb = vram_mb
        compute_type = "float16" if device == "cuda" else "int8"
        log.info("加载 faster-whisper 模型 %s（%s/%s）", model_id, device, compute_type)
        self._model = WhisperModel(str(model_dir), device=device, compute_type=compute_type)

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
        if language is None and not fast:
            # 先检测语种（只跑一次编码器），这样自动模式下也能套用对应语言的风格提示
            try:
                language, _prob, _all = self._model.detect_language(audio)
            except Exception:  # noqa: BLE001 - 检测失败就交给 transcribe 自己判断
                language = None
        style = _STYLE_PROMPTS.get(language or "", "")
        initial_prompt = " ".join(p for p in (style, prompt.strip()) if p) or None
        segments, info = self._model.transcribe(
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
