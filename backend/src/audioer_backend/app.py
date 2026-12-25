"""HTTP / WebSocket 接口。

REST:
    GET    /v1/health
    GET    /v1/models                    POST /v1/models/{id}/download?source=&github_proxy=&pypi=   DELETE /v1/models/{id}
    POST   /v1/models/{id}/cancel        POST /v1/models/import-gguf（导入本地 GGUF 翻译模型）
    POST   /v1/models/custom/inspect     POST /v1/models/custom?source=&pypi=（识别 / 添加用户自己的语音识别模型）
    GET    /v1/llm                       （内置推理服务：推理程序与服务进程状态）
    POST   /v1/llm/runtime/install?github_proxy=|cancel   DELETE /v1/llm/runtime
    POST   /v1/llm/server/start|stop     PUT /v1/llm/server/config
    GET    /v1/tasks                     POST /v1/tasks   POST /v1/tasks/import
    POST   /v1/tasks/{id}/cancel|retry   DELETE /v1/tasks/{id}   PUT /v1/tasks/{id}/segments
    PATCH  /v1/tasks/{id}                （重命名）
    POST   /v1/tasks/{id}/translate      POST /v1/tasks/{id}/translate/cancel
    PUT    /v1/secrets                   （仅供 Electron 主进程推送 API Key）
    GET    /v1/media/formats             （已挂载的格式处理器声明的格式，前端据此放行文件）
WebSocket:
    /v1/events     任务 / 模型状态推送
    /v1/realtime   实时转写会话
"""

from __future__ import annotations

import asyncio
import functools
import logging
import os
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Callable

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import TypeAdapter, ValidationError

from . import __version__
from .config import Settings
from .engines.manager import EngineManager, NoModelError, engine_unavailable_reason, resolve_device
from .events import EventHub
from .live import LiveSession
from . import components
from .components import normalize_pypi_index
from .llm.runtime import normalize_github_proxy
from .llm.server import LlmServerError
from .llm.service import LlmService
from .media import supported_formats
from .models import remote
from .models.store import ModelDeleteError, ModelStore
from .net import WS_PROTOCOL, LocalOnlyMiddleware
from .schemas import (
    AddCustomModelRequest,
    AddRemoteServiceRequest,
    CreateTasksRequest,
    CustomModelSource,
    ImportGgufRequest,
    ImportLiveInput,
    ImportModelRequest,
    LiveClientMessage,
    LiveStart,
    LiveTranslation,
    ModelEvent,
    ModelRemovedEvent,
    RemoteServiceStatus,
    RetryTaskRequest,
    Segment,
    SecretsPayload,
    StartLlmServerRequest,
    TestRemoteServiceRequest,
    TranslateTaskRequest,
    TranslatorConfig,
    UpdateLlmConfigRequest,
    UpdateTaskRequest,
)
from .tasks import TRANSLATE_TIMEOUT, TaskBusyError, TaskManager
from .translate import BuiltinTranslator, TranslationError, Translator, create_translator, missing_key_reason

log = logging.getLogger(__name__)

_live_message = TypeAdapter(LiveClientMessage)


@dataclass
class AppState:
    settings: Settings
    hub: EventHub
    store: ModelStore
    engines: EngineManager
    tasks: TaskManager
    llm: LlmService
    secrets: dict[str, str] = field(default_factory=dict)
    # 实时会话使用的 VAD 工厂（测试时替换为假实现）
    vad_factory: Callable = None  # type: ignore[assignment]
    # 文件任务翻译与实时翻译使用的翻译器工厂（测试时替换为假实现）
    translator_factory: Callable = create_translator


def build_state(
    settings: Settings,
    hub: EventHub | None = None,
    engine_loader=None,
    vad_factory=None,
    llm_kwargs: dict | None = None,  # 测试注入：替代推理程序 / llama-server 命令
    **task_kwargs,
) -> AppState:
    hub = hub or EventHub()
    device = resolve_device(settings.device)
    engines_ref: dict[str, EngineManager] = {}

    def before_delete(model_id: str) -> None:
        # 翻译模型由删除接口经 LlamaServer.remove_model 先停止服务（需在事件循环中持锁），这里只管语音识别引擎
        if "e" in engines_ref:
            engines_ref["e"].unload(model_id)

    store = ModelStore(
        settings.models_dir,
        publish=lambda info: hub.publish(ModelEvent(model=info).dump()),
        engine_unavailable_reason=engine_unavailable_reason,
        before_delete=before_delete,
        publish_removed=lambda mid: hub.publish(ModelRemovedEvent(id=mid).dump()),
    )
    engines = EngineManager(store, device, settings.max_loaded_models, loader=engine_loader)
    engines_ref["e"] = engines
    llm = LlmService(settings.data_dir, store.llm_model, hub.publish, **(llm_kwargs or {}))
    tasks = TaskManager(settings.tasks_file, engines, hub.publish, **task_kwargs)
    if vad_factory is None:
        from .vad import StreamingVad

        vad_factory = StreamingVad
    state = AppState(
        settings=settings,
        hub=hub,
        store=store,
        engines=engines,
        tasks=tasks,
        llm=llm,
        vad_factory=vad_factory,
        translator_factory=functools.partial(create_translator, llm=llm),
    )
    # 转写完成后自动翻译：经 state 取工厂与密钥（测试会替换 state.translator_factory，密钥随时由主进程更新）。
    # /v1/secrets 每次整体替换 state.secrets，必须按名称现查，不能把当时的字典传给长期存在的翻译器
    def secret(name: str) -> str | None:
        return state.secrets.get(name)

    engines.secret = secret
    tasks.translator_factory = lambda cfg: state.translator_factory(cfg, secret, timeout=TRANSLATE_TIMEOUT)
    return state


def create_app(state: AppState, extra_allowed_clients: frozenset[str] = frozenset()) -> FastAPI:
    """extra_allowed_clients：除本机外额外放行的连接来源，仅测试使用。"""
    background: set[asyncio.Task] = set()  # 接口发起的后台任务（保存强引用，防止被回收）

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        state.hub.bind(asyncio.get_running_loop())
        if state.settings.instance:  # 由桌面应用启动：界面连上后会下发 API Key，队列等它到了再开始
            state.tasks.secrets_ready = asyncio.Event()
        state.tasks.start()
        # 开放给其他程序使用时，自动加载上次的翻译模型（后台进行，不阻塞启动）
        autostart = asyncio.create_task(state.llm.server.autostart())
        log.info("Audioer 后端已启动：设备 %s，数据目录 %s", state.engines.device, state.settings.data_dir)
        yield
        autostart.cancel()
        await state.tasks.stop()
        await state.store.shutdown()
        await state.llm.shutdown()
        state.engines.unload_all()

    app = FastAPI(title="Audioer Backend", version=__version__, lifespan=lifespan)
    # 渲染进程来自 file:// 或 Vite 开发服务器，与后端不同源。这里只负责跨域应答，能否访问由下面的令牌校验决定
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
    # 最后添加的中间件位于最外层：先拒绝非本机来源，再处理 CORS 等
    app.add_middleware(
        LocalOnlyMiddleware,
        extra_allowed=extra_allowed_clients,
        token=state.settings.token,
        allowed_origins=state.settings.allowed_origins,
    )

    @app.exception_handler(Exception)
    async def unhandled_error(request: Request, exc: Exception) -> JSONResponse:
        """未处理的异常：日志里记录完整堆栈，响应中返回异常类型与消息，前端异常详情可直接看到原因。"""
        log.error("接口异常：%s %s", request.method, request.url.path, exc_info=exc)
        return JSONResponse(status_code=500, content={"detail": f"后端内部错误：{type(exc).__name__}: {exc}"})

    # ------------------------------------------------------------ 健康检查

    @app.get("/v1/health")
    def health() -> dict:
        info: dict = {
            "status": "ok",
            "version": __version__,
            "device": state.engines.device,
            "pid": os.getpid(),
            "instance": state.settings.instance,
            "dataDir": str(state.settings.data_dir),
        }
        try:
            import torch

            if torch.cuda.is_available():
                free, total = torch.cuda.mem_get_info()
                info["gpu"] = {
                    "name": torch.cuda.get_device_name(0),
                    "vramFreeMB": free // 2**20,
                    "vramTotalMB": total // 2**20,
                }
        except Exception:  # noqa: BLE001
            pass
        info["loadedModels"] = state.engines.loaded_ids()
        def engine_state(e: str) -> str:
            reason = engine_unavailable_reason(e)
            if reason:
                return reason
            comp = components.manager().missing(e)
            return f"需安装 {comp.name} 运行组件（下载模型时自动安装）" if comp is not None else "ok"

        info["engines"] = {e: engine_state(e) for e in ("faster-whisper", "qwen3-asr", "hf-transformers", "llama.cpp")}
        return info

    # ------------------------------------------------------------ 媒体格式

    @app.get("/v1/media/formats")
    def media_formats() -> dict:
        """可添加的音视频格式（各格式处理器声明的扩展名与类别）。"""
        return {"formats": supported_formats()}

    # ------------------------------------------------------------ 模型

    @app.get("/v1/models")
    def list_models() -> list[dict]:
        return [m.dump() for m in state.store.list()]

    @app.post("/v1/models/{model_id}/download", status_code=202)
    async def download_model(
        model_id: str,
        source: str = "huggingface",
        threads: int = 8,
        github_proxy: str | None = None,
        pypi: str | None = None,
    ) -> None:
        """source：huggingface / hf-mirror / modelscope；github_proxy：翻译模型顺带安装推理程序时使用的 GitHub 代理前缀；
        pypi：模型依赖的运行组件（如 Qwen3-ASR）尚未安装、需先安装时使用的 PyPI 索引（默认官方源）。"""
        try:
            proxy = normalize_github_proxy(github_proxy)  # 先校验，避免下载已开始后才报错
            await state.store.download(model_id, source, threads, normalize_pypi_index(pypi))
        except KeyError:
            raise HTTPException(404, "未知模型")
        except (RuntimeError, ValueError) as exc:
            raise HTTPException(400, str(exc))
        # 下载翻译模型时一并安装推理程序（一条龙：下载完即可使用）
        entry = state.store.entry(model_id)
        if entry is not None and entry.kind == "llm" and state.llm.runtime.info().status in ("missing", "error"):
            await state.llm.runtime.install(proxy)

    @app.post("/v1/models/custom/inspect")
    async def inspect_custom_model(body: CustomModelSource, source: str = "huggingface") -> dict:
        """识别用户自己的语音识别模型（本地文件夹或仓库），返回格式、大小与建议的语言，供确认后添加。"""
        try:
            return (await state.store.inspect_custom(body.path, body.repo, source)).dump()
        except ValueError as exc:
            raise HTTPException(400, str(exc))

    @app.post("/v1/models/custom")
    async def add_custom_model(
        body: AddCustomModelRequest, source: str = "huggingface", threads: int = 8, pypi: str | None = None
    ) -> dict:
        """添加用户自己的语音识别模型，并自动开始下载 / 转换（需要时）。本地文件夹原地引用，不复制。

        同一文件夹或仓库重复添加时更新名称、语言等信息。查询参数的含义与下载接口相同。
        """
        try:
            index = normalize_pypi_index(pypi)
            info = await state.store.add_custom(
                body.path, body.repo, source, name=body.name, languages=body.languages, can_translate=body.can_translate
            )
            if info.unavailable_reason is None:  # 无法使用的原因（如开发环境缺少依赖）显示在模型卡片上
                await state.store.download(info.id, source, threads, index)
        except (RuntimeError, ValueError) as exc:
            raise HTTPException(400, str(exc))
        return state.store.info(info.id).dump()

    @app.post("/v1/models/remote/test")
    def test_remote_service(body: TestRemoteServiceRequest) -> dict:
        """测试外部语音识别服务：发送 1 秒静音，确认地址、模型名与 API Key 可用（同步函数，在线程池中执行）。"""
        from .engines.openai_engine import RemoteAsrEngine, RemoteAsrError

        try:
            base_url, model = remote.normalize_base_url(body.base_url), body.model.strip()
            # 没有填写 Key 时用该服务已保存的：按地址与模型查找，不会把 Key 发给另一个地址
            model_id = remote.model_id(base_url, model)
            key = body.api_key or state.secrets.get(remote.secret_name(model_id))
            return RemoteServiceStatus(timestamps=RemoteAsrEngine(model_id, base_url, model, lambda: key).check()).dump()
        except (ValueError, RemoteAsrError) as exc:
            raise HTTPException(400, str(exc))

    @app.post("/v1/models/remote")
    def add_remote_service(body: AddRemoteServiceRequest) -> dict:
        """添加外部语音识别服务（OpenAI 兼容接口），之后像其他模型一样选用。API Key 由主进程另行下发。"""
        try:
            return state.store.add_remote(
                body.base_url, body.model, name=body.name, languages=body.languages, live_partials=body.live_partials
            ).dump()
        except ValueError as exc:
            raise HTTPException(400, str(exc))

    @app.post("/v1/models/import-gguf")
    def import_gguf(body: ImportGgufRequest) -> dict:
        """导入本地 GGUF 文件作为翻译模型（原地引用，不复制），按文件名与元数据识别翻译档案。"""
        try:
            return state.store.import_gguf(body.path).dump()
        except ValueError as exc:
            raise HTTPException(400, str(exc))

    @app.get("/v1/models/{model_id}/manual")
    def manual_info(model_id: str) -> dict:
        """手动下载说明：仓库地址、目标目录、关键文件。"""
        try:
            return {"entries": state.store.manual_info(model_id)}
        except KeyError:
            raise HTTPException(404, "未知模型")

    @app.post("/v1/models/{model_id}/verify")
    def verify_model(model_id: str) -> dict:
        """校验手动放入目标目录的文件，完整则标记为已安装。"""
        try:
            return state.store.verify(model_id).dump()
        except KeyError:
            raise HTTPException(404, "未知模型")
        except ValueError as exc:
            raise HTTPException(400, str(exc))

    @app.post("/v1/models/{model_id}/import")
    def import_model(model_id: str, body: ImportModelRequest) -> dict:
        """登记用户自己的模型目录（不复制文件）。"""
        try:
            return state.store.import_dir(model_id, body.entry_id, body.path).dump()
        except KeyError:
            raise HTTPException(404, "未知模型")
        except ValueError as exc:
            raise HTTPException(400, str(exc))

    @app.post("/v1/models/{model_id}/cancel", status_code=204)
    async def cancel_download(model_id: str) -> None:
        await state.store.cancel(model_id)

    @app.delete("/v1/models/{model_id}", status_code=204)
    async def delete_model(model_id: str) -> None:
        entry = state.store.entry(model_id)
        if entry is None:
            raise HTTPException(404, "未知模型")
        await state.store.cancel(model_id)  # 正在下载 / 转换时先停止，否则子进程会继续写入被删除的目录
        try:
            if entry.kind == "llm":
                # 翻译模型：持服务锁停止正在运行的该模型后再删除，防止删除期间被翻译请求重新加载
                await state.llm.server.remove_model(model_id, lambda: state.store.delete(model_id))
            else:
                await asyncio.to_thread(state.store.delete, model_id)
        except KeyError:
            raise HTTPException(404, "未知模型")
        except ModelDeleteError as exc:
            raise HTTPException(409, str(exc))

    # ------------------------------------------------------------ 内置推理服务

    @app.get("/v1/llm")
    def llm_state() -> dict:
        return state.llm.state().dump()

    @app.post("/v1/llm/runtime/install", status_code=202)
    async def install_runtime(github_proxy: str | None = None) -> None:
        """下载并安装 llama.cpp 推理程序（后台进行，进度经 /v1/events 的 llm 事件推送）。

        github_proxy：GitHub 加速代理前缀（如 https://gh-proxy.com/），不传则直连 GitHub。
        """
        try:
            await state.llm.runtime.install(normalize_github_proxy(github_proxy))
        except (RuntimeError, ValueError) as exc:
            raise HTTPException(400, str(exc))

    @app.post("/v1/llm/runtime/cancel", status_code=204)
    async def cancel_runtime_install() -> None:
        await state.llm.runtime.cancel()

    @app.delete("/v1/llm/runtime", status_code=204)
    async def remove_runtime() -> None:
        try:
            await state.llm.remove_runtime()
        except RuntimeError as exc:
            raise HTTPException(409, str(exc))

    @app.post("/v1/llm/server/start", status_code=202)
    async def start_llm_server(body: StartLlmServerRequest) -> None:
        """以指定模型启动内置服务（加载在后台进行，状态经 llm 事件推送）。"""
        try:
            state.llm.server.check(body.model_id)
        except LlmServerError as exc:
            raise HTTPException(400, str(exc))
        task = asyncio.create_task(state.llm.server.start(body.model_id))
        # 事件循环只弱引用任务：保存引用直到完成。启动失败的原因已体现在服务状态中，这里只取走异常避免警告
        background.add(task)
        task.add_done_callback(background.discard)
        task.add_done_callback(lambda t: t.cancelled() or t.exception())

    @app.post("/v1/llm/server/stop", status_code=204)
    async def stop_llm_server() -> None:
        await state.llm.server.stop()

    @app.put("/v1/llm/server/config")
    async def update_llm_config(body: UpdateLlmConfigRequest) -> dict:
        """修改内置服务设置；运行中会用新设置重启。"""
        await state.llm.server.update_config(body.idle_seconds, body.expose, body.port)
        return state.llm.state().dump()

    # ------------------------------------------------------------ 文件任务

    def _task_or_404(task_id: str):
        try:
            return state.tasks.get(task_id)
        except KeyError:
            raise HTTPException(404, "任务不存在")

    @app.get("/v1/tasks")
    def list_tasks() -> list[dict]:
        return [t.dump() for t in state.tasks.list()]

    @app.post("/v1/tasks", status_code=201)
    def create_tasks(body: CreateTasksRequest) -> list[dict]:
        return [t.dump() for t in state.tasks.create(body.inputs, body.options, body.translator)]

    @app.post("/v1/tasks/import", status_code=201)
    def import_live(body: ImportLiveInput) -> dict:
        return state.tasks.import_live(body).dump()

    @app.post("/v1/tasks/{task_id}/cancel", status_code=204)
    def cancel_task(task_id: str) -> None:
        _task_or_404(task_id)
        state.tasks.cancel(task_id)

    @app.post("/v1/tasks/{task_id}/retry", status_code=204)
    def retry_task(task_id: str, body: RetryTaskRequest | None = None) -> None:
        """重新转写；请求体可带新的转写设置（只作用于该任务）。"""
        _task_or_404(task_id)
        try:
            state.tasks.retry(task_id, body.options if body else None, body.translator if body else None)
        except TaskBusyError as exc:
            raise HTTPException(409, str(exc))

    @app.patch("/v1/tasks/{task_id}")
    def update_task(task_id: str, body: UpdateTaskRequest) -> dict:
        _task_or_404(task_id)
        try:
            return state.tasks.rename(task_id, body.file_name).dump()
        except ValueError as exc:
            raise HTTPException(400, str(exc))

    @app.delete("/v1/tasks/{task_id}", status_code=204)
    def remove_task(task_id: str) -> None:
        state.tasks.remove(task_id)

    @app.put("/v1/tasks/{task_id}/segments", status_code=204)
    def save_segments(task_id: str, segments: list[Segment]) -> None:
        _task_or_404(task_id)
        try:
            state.tasks.save_segments(task_id, segments)
        except TaskBusyError as exc:
            raise HTTPException(409, str(exc))

    @app.post("/v1/tasks/{task_id}/translate", status_code=202)
    async def translate_task(task_id: str, body: TranslateTaskRequest) -> None:
        """翻译整个任务（覆盖已有译文），进度经 /v1/events 推送。异步接口：翻译协程运行在事件循环中。"""
        _task_or_404(task_id)
        try:
            translator = state.translator_factory(
                body.translator, lambda name: state.secrets.get(name), timeout=TRANSLATE_TIMEOUT
            )
        except TranslationError as exc:
            raise HTTPException(400, str(exc))
        try:
            state.tasks.start_translation(task_id, body.target, translator)
        except TaskBusyError as exc:
            await translator.aclose()
            raise HTTPException(409, str(exc))

    @app.post("/v1/tasks/{task_id}/translate/cancel", status_code=204)
    def cancel_translation(task_id: str) -> None:
        _task_or_404(task_id)
        state.tasks.cancel_translation(task_id)

    # ------------------------------------------------------------ 密钥

    @app.put("/v1/secrets", status_code=204)
    async def put_secrets(body: SecretsPayload) -> None:
        # 整体替换：主进程每次推送全部密钥，删除的密钥随之消失
        state.secrets = dict(body.secrets)
        if state.tasks.secrets_ready is not None:
            state.tasks.secrets_ready.set()

    # ------------------------------------------------------------ 推送

    @app.websocket("/v1/events")
    async def events(ws: WebSocket) -> None:
        await _accept(ws)
        try:
            async for event in state.hub.subscribe():
                await ws.send_json(event)
        except (WebSocketDisconnect, RuntimeError):
            pass

    # ------------------------------------------------------------ 实时会话

    @app.websocket("/v1/realtime")
    async def realtime(ws: WebSocket) -> None:
        await _accept(ws)
        send_lock = asyncio.Lock()

        async def send(msg: dict) -> None:
            async with send_lock:
                await ws.send_json(msg)

        session: LiveSession | None = None
        warmup: asyncio.Task | None = None  # 内置翻译模型的预加载
        # 当前翻译器及其配置：会话中途更新设置时配置没变就沿用（不重新创建、不重新加载模型）
        translator: Translator | None = None
        translator_cfg: TranslatorConfig | None = None

        def secret(name: str) -> str | None:
            # /v1/secrets 每次整体替换字典；按 state 现查才能在会话进行中换上新 Key
            return state.secrets.get(name)

        def prepare_translator(translation: LiveTranslation, requested: TranslatorConfig | None) -> str | None:
            """按翻译设置准备 translator（开启翻译且用内置模型时立即开始加载模型）。配置有误时返回原因。

            关闭翻译时保留现有翻译器，重新打开且配置不变时直接沿用。
            """
            nonlocal warmup, translator, translator_cfg
            if not translation.enabled:
                return None
            cfg = requested or TranslatorConfig(engine=translation.engine)
            if translator is not None and cfg == translator_cfg:
                return None
            if warmup is not None and not warmup.done() and _builtin_model(cfg) != _builtin_model(translator_cfg):
                warmup.cancel()  # 换了翻译模型或不再用内置模型：中止上一个模型的加载
                warmup = None
            translator, translator_cfg = None, cfg
            try:
                # 实时会话允许先缺 Key：主进程可能尚未下发；之后补上下发，后面的句子即可翻译
                translator = state.translator_factory(cfg, secret, defer_missing_key=True)
            except TranslationError as exc:
                return str(exc)
            if isinstance(translator, BuiltinTranslator) and (warmup is None or warmup.done()):
                # 一开启翻译就加载翻译模型，第一句话说完时模型已就绪
                warmup = asyncio.create_task(translator.warmup())
            return missing_key_reason(cfg, secret)

        try:
            try:
                first = _live_message.validate_python(await ws.receive_json())
            except ValidationError as exc:
                await send({"type": "error", "message": f"首条消息必须是 start：{exc.errors()[0]['msg']}"})
                await ws.close()
                return
            if not isinstance(first, LiveStart):
                await ws.close()
                return
            cfg = first.config

            translation_error = prepare_translator(cfg.translation, cfg.translator)
            session = LiveSession(cfg, state.engines, send, vad=state.vad_factory(), translator=translator)
            if not await session.start():
                await ws.close()
                return
            if translation_error:
                # 翻译配置有误不阻止转写，只提示。要在 ready 之后发送：之前的 error 会被前端当作启动失败
                await send({"type": "error", "message": f"翻译未启用：{translation_error}"})

            while True:
                msg = await ws.receive()
                if msg["type"] == "websocket.disconnect":
                    raise WebSocketDisconnect()
                if msg.get("bytes") is not None:
                    await session.feed(msg["bytes"])
                elif msg.get("text") is not None:
                    try:
                        parsed = _live_message.validate_json(msg["text"])
                    except ValidationError as exc:
                        await send({"type": "error", "message": f"无法识别的消息：{exc.errors()[0]['msg']}"})
                        continue
                    if parsed.type == "stop":
                        await session.stop()
                        session = None
                        await ws.close()
                        return
                    if parsed.type == "update-translation":
                        # 会话中途切换翻译开关 / 目标语言 / 翻译服务：之后定稿的句子按新设置翻译
                        translation_error = prepare_translator(parsed.translation, parsed.translator)
                        session.set_translation(parsed.translation, translator)
                        if translation_error:
                            await send({"type": "error", "message": f"翻译未启用：{translation_error}"})
        except WebSocketDisconnect:
            pass
        except NoModelError as exc:
            await send({"type": "error", "message": str(exc)})
        finally:
            if session is not None:
                await session.abort()
            if warmup is not None and not warmup.done():
                warmup.cancel()

    return app


async def _accept(ws: WebSocket) -> None:
    """接受连接。客户端以子协议携带令牌时必须选用其中一个，否则浏览器会断开（不回传令牌本身）。"""
    await ws.accept(subprotocol=WS_PROTOCOL if WS_PROTOCOL in ws.scope.get("subprotocols", []) else None)


def _builtin_model(cfg: TranslatorConfig | None) -> str | None:
    """配置使用的内置翻译模型（不是内置引擎时为 None）。"""
    return cfg.model_id if cfg is not None and cfg.engine == "builtin" else None
