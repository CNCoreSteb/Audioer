"""HTTP / WebSocket 接口。

REST:
    GET    /v1/health
    GET    /v1/models                    POST /v1/models/{id}/download?source=   DELETE /v1/models/{id}
    POST   /v1/models/{id}/cancel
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
from .media import supported_formats
from .models.store import ModelStore
from .net import LocalOnlyMiddleware
from .schemas import (
    CreateTasksRequest,
    ImportLiveInput,
    ImportModelRequest,
    LiveClientMessage,
    LiveStart,
    ModelEvent,
    RetryTaskRequest,
    Segment,
    SecretsPayload,
    TranslateTaskRequest,
    UpdateTaskRequest,
)
from .tasks import TRANSLATE_TIMEOUT, TaskBusyError, TaskManager
from .translate import TranslationError, create_translator

log = logging.getLogger(__name__)

_live_message = TypeAdapter(LiveClientMessage)


@dataclass
class AppState:
    settings: Settings
    hub: EventHub
    store: ModelStore
    engines: EngineManager
    tasks: TaskManager
    secrets: dict[str, str] = field(default_factory=dict)
    # 实时会话使用的 VAD 工厂（测试时替换为假实现）
    vad_factory: Callable = None  # type: ignore[assignment]
    # 文件任务翻译使用的翻译器工厂（测试时替换为假实现）
    translator_factory: Callable = create_translator


def build_state(settings: Settings, hub: EventHub | None = None, engine_loader=None, vad_factory=None, **task_kwargs) -> AppState:
    hub = hub or EventHub()
    device = resolve_device(settings.device)
    engines_ref: dict[str, EngineManager] = {}

    store = ModelStore(
        settings.models_dir,
        publish=lambda info: hub.publish(ModelEvent(model=info).dump()),
        engine_unavailable_reason=engine_unavailable_reason,
        before_delete=lambda mid: engines_ref["e"].unload(mid) if "e" in engines_ref else None,
    )
    engines = EngineManager(store, device, settings.max_loaded_models, loader=engine_loader)
    engines_ref["e"] = engines
    tasks = TaskManager(settings.tasks_file, engines, hub.publish, **task_kwargs)
    if vad_factory is None:
        from .vad import StreamingVad

        vad_factory = StreamingVad
    return AppState(settings=settings, hub=hub, store=store, engines=engines, tasks=tasks, vad_factory=vad_factory)


def create_app(state: AppState, extra_allowed_clients: frozenset[str] = frozenset()) -> FastAPI:
    """extra_allowed_clients：除本机外额外放行的连接来源，仅测试使用。"""
    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        state.hub.bind(asyncio.get_running_loop())
        state.tasks.start()
        log.info("Audioer 后端已启动：设备 %s，数据目录 %s", state.engines.device, state.settings.data_dir)
        yield
        await state.tasks.stop()
        await state.store.shutdown()
        state.engines.unload_all()

    app = FastAPI(title="Audioer Backend", version=__version__, lifespan=lifespan)
    # 渲染进程来自 file:// 或 Vite 开发服务器；后端只监听回环地址
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
    # 最后添加的中间件位于最外层：先拒绝非本机来源，再处理 CORS 等
    app.add_middleware(LocalOnlyMiddleware, extra_allowed=extra_allowed_clients)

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
        info["engines"] = {
            e: engine_unavailable_reason(e) or "ok" for e in ("faster-whisper", "qwen3-asr", "hf-transformers")
        }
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
    async def download_model(model_id: str, source: str = "huggingface", threads: int = 8) -> None:
        try:
            await state.store.download(model_id, source, threads)
        except KeyError:
            raise HTTPException(404, "未知模型")
        except (RuntimeError, ValueError) as exc:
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
    def delete_model(model_id: str) -> None:
        try:
            state.store.delete(model_id)
        except KeyError:
            raise HTTPException(404, "未知模型")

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
        return [t.dump() for t in state.tasks.create(body.inputs, body.options)]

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
            state.tasks.retry(task_id, body.options if body else None)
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
            translator = state.translator_factory(body.translator, state.secrets, timeout=TRANSLATE_TIMEOUT)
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
    def put_secrets(body: SecretsPayload) -> None:
        # 整体替换：主进程每次推送全部密钥，删除的密钥随之消失
        state.secrets = dict(body.secrets)

    # ------------------------------------------------------------ 推送

    @app.websocket("/v1/events")
    async def events(ws: WebSocket) -> None:
        await ws.accept()
        try:
            async for event in state.hub.subscribe():
                await ws.send_json(event)
        except (WebSocketDisconnect, RuntimeError):
            pass

    # ------------------------------------------------------------ 实时会话

    @app.websocket("/v1/realtime")
    async def realtime(ws: WebSocket) -> None:
        await ws.accept()
        send_lock = asyncio.Lock()

        async def send(msg: dict) -> None:
            async with send_lock:
                await ws.send_json(msg)

        session: LiveSession | None = None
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

            translator = None
            if cfg.translation.enabled:
                try:
                    translator = create_translator(cfg.translator or _default_translator(cfg), state.secrets)
                except TranslationError as exc:
                    # 翻译配置有误不阻止转写，只提示
                    await send({"type": "error", "message": f"翻译未启用：{exc}"})

            session = LiveSession(cfg, state.engines, send, vad=state.vad_factory(), translator=translator)
            if not await session.start():
                await ws.close()
                return

            while True:
                msg = await ws.receive()
                if msg["type"] == "websocket.disconnect":
                    raise WebSocketDisconnect()
                if msg.get("bytes") is not None:
                    await session.feed(msg["bytes"])
                elif msg.get("text") is not None:
                    parsed = _live_message.validate_json(msg["text"])
                    if parsed.type == "stop":
                        await session.stop()
                        session = None
                        await ws.close()
                        return
        except WebSocketDisconnect:
            pass
        except NoModelError as exc:
            await send({"type": "error", "message": str(exc)})
        finally:
            if session is not None:
                await session.abort()

    return app


def _default_translator(cfg):
    from .schemas import TranslatorConfig

    return TranslatorConfig(engine=cfg.translation.engine)
