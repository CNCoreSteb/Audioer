"""ASR 引擎统一接口。"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field

import numpy as np

from ..chunking import TimedSentence, join_sentences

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
        return join_sentences([s.text for s in self.sentences])


class AsrEngine(ABC):
    """所有引擎都必须线程安全地被单线程调用（并发由 EngineManager 的 GPU 锁保证）。"""

    model_id: str
    #: 模型加载后大约占用的显存（MB），用于决定是否需要卸载其它模型
    vram_mb: float
    #: 外部服务：不占用本机 GPU，不排队，也不计入驻留上限；可能被多个线程同时调用
    remote: bool = False
    #: 实时转写时是否边说边出中间结果（外部服务按请求计费时可关闭）
    live_partials: bool = True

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

    def prepare(self) -> None:
        """实时转写开始前的检查（阻塞调用）。无法使用时抛出异常，消息直接显示给用户。"""

    def unload(self) -> None:
        """释放显存。"""
