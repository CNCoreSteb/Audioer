"""实时转写会话（协议见前端 app/src/shared/realtime.ts）。

处理流程：
    PCM 块 -> 流式 VAD -> 按停顿切成“句子”(utterance)
      ├─ 说话过程中每 PARTIAL_EVERY 秒对当前句做一次快速识别 -> partial（可变）
      └─ 停顿超过 endpointMs 或句子过长 -> 完整识别 -> final（定稿）-> 异步翻译 -> translation

所有 GPU 推理都以高优先级经 EngineManager 排队，文件转写任务会让行。
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections import deque
from dataclasses import dataclass
from typing import Awaitable, Callable, Protocol

import numpy as np

from .audio import SAMPLE_RATE, pcm16_to_float
from .engines.base import EngineResult
from .engines.manager import EngineManager
from .schemas import LiveConfig, LiveTranslation
from .translate import TranslationError, Translator
from .vad import WINDOW, VadFrame

log = logging.getLogger(__name__)

PREROLL = int(0.3 * SAMPLE_RATE)  # 句首前保留的音频，避免吞掉第一个字
TAIL_PAD = int(0.15 * SAMPLE_RATE)  # 句尾额外保留，避免截断尾音
PARTIAL_EVERY = int(0.5 * SAMPLE_RATE)  # 中间结果的刷新间隔
MIN_PARTIAL = int(0.4 * SAMPLE_RATE)  # 句子至少这么长才出中间结果
MIN_SPEECH = int(0.25 * SAMPLE_RATE)  # 实际语音短于此视为噪声并丢弃（不含前后补的静音）
MAX_UTTERANCE = int(12 * SAMPLE_RATE)  # 超过则强制断句，控制延迟
CONTEXT_SENTENCES = 3  # 翻译时附带的前文句数
REMOTE_PARALLEL = 3  # 使用外部服务时最多同时识别几句

SendFn = Callable[[dict], Awaitable[None]]


class VadLike(Protocol):
    def feed(self, chunk: np.ndarray) -> list[VadFrame]: ...


@dataclass
class _Pending:
    id: str
    audio: np.ndarray
    start: float
    end: float
    closed_at: float  # 句子结束时的墙钟时间，用于统计延迟


class LiveSession:
    def __init__(
        self,
        config: LiveConfig,
        engines: EngineManager,
        send: SendFn,
        vad: VadLike,
        translator: Translator | None = None,
    ) -> None:
        self.cfg = config
        self.engines = engines
        self._send = send
        self._vad = vad
        self._translator = translator
        # 会话中途换下的翻译器：可能还有进行中的翻译，会话结束时统一关闭
        self._retired: list[Translator] = []
        self.model_id: str | None = None
        self._language = None if config.language == "auto" else config.language
        self._partials = True  # 是否出中间结果，由引擎决定（见 AsrEngine.live_partials）
        self._endpoint = int(max(150, config.endpoint_ms) / 1000 * SAMPLE_RATE)

        # 音频缓冲：buf[0] 对应会话中的第 buf_start 个采样
        self._buf = np.zeros(0, dtype=np.float32)
        self._buf_start = 0
        self._total = 0

        self._in_utt = False
        self._utt_start = 0
        self._speech_start = 0  # 本句第一个语音帧的位置
        self._last_speech = 0
        self._last_partial_at = 0
        self._partial_job: asyncio.Task | None = None
        self._generation = 0  # 每次定稿 +1，使进行中的旧 partial 作废

        # 说完的句子与它的识别任务，按说话顺序输出；None 表示不再有新的句子
        self._finals: asyncio.Queue[tuple[_Pending, asyncio.Task] | None] = asyncio.Queue()
        self._final_worker: asyncio.Task | None = None
        self._slots = asyncio.Semaphore(1)  # 同时识别的句子数，见 start
        self._side_tasks: set[asyncio.Task] = set()
        self._context: deque[str] = deque(maxlen=CONTEXT_SENTENCES)
        self._translation_error_sent = False

    # ------------------------------------------------------------ 生命周期

    async def start(self) -> bool:
        """解析并预加载模型。失败时发送 error 并返回 False。"""
        try:
            self.model_id = self.engines.resolve(self.cfg.model_id, self.cfg.language)
            engine = await asyncio.to_thread(self.engines.get, self.model_id)
            await asyncio.to_thread(engine.prepare)
            self._partials = engine.live_partials
            if engine.remote:
                # 每次请求都有网络往返与排队，一句接一句地等会赶不上说话，积压越来越多
                self._slots = asyncio.Semaphore(REMOTE_PARALLEL)
        except Exception as exc:  # noqa: BLE001 - 原因原样告诉前端
            log.exception("实时会话启动失败")
            await self._send({"type": "error", "message": str(exc)})
            return False
        self._final_worker = asyncio.create_task(self._final_loop())
        await self._send({"type": "ready"})
        return True

    async def stop(self) -> None:
        """冲刷：未结束的句子立即定稿，等待识别与翻译完成后发送 ended。"""
        if self._in_utt:
            self._close_utterance(min(self._total, self._last_speech + TAIL_PAD))
        if self._partial_job is not None:
            self._partial_job.cancel()  # 已经用不上了，不等它
        await self._finals.put(None)
        if self._final_worker is not None:
            await self._final_worker
        if self._side_tasks:
            await asyncio.gather(*self._side_tasks, return_exceptions=True)
        await self._send({"type": "ended"})
        await self._close_translators()

    async def abort(self) -> None:
        """连接断开时调用：丢弃一切未完成的工作。"""
        if self._final_worker is not None:
            self._final_worker.cancel()
        while not self._finals.empty():
            if (entry := self._finals.get_nowait()) is not None:
                entry[1].cancel()
        for t in (*self._side_tasks, *([self._partial_job] if self._partial_job else [])):
            t.cancel()
        await self._close_translators()

    async def _close_translators(self) -> None:
        for tr in (*self._retired, self._translator):
            if tr is not None:
                await tr.aclose()
        self._retired.clear()
        self._translator = None

    def set_translation(self, translation: LiveTranslation, translator: Translator | None) -> None:
        """会话进行中更新翻译设置（前端切换翻译开关、目标语言或翻译服务）。

        之后定稿的句子按新设置翻译；已在进行中的翻译仍用原来的翻译器与目标语言完成。
        translator 为 None 表示没有可用的翻译器（关闭翻译，或新配置有误、错误已另行提示）。
        """
        self.cfg = self.cfg.model_copy(update={"translation": translation})
        if translator is not self._translator:
            if self._translator is not None:
                self._retired.append(self._translator)
            self._translator = translator
            self._translation_error_sent = False  # 新翻译器的错误要能再提示一次

    # ------------------------------------------------------------ 音频输入

    async def feed(self, data: bytes) -> None:
        chunk = pcm16_to_float(data)
        if chunk.size == 0:
            return
        self._buf = np.concatenate([self._buf, chunk])
        self._total += chunk.size

        for frame in self._vad.feed(chunk):
            self._on_frame(frame)

        if not self._in_utt:
            # 不在说话：只保留最近 PREROLL 的音频作为下一句的句首
            self._trim_to(self._total - PREROLL)
        else:
            self._maybe_partial()

    def _on_frame(self, frame: VadFrame) -> None:
        t = frame.end_sample
        if frame.speech:
            if not self._in_utt:
                self._in_utt = True
                self._utt_start = max(self._buf_start, t - WINDOW - PREROLL)
                self._speech_start = t - WINDOW
                self._last_partial_at = t
            self._last_speech = t
        elif self._in_utt and t - self._last_speech >= self._endpoint:
            self._close_utterance(min(t, self._last_speech + TAIL_PAD))
            return

        if self._in_utt and t - self._utt_start >= MAX_UTTERANCE:
            # 句子过长：在当前位置强制断开，后续语音作为新句继续
            self._close_utterance(t)
            if frame.speech:
                self._in_utt = True
                self._utt_start = t
                self._speech_start = t
                self._last_speech = t
                self._last_partial_at = t

    # ------------------------------------------------------------ 句子处理

    def _slice(self, start: int, end: int) -> np.ndarray:
        a = max(0, start - self._buf_start)
        b = max(a, end - self._buf_start)
        return self._buf[a:b].copy()

    def _trim_to(self, sample: int) -> None:
        drop = sample - self._buf_start
        if drop > 0:
            self._buf = self._buf[drop:]
            self._buf_start += drop

    def _close_utterance(self, end: int) -> None:
        start = self._utt_start
        self._in_utt = False
        self._generation += 1
        if self._last_speech - self._speech_start >= MIN_SPEECH:
            item = _Pending(
                id=uuid.uuid4().hex[:12],
                audio=self._slice(start, end),
                start=start / SAMPLE_RATE,
                end=end / SAMPLE_RATE,
                closed_at=time.perf_counter(),
            )
            self._finals.put_nowait((item, asyncio.create_task(self._recognize(item))))
        self._trim_to(end - PREROLL)

    def _maybe_partial(self) -> None:
        if not self._partials or self._partial_job is not None or self._finals.qsize() > 0:
            return  # 有句子在等待定稿时不插入中间结果，保证定稿延迟
        length = self._total - self._utt_start
        if length < MIN_PARTIAL or self._total - self._last_partial_at < PARTIAL_EVERY:
            return
        self._last_partial_at = self._total
        audio = self._slice(self._utt_start, self._total)
        self._partial_job = asyncio.create_task(self._partial(audio, self._utt_start / SAMPLE_RATE, self._generation))

    async def _partial(self, audio: np.ndarray, start: float, generation: int) -> None:
        try:
            result = await asyncio.to_thread(
                self.engines.transcribe,
                self.model_id,
                audio,
                high_priority=True,
                language=self._language,
                prompt=self.cfg.prompt,
                fast=True,
            )
            if generation == self._generation and self._in_utt and result.text:
                await self._send({"type": "partial", "text": result.text, "start": start})
        except Exception:  # noqa: BLE001 - 中间结果失败不影响会话
            log.exception("中间结果识别失败")
        finally:
            self._partial_job = None

    async def _recognize(self, item: _Pending) -> EngineResult:
        async with self._slots:
            return await asyncio.to_thread(
                self.engines.transcribe,
                self.model_id,
                item.audio,
                high_priority=True,
                language=self._language,
                prompt=self.cfg.prompt,
                fast=False,
            )

    async def _final_loop(self) -> None:
        """按说话顺序输出定稿：先识别完的后一句要等前一句。"""
        while True:
            entry = await self._finals.get()
            if entry is None:
                return
            item, job = entry
            try:
                await self._output(item, await job)
            except Exception as exc:  # noqa: BLE001 - 一句出错不影响后面的句子
                log.exception("定稿识别失败")
                try:
                    await self._send({"type": "error", "message": f"识别失败：{exc}"})
                except Exception:  # noqa: BLE001 - 连接已断开，会话随后由 abort 结束
                    log.warning("实时会话的连接已断开，无法发送结果")

    async def _output(self, item: _Pending, result: EngineResult) -> None:
        text = result.text.strip()
        if not text:
            return
        language = result.language if result.language in ("zh", "en", "ja") else self._language
        segment = {"id": item.id, "start": item.start, "end": item.end, "text": text}
        if language:
            segment["language"] = language
        await self._send({"type": "final", "segment": segment})
        latency_ms = int((time.perf_counter() - item.closed_at) * 1000)
        await self._send({"type": "stats", "latencyMs": latency_ms})
        self._maybe_translate(item.id, text, language)

    # ------------------------------------------------------------ 翻译

    def _maybe_translate(self, seg_id: str, text: str, language: str | None) -> None:
        tr = self.cfg.translation
        context = list(self._context)
        self._context.append(text)
        if not tr.enabled or self._translator is None or language == tr.target:
            return
        # 翻译器与目标语言在此刻确定：翻译进行中途更新设置不影响这一句
        self._spawn(self._translate(self._translator, tr.target, seg_id, text, language, context))

    async def _translate(
        self, translator: Translator, target: str, seg_id: str, text: str, language: str | None, context: list[str]
    ) -> None:
        try:
            out = await translator.translate(text, source=language, target=target, context=context)
        except TranslationError as exc:
            # 同一会话只提示一次，避免每句都弹错误
            if not self._translation_error_sent:
                self._translation_error_sent = True
                await self._send({"type": "error", "message": f"翻译失败：{exc}"})
            return
        except Exception:  # noqa: BLE001
            log.exception("翻译异常")
            return
        if out:
            await self._send({"type": "translation", "id": seg_id, "text": out})

    def _spawn(self, coro) -> None:
        task = asyncio.create_task(coro)
        self._side_tasks.add(task)
        task.add_done_callback(self._side_tasks.discard)
