"""文件转写任务：排队、逐个执行、进度推送、持久化到 tasks.json。

执行流程：解码 -> VAD 切块（≤28 秒）-> 逐块识别（低优先级占用 GPU，实时请求可插队）-> 合并结果。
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

from .audio import SAMPLE_RATE, decode_file, duration_of
from .chunking import TimedSentence, group_regions
from .engines.manager import EngineManager
from .schemas import (
    ImportLiveInput,
    NewTaskInput,
    Segment,
    Task,
    TaskEvent,
    TaskRemovedEvent,
    TranscriptionOptions,
    Word,
)
from .vad import speech_regions

log = logging.getLogger(__name__)

ACTIVE = ("preparing", "transcribing", "aligning")
PUBLISH_INTERVAL = 0.25  # 进度推送的最小间隔（秒）


def _now_ms() -> int:
    return int(time.time() * 1000)


class TaskCancelled(Exception):
    pass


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
        decoder: Callable[[str], object] = decode_file,
        vad: Callable = speech_regions,
    ) -> None:
        self._file = tasks_file
        self._engines = engines
        self._publish_raw = publish
        self._decode = decoder
        self._vad = vad
        self._tasks: dict[str, Task] = {}
        self._wake = asyncio.Event()
        self._cancel: dict[str, threading.Event] = {}
        self._worker: asyncio.Task | None = None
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

    def create(self, inputs: list[NewTaskInput], options: TranscriptionOptions) -> list[Task]:
        created = []
        for inp in inputs:
            task = Task(
                id=uuid.uuid4().hex[:12],
                file_path=inp.file_path,
                file_name=inp.file_name,
                media={"kind": inp.kind, "duration": inp.duration},
                status="queued",
                options=options.model_copy(),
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
        task = self._tasks[task_id]
        if task.status == "queued":
            task.status = "cancelled"
            self._emit(task)
            self._save()
        elif task.status in ACTIVE and task_id in self._cancel:
            self._cancel[task_id].set()  # 推理线程在块之间检查

    def retry(self, task_id: str) -> None:
        task = self._tasks[task_id]
        if task.status in ACTIVE:
            return
        task.status = "queued"
        task.progress = 0
        task.error = None
        task.segments = []
        task.finished_at = None
        self._emit(task)
        self._save()
        self._wake.set()

    def remove(self, task_id: str) -> None:
        if task_id in self._cancel:
            self._cancel[task_id].set()
        with self._lock:
            self._tasks.pop(task_id, None)
            self._save()  # 先落盘再通知界面：保存失败时界面不会显示“已删除”
        self._publish_raw(TaskRemovedEvent(id=task_id).dump())

    def save_segments(self, task_id: str, segments: list[Segment]) -> None:
        with self._lock:
            self._tasks[task_id].segments = segments
            self._save()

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
        self._worker = asyncio.create_task(self._loop())
        if any(t.status == "queued" for t in self._tasks.values()):
            self._wake.set()

    async def stop(self) -> None:
        for ev in self._cancel.values():
            ev.set()
        if self._worker is not None:
            self._worker.cancel()
            await asyncio.gather(self._worker, return_exceptions=True)
        self._save()

    async def _loop(self) -> None:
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

        try:
            opts = task.options
            task.status = "preparing"
            task.progress = 0.01
            task.error = None
            task.segments = []
            publish(force=True)

            path = Path(task.file_path)
            if not path.is_file():
                raise FileNotFoundError(f"找不到文件：{task.file_path}")
            audio = self._decode(str(path))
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

            task.status = "done"
            task.progress = 1.0
            task.finished_at = _now_ms()
            elapsed = time.perf_counter() - started
            task.speed = duration / elapsed if elapsed > 0 else None
        except TaskCancelled:
            task.status = "cancelled"
            task.segments = []
        except Exception as exc:  # noqa: BLE001 - 失败原因显示给用户
            log.exception("任务 %s 失败", task.id)
            task.status = "failed"
            task.error = str(exc) or exc.__class__.__name__
            task.segments = []
        if task.id in self._tasks:
            publish(force=True)
