"""引擎管理：按需加载 / LRU 卸载模型，GPU 推理串行化（实时请求优先于文件任务）。"""

from __future__ import annotations

import importlib.util
import logging
import threading
from collections import Counter, OrderedDict
from typing import Callable

import numpy as np

from .. import components
from ..models.catalog import ALL_ENTRIES, ALIGNER, PREFERENCE, CatalogEntry
from ..models.custom import CUSTOM_PREFIX
from ..models.remote import REMOTE_FORMAT, secret_name
from ..models.store import ModelStore
from .base import AsrEngine, EngineResult

log = logging.getLogger(__name__)


# 低优先级等待 GPU 时检查取消的间隔（秒）
LOCK_POLL = 0.2


class InferenceCancelled(Exception):
    """文件任务在等待 GPU 时被取消（实时转写占用 GPU 时文件任务可能要等较久）。"""


class PriorityLock:
    """两级优先级互斥锁：有高优先级（实时）等待时，低优先级（文件任务）让行。

    文件任务按 ~30 秒的块逐块申请锁，因此实时请求最多等待一个块的推理时间。
    """

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._locked = False
        self._high_waiting = 0

    def acquire(self, high: bool, should_stop: Callable[[], bool] | None = None) -> None:
        """should_stop：低优先级等待期间定期检查，返回 True 时放弃等待并抛出 InferenceCancelled。"""
        with self._cond:
            if high:
                self._high_waiting += 1
                try:
                    self._cond.wait_for(lambda: not self._locked)
                finally:
                    self._high_waiting -= 1
            else:
                ready = lambda: not self._locked and self._high_waiting == 0  # noqa: E731
                while not self._cond.wait_for(ready, timeout=LOCK_POLL):
                    if should_stop is not None and should_stop():
                        raise InferenceCancelled
            self._locked = True

    def release(self) -> None:
        with self._cond:
            self._locked = False
            self._cond.notify_all()


def engine_unavailable_reason(engine: str) -> str | None:
    """检查引擎依赖，返回不可用原因（中文，供前端显示）。

    依赖按需安装的运行组件（见 components.py）且能在应用内安装时返回 None：模型照常可下载，下载时先装组件；
    组件装好之前模型不参与识别（EngineManager.usable）。
    """
    if engine == "faster-whisper":
        return None if importlib.util.find_spec("faster_whisper") else "未安装 faster-whisper"
    if engine == "qwen3-asr":
        return components.manager().unavailable_reason(engine)
    if engine == REMOTE_FORMAT:
        return None  # 外部服务，本机不需要任何依赖
    if engine == "hf-transformers":
        return "暂未支持（kotoba-whisper v2.2 的说话人分离流程尚未接入）"
    if engine == "llama.cpp":
        # 翻译大模型由内置 llama-server 运行；推理程序是否已安装单独显示（/v1/llm），不影响模型下载
        from ..llm.runtime import platform_unavailable_reason

        return platform_unavailable_reason()
    return f"未知引擎：{engine}"


def resolve_device(pref: str) -> str:
    if pref in ("cuda", "cpu"):
        return pref
    try:
        import torch

        return "cuda" if torch.cuda.is_available() else "cpu"
    except Exception:
        return "cpu"


class NoModelError(RuntimeError):
    pass


class EngineManager:
    def __init__(
        self,
        store: ModelStore,
        device: str,
        max_loaded: int = 2,
        loader: Callable[[str], AsrEngine] | None = None,
    ) -> None:
        self.store = store
        self.device = device
        self.max_loaded = max(1, max_loaded)
        self._loaded: OrderedDict[str, AsrEngine] = OrderedDict()
        self._in_use: Counter[str] = Counter()  # 正在使用（含等待 GPU）的模型，不会被卸载
        # 使用期间被要求卸载（模型被删除、信息被修改）的引擎：用完再卸载，否则那次识别会失败
        self._retired: dict[str, list[AsrEngine]] = {}
        self._state = threading.Lock()  # 保护上面三项，只短暂持有
        # 加载本机模型可能要十几秒，期间不能挡住已加载的模型与外部服务，所以加载另用一把锁
        self._load_lock = threading.Lock()
        self._remote_lock = threading.Lock()
        self.gpu = PriorityLock()
        # 测试时可注入假的加载函数
        self._loader = loader or self._default_loader
        # 按名称读取密钥（外部服务的 API Key），由 app.build_state 指向主进程下发的密钥
        self.secret: Callable[[str], str | None] = lambda _name: None

    # ------------------------------------------------------------ 模型选择

    def _entry(self, model_id: str) -> CatalogEntry | None:
        """精选模型或用户自己添加的模型。"""
        return self.store.entry(model_id)

    def usable(self, model_id: str) -> bool:
        entry = self._entry(model_id)
        return (
            entry is not None
            and entry.kind == "asr"  # 翻译大模型不参与语音识别
            and engine_unavailable_reason(entry.engine) is None
            and components.manager().missing(entry.engine) is None
            and self.store.is_installed(model_id)
        )

    def resolve(self, model_id: str, language: str) -> str:
        """把 'auto' 解析为具体模型；指定模型不可用时报错。"""
        if model_id != "auto":
            if not self.usable(model_id):
                entry = self._entry(model_id)
                comp = components.manager().missing(entry.engine) if entry is not None else None
                if comp is not None and self.store.is_installed(model_id):
                    raise NoModelError(f"使用 {entry.name} 需要先安装 {comp.name} 运行组件：请在“模型”页面点击“安装运行组件”")
                if entry is None:  # 用户自己添加的模型已被移除，或换了数据目录：id 对用户没有意义
                    raise NoModelError("所选的模型已不存在，请重新选择模型")
                raise NoModelError(f"模型 {entry.name} 未安装或不可用")
            return model_id
        for candidate in PREFERENCE.get(language, PREFERENCE["auto"]):
            entry = ALL_ENTRIES[candidate]
            if (language == "auto" or language in entry.languages) and self.usable(candidate):
                return candidate
        if any(self.usable(i) for i in self.store.custom_ids()):
            raise NoModelError("自己添加的模型不参与自动选择：请在模型选项中指定它，或在“模型”页面下载推荐的模型")
        raise NoModelError("没有可用的识别模型，请先在“模型”页面下载")

    def can_translate(self, model_id: str) -> bool:
        entry = self._entry(model_id)
        return bool(entry and entry.can_translate)

    # ------------------------------------------------------------ 加载 / 卸载

    def _default_loader(self, model_id: str) -> AsrEngine:
        entry = self._entry(model_id)
        if entry is None:
            raise NoModelError(f"模型 {model_id} 未安装或不可用")
        if entry.engine == REMOTE_FORMAT:
            from .openai_engine import RemoteAsrEngine

            ref = self.store.remote_ref(model_id)
            assert ref is not None
            name = secret_name(model_id)
            return RemoteAsrEngine(
                model_id, ref.base_url, ref.model, lambda: self.secret(name), live_partials=ref.live_partials
            )
        model_dir = self.store.dir_for(model_id)
        if entry.engine == "faster-whisper":
            from .faster_whisper_engine import FasterWhisperEngine

            return FasterWhisperEngine(model_id, model_dir, self.device, entry.vram_mb)
        if entry.engine == "qwen3-asr":
            from .qwen_engine import QwenAsrEngine

            aligner = self.store.dir_for(ALIGNER.id) if self.store.is_installed(ALIGNER.id) else None
            return QwenAsrEngine(model_id, model_dir, aligner, self.device, entry.vram_mb)
        raise NoModelError(engine_unavailable_reason(entry.engine) or entry.engine)

    def is_remote(self, model_id: str) -> bool:
        """是否为外部语音识别服务（不占 GPU，可以同时识别多段）。"""
        entry = self._entry(model_id) if model_id.startswith(CUSTOM_PREFIX) else None
        return entry is not None and entry.engine == REMOTE_FORMAT

    def get(self, model_id: str, *, use: bool = False) -> AsrEngine:
        """取得（必要时加载）模型。use=True 时登记为使用中，用完须调用 release。"""
        engine = self._take(model_id, use)
        if engine is not None:
            return engine
        remote = self.is_remote(model_id)
        with self._remote_lock if remote else self._load_lock:
            engine = self._take(model_id, use)  # 等待期间可能已由别的线程加载好
            if engine is not None:
                return engine
            # 超出驻留上限时先卸载最久未用的模型，避免显存不足。使用中的跳过（它可能正在等 GPU）；
            # 全部在使用时暂时超出上限，下次加载时再卸载。外部服务不占显存，不计入
            while not remote and (old := self._pop_idle()) is not None:
                old.unload()
            engine = self._loader(model_id)
            with self._state:
                self._loaded[model_id] = engine
                if use:
                    self._in_use[model_id] += 1
            return engine

    def _take(self, model_id: str, use: bool) -> AsrEngine | None:
        """取得已加载的模型。"""
        with self._state:
            engine = self._loaded.get(model_id)
            if engine is not None:
                self._loaded.move_to_end(model_id)
                if use:
                    self._in_use[model_id] += 1
            return engine

    def _pop_idle(self) -> AsrEngine | None:
        """达到驻留上限时取出最久未用且不在使用中的本机模型。"""
        with self._state:
            ids = self.loaded_ids()
            old_id = next((mid for mid in ids if not self._in_use[mid]), None) if len(ids) >= self.max_loaded else None
            if old_id is None:
                return None
            log.info("卸载模型 %s", old_id)
            return self._loaded.pop(old_id)

    def release(self, model_id: str) -> None:
        """与 get(use=True) 成对调用。"""
        with self._state:
            self._in_use[model_id] -= 1
            retired = self._retired.pop(model_id, []) if not self._in_use[model_id] else []
        for engine in retired:
            engine.unload()

    def unload(self, model_id: str) -> None:
        """之后不再使用已加载的这个模型（下次使用时重新加载）。正在使用的等用完再释放。"""
        # 正在加载时等它加载完：加载的可能是修改之前的内容
        with self._remote_lock if self.is_remote(model_id) else self._load_lock:
            with self._state:
                engine = self._loaded.pop(model_id, None)
                if engine is not None and self._in_use[model_id]:
                    self._retired.setdefault(model_id, []).append(engine)
                    return
        if engine is not None:
            engine.unload()

    def unload_all(self) -> None:
        for model_id in list(self._loaded):
            self.unload(model_id)

    def loaded_ids(self) -> list[str]:
        """已加载到本机的模型（不含外部服务），最久未用的在前。先复制再遍历：健康检查不加锁，此时可能正在加载模型。"""
        return [mid for mid, engine in list(self._loaded.items()) if not engine.remote]

    # ------------------------------------------------------------ 推理

    def transcribe(
        self,
        model_id: str,
        audio: np.ndarray,
        *,
        high_priority: bool,
        should_stop: Callable[[], bool] | None = None,
        **kwargs,
    ) -> EngineResult:
        """在 GPU 锁内执行一次识别（阻塞调用，请在线程池中运行）。

        should_stop：文件任务的取消检查。模型加载完成后、等待 GPU 期间都会检查，
        取消时抛出 InferenceCancelled；一旦开始推理则跑完这一块（≤28 秒音频）。
        外部服务不用 GPU，不排队：文件任务等待响应时不会挡住实时转写或本机模型。
        """
        engine = self.get(model_id, use=True)
        try:
            if should_stop is not None and should_stop():  # 首次加载模型可能要十几秒，加载完先看是否已取消
                raise InferenceCancelled
            if engine.remote:
                return engine.transcribe(audio, should_stop=should_stop, **kwargs)
            self.gpu.acquire(high_priority, should_stop)
            try:
                return engine.transcribe(audio, **kwargs)
            finally:
                self.gpu.release()
        finally:
            self.release(model_id)
