"""ASR 引擎统一接口。"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field

import numpy as np

from ..chunking import TimedSentence

# 内部语言代码 <-> 各模型使用的名称
QWEN_LANG_NAMES = {"zh": "Chinese", "en": "English", "ja": "Japanese"}
QWEN_NAME_TO_CODE = {
    "chinese": "zh",
    "cantonese": "zh",
    "english": "en",
    "japanese": "ja",
}


@dataclass
class EngineResult:
    """一次识别的结果。时间均为相对输入音频起点的秒数（调用方再加偏移）。"""

    sentences: list[TimedSentence] = field(default_factory=list)
    # 识别出的语言代码（zh / en / ja / 其它 ISO 代码），未知为 None
    language: str | None = None

    @property
    def text(self) -> str:
        return "".join(s.text for s in self.sentences) if self.sentences else ""


class AsrEngine(ABC):
    """所有引擎都必须线程安全地被单线程调用（并发由 EngineManager 的 GPU 锁保证）。"""

    model_id: str
    #: 模型加载后大约占用的显存（MB），用于决定是否需要卸载其它模型
    vram_mb: float

    @abstractmethod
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
        """识别 16 kHz 单声道 float32 音频（不超过约 30 秒）。

        fast=True 用于实时转写的中间结果：贪心解码、不出时间戳，追求低延迟。
        """

    def unload(self) -> None:
        """释放显存。"""
