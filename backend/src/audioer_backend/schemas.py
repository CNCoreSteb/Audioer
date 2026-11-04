"""前后端数据契约。

与前端 `app/src/shared/types.ts`、`app/src/shared/realtime.ts` 一一对应：
Python 侧使用 snake_case 字段，JSON 序列化时通过别名输出 camelCase。
修改任意一侧时必须同步修改另一侧。
"""

from __future__ import annotations

from typing import Annotated, Literal, Union

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

LanguageCode = Literal["auto", "zh", "en", "ja"]
TargetLanguage = Literal["zh", "en", "ja"]
EngineId = Literal["faster-whisper", "qwen3-asr", "hf-transformers"]
ModelStatus = Literal["available", "downloading", "installed"]
TaskStatus = Literal["queued", "preparing", "transcribing", "aligning", "done", "failed", "cancelled"]


class CamelModel(BaseModel):
    """所有对外模型的基类：接收 camelCase 或 snake_case，输出 camelCase。"""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    def dump(self) -> dict:
        """按前端约定序列化（camelCase、去掉 None）。"""
        return self.model_dump(by_alias=True, exclude_none=True, mode="json")


# ---------------------------------------------------------------- 模型


class ModelInfo(CamelModel):
    id: str
    name: str
    engine: EngineId
    repo: str
    languages: list[TargetLanguage]
    recommended_for: list[TargetLanguage]
    size_mb: float = Field(alias="sizeMB")
    vram_mb: float = Field(alias="vramMB")
    speed: int
    accuracy: int
    status: ModelStatus
    download_progress: float | None = None
    # 上一次下载失败的原因（重新下载时清除）
    download_error: str | None = None
    # 引擎依赖缺失等原因导致不可用时的说明（前端可显示）
    unavailable_reason: str | None = None


class ImportModelRequest(CamelModel):
    """手动导入：把用户目录登记为某个模型（或其辅助模型）。"""

    entry_id: str
    path: str


# ---------------------------------------------------------------- 转写结果


class Word(CamelModel):
    start: float
    end: float
    text: str
    probability: float | None = None


class Segment(CamelModel):
    id: str
    start: float
    end: float
    text: str
    words: list[Word] | None = None
    confidence: float | None = None
    speaker: str | None = None
    translation: str | None = None


# ---------------------------------------------------------------- 文件转写任务


class TranscriptionOptions(CamelModel):
    model_id: str = "auto"
    language: LanguageCode = "auto"
    task: Literal["transcribe", "translate"] = "transcribe"
    word_timestamps: bool = True
    vad: bool = True
    prompt: str = ""


class MediaInfo(CamelModel):
    kind: Literal["audio", "video"]
    duration: float | None = None


class TaskTranslation(CamelModel):
    """文件任务的整份翻译进度（逐句翻译，译文写入各 Segment.translation）。"""

    status: Literal["running", "done", "failed", "cancelled"]
    target: TargetLanguage
    progress: float = 0.0
    error: str | None = None


class Task(CamelModel):
    id: str
    file_path: str
    file_name: str
    media: MediaInfo
    status: TaskStatus
    progress: float = 0.0
    speed: float | None = None
    error: str | None = None
    # 处理中的任务已请求取消、正在等推理线程停下（界面显示“正在取消…”）；结束后清除
    cancel_requested: bool | None = None
    options: TranscriptionOptions
    resolved_model_id: str | None = None
    detected_language: TargetLanguage | None = None
    segments: list[Segment] = []
    created_at: int
    finished_at: int | None = None
    # 未翻译过时为空；实时会话导入的任务译文直接带在片段里，这里也为空
    translation: TaskTranslation | None = None


class NewTaskInput(CamelModel):
    file_path: str
    file_name: str
    kind: Literal["audio", "video"]
    duration: float | None = None


class CreateTasksRequest(CamelModel):
    inputs: list[NewTaskInput]
    options: TranscriptionOptions


class RetryTaskRequest(CamelModel):
    """重新转写。带 options 时先更新该任务自己的转写设置（排队中的任务只更新设置）。"""

    options: TranscriptionOptions | None = None


class UpdateTaskRequest(CamelModel):
    """修改任务属性：目前只有显示名称（不改动原始文件）。"""

    file_name: str = Field(min_length=1, max_length=255)


class LiveSegment(CamelModel):
    id: str
    start: float
    end: float
    text: str
    language: TargetLanguage | None = None
    translation: str | None = None
    source: Literal["system", "mic"] | None = None


class ImportLiveInput(CamelModel):
    file_path: str | None = None
    file_name: str
    duration: float
    language: LanguageCode | None = None
    segments: list[LiveSegment]


# ---------------------------------------------------------------- 推送事件（/v1/events）


class TaskEvent(CamelModel):
    type: Literal["task"] = "task"
    task: Task


class TaskRemovedEvent(CamelModel):
    type: Literal["task-removed"] = "task-removed"
    id: str


class ModelEvent(CamelModel):
    type: Literal["model"] = "model"
    model: ModelInfo


ApiEvent = Union[TaskEvent, TaskRemovedEvent, ModelEvent]


# ---------------------------------------------------------------- 实时（/v1/realtime）


class TranslatorConfig(CamelModel):
    """翻译服务的非敏感配置；API Key 由 Electron 主进程经 /v1/secrets 单独下发。"""

    engine: Literal["local", "cloud"] = "local"
    provider: Literal["openai-compatible", "deepl"] = "openai-compatible"
    base_url: str = "http://127.0.0.1:11434/v1"
    model: str = "qwen3:8b"


class TranslateTaskRequest(CamelModel):
    """翻译整个文件任务（覆盖已有译文）。"""

    target: TargetLanguage
    translator: TranslatorConfig


class LiveTranslation(CamelModel):
    enabled: bool = False
    target: TargetLanguage = "zh"
    engine: Literal["local", "cloud"] = "local"


class LiveConfig(CamelModel):
    language: LanguageCode = "auto"
    model_id: str = "auto"
    endpoint_ms: int = 600
    prompt: str = ""
    translation: LiveTranslation = LiveTranslation()
    translator: TranslatorConfig | None = None


class LiveStart(CamelModel):
    type: Literal["start"]
    config: LiveConfig


class LiveStop(CamelModel):
    type: Literal["stop"]


LiveClientMessage = Annotated[Union[LiveStart, LiveStop], Field(discriminator="type")]


class SecretsPayload(CamelModel):
    """Electron 主进程推送的密钥（只保存在后端内存中）。"""

    secrets: dict[str, str]
