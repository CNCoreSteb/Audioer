"""文件转写任务：排队、逐个执行、进度推送、持久化到 tasks.json。

执行流程：解码 -> VAD 切块（≤28 秒）-> 逐块识别（低优先级占用 GPU，实时请求可插队）-> 合并结果。

每个任务可以单独：修改设置后重新转写、重命名、整份翻译（在事件循环中并发请求翻译服务，
不占用 GPU 推理锁，与其它任务的转写互不阻塞）。设置了 options.translate_to 的任务转写完成后
自动开始翻译，使用加入队列 / 重新转写时前端传来的翻译服务（task.translator）。
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Callable

import numpy as np

from .audio import SAMPLE_RATE, duration_of
from .chunking import TimedSentence, group_regions
from .engines.manager import EngineManager, InferenceCancelled
from .media import DecodeCancelled, decode_file
from .schemas import (
    ImportLiveInput,
    NewTaskInput,
    Segment,
    Task,
    TaskEvent,
    TaskRemovedEvent,
    TaskTranslation,
    TranscriptionOptions,
    TranslatorConfig,
    Word,
)
from .translate import TranslationError, Translator
from .vad import speech_regions

log = logging.getLogger(__name__)

ACTIVE = ("preparing", "transcribing", "aligning")
PUBLISH_INTERVAL = 0.25  # 进度推送的最小间隔（秒）

# 整份翻译
TRANSLATE_TIMEOUT = 60.0  # 单次请求超时：本地模型首次加载可能需要较长时间
TRANSLATE_WORKERS = 3  # 同时进行的翻译请求数（只用原文作上下文，句子之间互不依赖）
TRANSLATE_CONTEXT = 3  # 附带的前文句数，保持术语与指代一致
TRANSLATE_ATTEMPTS = 3  # 单句失败时的尝试次数（含首次），仍失败则整体停止
TRANSLATE_RETRY_DELAY = 1.0  # 重试等待（秒），逐次递增


def _now_ms() -> int:
    return int(time.time() * 1000)


class TaskCancelled(Exception):
    pass


class TaskBusyError(Exception):
    """任务当前状态不允许该操作（如处理中重新转写、翻译中编辑），接口返回 409。"""


def _replace_with_retry(src: Path, dst: Path, attempts: int = 10) -> None:
    """用 src 原子替换 dst。Windows 上目标文件被短暂占用（杀毒、索引、同步盘）时稍后重试。"""
    for i in range(attempts):
        try:
            src.replace(dst)
            return
        except PermissionError:
            if i == attempts - 1:
                src.unlink(missing_ok=True)
                raise
            time.sleep(0.05 * (i + 1))


def sentences_to_segments(sentences: list[TimedSentence], offset: float) -> list[Segment]:
    """引擎输出 -> 前端 Segment（加上块在整段音频中的偏移）。"""
    out: list[Segment] = []
    for s in sentences:
        words = [
            Word(start=w.start + offset, end=w.end + offset, text=w.text, probability=w.probability)
            for w in s.words
        ]
        probs = [w.probability for w in s.words if w.probability is not None]
        out.append(
            Segment(
                id=uuid.uuid4().hex[:12],
                start=round(s.start + offset, 3),
                end=round(s.end + offset, 3),
                text=s.text,
                words=words or None,
                confidence=sum(probs) / len(probs) if probs else None,
            )
        )
    return out


class TaskManager:
    def __init__(
        self,
        tasks_file: Path,
        engines: EngineManager,
        publish: Callable[[dict], None],
        # decoder(path, should_stop=...) -> 16 kHz 单声道 float32（默认经 media 注册表挑选格式处理器）
        decoder: Callable[..., np.ndarray] = decode_file,
        vad: Callable = speech_regions,
        # 自动翻译时按配置创建翻译器（构造后由 build_state 设置；为空时自动翻译报错）
        translator_factory: Callable[[TranslatorConfig], Translator] | None = None,
    ) -> None:
        self._file = tasks_file
        self._engines = engines
        self._publish_raw = publish
        self._decode = decoder
        self._vad = vad
        self.translator_factory = translator_factory
        self._tasks: dict[str, Task] = {}
        self._wake = asyncio.Event()
        self._cancel: dict[str, threading.Event] = {}
        self._worker: asyncio.Task | None = None
        # 进行中的翻译（任务 id -> 事件循环中的协程任务）
        self._translations: dict[str, asyncio.Task] = {}
        self._loop: asyncio.AbstractEventLoop | None = None
        # 保护任务字典与 tasks.json 写入：FastAPI 线程池（多个请求并发，如“清除已完成”）和推理线程
        # 会同时修改 / 保存。可重入，便于在持锁时调用 _save
        self._lock = threading.RLock()
        self._load()

    # ------------------------------------------------------------ 持久化

    def _load(self) -> None:
        # 清理异常退出时残留的临时文件
        for leftover in self._file.parent.glob(f"{self._file.stem}*.tmp"):
            leftover.unlink(missing_ok=True)
        if not self._file.exists():
            return
        try:
            data = json.loads(self._file.read_text(encoding="utf-8"))
            for raw in data:
                task = Task.model_validate(raw)
                # 上次退出时还在处理的任务重新排队
                if task.status in ACTIVE:
                    task.status = "queued"
                    task.progress = 0
                    task.segments = []
                task.cancel_requested = None
                # 上次退出时翻译未完成：已翻译的句子保留，状态记为已取消
                if task.translation is not None and task.translation.status == "running":
                    task.translation.status = "cancelled"
                self._tasks[task.id] = task
        except Exception:  # noqa: BLE001 - 文件损坏不应阻止启动
            log.exception("读取 %s 失败，忽略历史任务", self._file)

    def _save(self) -> None:
        """原子写入 tasks.json。

        整个过程持锁，多个线程同时保存时依次进行（之前共用同一个 tasks.tmp 且未加锁，并发删除任务时
        会出现 FileNotFoundError / PermissionError，接口返回 500）。临时文件名按线程区分，替换时对
        Windows 上杀毒软件 / 索引服务短暂占用目标文件的情况做重试。
        """
        with self._lock:
            payload = json.dumps([t.dump() for t in self._tasks.values()], ensure_ascii=False)
            self._file.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._file.with_name(f"{self._file.stem}.{os.getpid()}.{threading.get_ident()}.tmp")
            tmp.write_text(payload, encoding="utf-8")
            _replace_with_retry(tmp, self._file)

    # ------------------------------------------------------------ 对外操作

    def list(self) -> list[Task]:
        with self._lock:
            return list(self._tasks.values())

    def get(self, task_id: str) -> Task:
        return self._tasks[task_id]

    def _emit(self, task: Task) -> None:
        self._publish_raw(TaskEvent(task=task.model_copy(deep=True)).dump())

    def create(
        self, inputs: list[NewTaskInput], options: TranscriptionOptions, translator: TranslatorConfig | None = None
    ) -> list[Task]:
        """加入队列。translator 为当前设置中的翻译服务，转写完成后自动翻译（options.translate_to）时使用。"""
        created = []
        for inp in inputs:
            task = Task(
                id=uuid.uuid4().hex[:12],
                file_path=inp.file_path,
                file_name=inp.file_name,
                media={"kind": inp.kind, "duration": inp.duration},
                status="queued",
                options=options.model_copy(),
                translator=translator.model_copy(deep=True) if translator is not None else None,
                created_at=_now_ms(),
            )
            with self._lock:
                self._tasks[task.id] = task
            created.append(task)
            self._emit(task)
        self._save()
        self._wake.set()
        return created

    def cancel(self, task_id: str) -> None:
        """取消任务。

        排队中的立即取消；处理中的先标记“正在取消”并马上推送（界面立刻有反馈），推理线程在下一个
        检查点停止：解码过程中、模型加载完成后、等待 GPU 时、每个推理块之间（最多跑完当前这一块）。
        """
        task = self._tasks[task_id]
        with self._lock:
            event = self._cancel.get(task_id)
            if task.status == "queued":
                task.status = "cancelled"
                if event is not None:
                    event.set()  # 已被队列取出、尚未开始处理：让它不要开始
                self._save()
            elif task.status in ACTIVE and event is not None:
                if task.cancel_requested:
                    return
                task.cancel_requested = True
                event.set()
            else:
                return
        self._emit(task)

    def retry(
        self, task_id: str, options: TranscriptionOptions | None = None, translator: TranslatorConfig | None = None
    ) -> None:
        """重新转写（丢弃现有结果与译文）。options 不为空时先更新该任务的转写设置；
        排队中的任务只更新设置，仍在原位置排队。translator 不为空时替换自动翻译使用的翻译服务。"""
        task = self._tasks[task_id]
        if task.status in ACTIVE:
            raise TaskBusyError("任务正在处理，请先取消再重新转写")
        self._stop_translation(task_id)
        with self._lock:
            if options is not None:
                task.options = options.model_copy()
            if translator is not None:
                task.translator = translator.model_copy(deep=True)
            task.status = "queued"
            task.progress = 0
            task.speed = None
            task.error = None
            task.cancel_requested = None
            task.segments = []
            task.translation = None
            task.resolved_model_id = None
            task.detected_language = None
            task.finished_at = None
            self._save()
        self._emit(task)
        self._wake.set()

    def rename(self, task_id: str, file_name: str) -> Task:
        """修改显示名称（导出时的默认文件名随之变化），不改动原始文件。"""
        name = file_name.strip()
        if not name:
            raise ValueError("名称不能为空")
        task = self._tasks[task_id]
        with self._lock:
            task.file_name = name
            self._save()
        self._emit(task)
        return task

    def remove(self, task_id: str) -> None:
        if task_id in self._cancel:
            self._cancel[task_id].set()
        self._stop_translation(task_id)
        with self._lock:
            self._tasks.pop(task_id, None)
            self._save()  # 先落盘再通知界面：保存失败时界面不会显示“已删除”
        self._publish_raw(TaskRemovedEvent(id=task_id).dump())

    def save_segments(self, task_id: str, segments: list[Segment]) -> None:
        with self._lock:
            # 翻译过程中按片段写入译文，此时整体替换片段会丢失译文
            if self._translating(task_id):
                raise TaskBusyError("正在翻译，请等翻译完成或取消翻译后再编辑")
            self._tasks[task_id].segments = segments
            self._save()

    # ------------------------------------------------------------ 翻译

    def _translating(self, task_id: str) -> bool:
        task = self._tasks.get(task_id)
        return task is not None and task.translation is not None and task.translation.status == "running"

    def start_translation(self, task_id: str, target: str, translator: Translator) -> Task:
        """开始翻译整个任务（覆盖已有译文），须在事件循环线程中调用。进度经事件推送。

        状态不允许时抛出 TaskBusyError，translator 由调用方关闭；开始后由翻译协程负责关闭。
        """
        task = self._tasks[task_id]
        if task.status != "done":
            raise TaskBusyError("只有转写完成的任务可以翻译")
        if not task.segments:
            raise TaskBusyError("没有可翻译的内容")
        if self._translating(task_id):
            raise TaskBusyError("该任务正在翻译")
        with self._lock:
            for seg in task.segments:
                seg.translation = None
            task.translation = TaskTranslation(status="running", target=target)  # type: ignore[arg-type]
        self._emit(task)
        self._translations[task_id] = asyncio.create_task(self._run_translation(task, translator))
        return task

    def cancel_translation(self, task_id: str) -> None:
        """取消翻译：已翻译的句子保留。"""
        if self._translating(task_id):
            self._stop_translation(task_id)

    def _stop_translation(self, task_id: str) -> None:
        """取消翻译协程（可在任意线程调用：FastAPI 线程池中的同步接口也会用到）。"""
        job = self._translations.get(task_id)
        loop = self._loop
        if job is None or job.done() or loop is None or loop.is_closed():
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            job.cancel()
        else:
            loop.call_soon_threadsafe(job.cancel)

    async def _run_translation(self, task: Task, translator: Translator) -> None:
        """并发逐句翻译。重新转写 / 删除会让 task 上的状态被替换，这里只写入开始时取到的对象。"""
        state = task.translation
        assert state is not None
        segments = list(task.segments)
        source = task.detected_language or (None if task.options.language == "auto" else task.options.language)
        total = len(segments)
        next_index = 0
        finished = 0
        last_publish = 0.0

        async def translate_one(i: int) -> None:
            seg = segments[i]
            if not seg.text.strip():
                return
            context = [s.text for s in segments[max(0, i - TRANSLATE_CONTEXT) : i]]
            for attempt in range(TRANSLATE_ATTEMPTS):
                try:
                    text = await translator.translate(seg.text, source=source, target=state.target, context=context)
                    seg.translation = text or None
                    return
                except TranslationError:
                    if attempt == TRANSLATE_ATTEMPTS - 1:
                        raise
                    await asyncio.sleep(TRANSLATE_RETRY_DELAY * (attempt + 1))

        async def worker() -> None:
            nonlocal next_index, finished, last_publish
            # 单线程事件循环：取下标与计数之间没有 await，无需加锁
            while next_index < total:
                i = next_index
                next_index += 1
                await translate_one(i)
                finished += 1
                state.progress = finished / total
                now = time.perf_counter()
                if now - last_publish >= PUBLISH_INTERVAL:
                    last_publish = now
                    self._emit(task)

        try:
            async with asyncio.TaskGroup() as group:
                for _ in range(min(TRANSLATE_WORKERS, total)):
                    group.create_task(worker())
            state.status = "done"
            state.progress = 1.0
        except asyncio.CancelledError:
            state.status = "cancelled"
        except ExceptionGroup as eg:
            exc = eg.exceptions[0]
            if not isinstance(exc, TranslationError):
                log.error("任务 %s 翻译出错", task.id, exc_info=exc)
            state.status = "failed"
            state.error = str(exc) if isinstance(exc, TranslationError) else f"{type(exc).__name__}: {exc}"
        finally:
            await translator.aclose()
            if self._translations.get(task.id) is asyncio.current_task():
                del self._translations[task.id]
            if task.id in self._tasks:
                self._emit(task)
                await asyncio.to_thread(self._save)

    def import_live(self, inp: ImportLiveInput) -> Task:
        languages = [s.language for s in inp.segments if s.language]
        task = Task(
            id=uuid.uuid4().hex[:12],
            file_path=inp.file_path or "",
            file_name=inp.file_name,
            media={"kind": "audio", "duration": inp.duration},
            status="done",
            progress=1,
            options=TranscriptionOptions(language=inp.language or "auto", word_timestamps=False),
            detected_language=languages[0] if languages else None,
            segments=[
                Segment(id=s.id, start=s.start, end=s.end, text=s.text, translation=s.translation)
                for s in inp.segments
            ],
            created_at=_now_ms(),
            finished_at=_now_ms(),
        )
        with self._lock:
            self._tasks[task.id] = task
        self._emit(task)
        self._save()
        return task

    # ------------------------------------------------------------ 执行

    def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._worker = asyncio.create_task(self._run_queue())
        if any(t.status == "queued" for t in self._tasks.values()):
            self._wake.set()

    async def stop(self) -> None:
        for ev in self._cancel.values():
            ev.set()
        jobs = list(self._translations.values())
        for job in jobs:
            job.cancel()
        if jobs:
            await asyncio.gather(*jobs, return_exceptions=True)
        if self._worker is not None:
            self._worker.cancel()
            await asyncio.gather(self._worker, return_exceptions=True)
        self._save()

    async def _run_queue(self) -> None:
        while True:
            await self._wake.wait()
            self._wake.clear()
            while True:
                nxt = next((t for t in self._tasks.values() if t.status == "queued"), None)
                if nxt is None:
                    break
                cancel = threading.Event()
                self._cancel[nxt.id] = cancel
                try:
                    await asyncio.to_thread(self._process, nxt, cancel)
                finally:
                    self._cancel.pop(nxt.id, None)
                    self._save()
                await self._auto_translate(nxt)

    async def _auto_translate(self, task: Task) -> None:
        """转写完成后按 options.translate_to 自动翻译（事件循环中调用，翻译与下一个任务的转写并行）。

        原文已是目标语言、没有内容、Whisper 直接输出了英文（task="translate" 且模型支持）时不翻译；
        无法创建翻译器（如未下载翻译模型、缺少 API Key）时记为翻译失败，界面显示原因，可手动重新翻译。
        """
        target = task.options.translate_to
        # 模型不支持直接翻译时 task="translate" 按普通转写处理（见 _process），这时仍要翻译
        direct_english = task.options.task == "translate" and self._engines.can_translate(task.resolved_model_id or "")
        if (
            target is None
            or direct_english
            or task.status != "done"
            or task.id not in self._tasks  # 转写期间被删除
            or not task.segments
            or target == task.detected_language
        ):
            return
        error = "未指定翻译服务"
        if self.translator_factory is not None and task.translator is not None:
            try:
                translator = self.translator_factory(task.translator)
            except TranslationError as exc:
                error = str(exc)
            else:
                try:
                    self.start_translation(task.id, target, translator)
                    return
                except TaskBusyError as exc:  # 已在翻译（例如用户刚手动开始）：不重复翻译
                    await translator.aclose()
                    log.info("任务 %s 跳过自动翻译：%s", task.id, exc)
                    return
        with self._lock:
            task.translation = TaskTranslation(status="failed", target=target, error=error)
        self._emit(task)
        await asyncio.to_thread(self._save)

    def _process(self, task: Task, cancel: threading.Event) -> None:
        """在工作线程中执行一个任务。"""
        started = time.perf_counter()
        last_publish = 0.0

        def check() -> None:
            if cancel.is_set():
                raise TaskCancelled

        def publish(force: bool = False) -> None:
            nonlocal last_publish
            now = time.perf_counter()
            if force or now - last_publish >= PUBLISH_INTERVAL:
                last_publish = now
                self._emit(task)

        with self._lock:
            # 被队列取出后、开始处理前可能已被取消（排队中取消会直接改状态）
            if task.status != "queued" or cancel.is_set():
                return
            task.status = "preparing"

        try:
            opts = task.options
            task.progress = 0.01
            task.error = None
            task.segments = []
            publish(force=True)

            path = Path(task.file_path)
            if not path.is_file():
                raise FileNotFoundError(f"找不到文件：{task.file_path}")
            # 长视频解码可能要十几秒，解码过程中也响应取消
            audio = self._decode(str(path), should_stop=cancel.is_set)
            duration = duration_of(audio)
            task.media.duration = duration
            check()

            model_id = self._engines.resolve(opts.model_id, opts.language)
            task.resolved_model_id = model_id
            publish(force=True)

            regions = self._vad(audio) if opts.vad else [(0.0, duration)]
            chunks = group_regions(regions)
            check()

            language = None if opts.language == "auto" else opts.language
            if language is not None:
                task.detected_language = language  # type: ignore[assignment]
            asr_task = opts.task if self._engines.can_translate(model_id) else "transcribe"
            task.status = "transcribing"
            total_speech = sum(e - s for s, e in chunks) or 1.0
            done_speech = 0.0
            for start, end in chunks:
                check()
                piece = audio[int(start * SAMPLE_RATE) : int(end * SAMPLE_RATE)]
                result = self._engines.transcribe(
                    model_id,
                    piece,
                    high_priority=False,
                    should_stop=cancel.is_set,
                    language=language,
                    prompt=opts.prompt,
                    word_timestamps=opts.word_timestamps,
                    task=asr_task,
                )
                # 自动检测时以第一个有结果的块为准，后续块固定语言，避免中途跳变
                if language is None and result.language and result.text:
                    language = result.language
                    if language in ("zh", "en", "ja"):
                        task.detected_language = language  # type: ignore[assignment]
                task.segments = task.segments + sentences_to_segments(result.sentences, start)
                done_speech += end - start
                task.progress = 0.05 + 0.95 * done_speech / total_speech
                elapsed = time.perf_counter() - started
                task.speed = (end / elapsed) if elapsed > 0 else None
                publish()

            check()  # 最后一块推理期间点了取消：按取消处理
            task.status = "done"
            task.progress = 1.0
            task.finished_at = _now_ms()
            elapsed = time.perf_counter() - started
            task.speed = duration / elapsed if elapsed > 0 else None
        except (TaskCancelled, DecodeCancelled, InferenceCancelled):
            task.status = "cancelled"
            task.segments = []
        except Exception as exc:  # noqa: BLE001 - 失败原因显示给用户
            log.exception("任务 %s 失败", task.id)
            task.status = "failed"
            task.error = str(exc) or exc.__class__.__name__
            task.segments = []
        task.cancel_requested = None
        if task.id in self._tasks:
            publish(force=True)
