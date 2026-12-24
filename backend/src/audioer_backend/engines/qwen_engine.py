"""Qwen3-ASR 引擎（transformers 后端），可选加载 Qwen3-ForcedAligner 输出字级时间戳。"""

from __future__ import annotations

import gc
import logging
from pathlib import Path

import numpy as np

from ..audio import SAMPLE_RATE
from ..chunking import TimedToken, align_sentences, split_sentences
from .base import QWEN_LANG_NAMES, QWEN_NAME_TO_CODE, AsrEngine, EngineResult

log = logging.getLogger(__name__)


def _language_code(name: str | None) -> str | None:
    """'Chinese,English' -> 'zh'（取第一个）；无法识别返回 None。"""
    if not name:
        return None
    first = name.split(",")[0].strip().lower()
    return QWEN_NAME_TO_CODE.get(first, first or None)


class QwenAsrEngine(AsrEngine):
    def __init__(
        self,
        model_id: str,
        model_dir: Path,
        aligner_dir: Path | None,
        device: str,
        vram_mb: float,
    ) -> None:
        import torch
        from qwen_asr import Qwen3ASRModel

        self.model_id = model_id
        self.vram_mb = vram_mb
        self.has_aligner = aligner_dir is not None
        device_map = "cuda:0" if device == "cuda" else "cpu"
        dtype = torch.bfloat16 if device == "cuda" else torch.float32
        kwargs: dict = dict(dtype=dtype, device_map=device_map, max_inference_batch_size=8, max_new_tokens=512)
        if aligner_dir is not None:
            kwargs["forced_aligner"] = str(aligner_dir)
            kwargs["forced_aligner_kwargs"] = dict(dtype=dtype, device_map=device_map)
        log.info("加载 Qwen3-ASR 模型 %s（对齐器：%s）", model_id, "有" if aligner_dir else "无")
        self._model = Qwen3ASRModel.from_pretrained(str(model_dir), **kwargs)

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
        # Qwen3-ASR 不支持 translate 任务，调用方应已拦截；这里按转写处理
        want_ts = word_timestamps and self.has_aligner and not fast
        model = self._model  # 识别中途用户删除该模型时 unload 只解除引用，这一次照常完成
        result = model.transcribe(
            audio=(audio, SAMPLE_RATE),
            context=prompt or "",
            language=QWEN_LANG_NAMES.get(language) if language else None,
            return_time_stamps=want_ts,
        )[0]
        text = (result.text or "").strip()
        code = _language_code(result.language)
        if not text:
            return EngineResult(language=code)

        duration = len(audio) / SAMPLE_RATE
        tokens: list[TimedToken] = []
        if want_ts and result.time_stamps is not None:
            tokens = [
                TimedToken(text=item.text, start=float(item.start_time), end=float(item.end_time))
                for item in result.time_stamps
            ]
        sentences = align_sentences(split_sentences(text), tokens, fallback_start=0.0, fallback_end=duration)
        return EngineResult(sentences=sentences, language=code)

    def unload(self) -> None:
        import torch

        del self._model
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
