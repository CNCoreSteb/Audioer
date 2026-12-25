"""前后端数据契约。

与前端 `app/src/shared/types.ts`、`app/src/shared/realtime.ts` 一一对应：
Python 侧使用 snake_case 字段，JSON 序列化时通过别名输出 camelCase。
修改任意一侧时必须同步修改另一侧。
"""

from __future__ import annotations

from typing import Annotated, Literal, Union

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

# 用户自己添加的模型 / 外部服务的名称长度上限
MODEL_NAME_MAX = 100

LanguageCode = Literal["auto", "zh", "en", "ja"]
TargetLanguage = Literal["zh", "en", "ja"]
EngineId = Literal["faster-whisper", "qwen3-asr", "hf-transformers", "llama.cpp", "openai-api"]
ModelStatus = Literal["available", "downloading", "installed"]
ModelKind = Literal["asr", "llm"]
ProfileId = Literal["generic", "index-translate"]
TaskStatus = Literal["queued", "preparing", "transcribing", "aligning", "done", "failed", "cancelled"]


class CamelModel(BaseModel):
    """所有对外模型的基类：接收 camelCase 或 snake_case，输出 camelCase。"""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    def dump(self) -> dict:
        """按前端约定序列化（camelCase、去掉 None）。"""
        return self.model_dump(by_alias=True, exclude_none=True, mode="json")


# ---------------------------------------------------------------- 模型


class ComponentRef(CamelModel):
    """模型依赖、尚未安装的运行组件（见 components.py）：下载模型时自动安装。"""

    id: str
    name: str
    size_mb: float = Field(alias="sizeMB")  # 下载量（约）


class RemoteServiceRef(CamelModel):
    """外部语音识别服务（OpenAI 兼容接口）。API Key 不在其中，由主进程经 /v1/secrets 单独下发。"""

    base_url: str
    model: str
    # 实时转写时边说边出中间结果：每说半秒左右发送一次请求，按请求计费的服务建议关闭
    live_partials: bool = True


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
    # 下载中的阶段：component = 正在安装运行组件（download_progress 为组件进度），files = 正在下载模型文件，
    # convert = 正在转换格式（没有进度）
    download_phase: Literal["component", "files", "convert"] | None = None
    # 上一次下载失败的原因（重新下载时清除）
    download_error: str | None = None
    # 引擎依赖缺失等原因导致不可用时的说明（前端可显示）
    unavailable_reason: str | None = None
    # 依赖的运行组件尚未安装（可在应用内安装）：未下载的模型下载时一并安装；已下载的模型需点“安装运行组件”
    needs_component: ComponentRef | None = None
    # asr：语音识别；llm：翻译大模型（内置 llama-server 运行）
    kind: ModelKind = "asr"
    # 翻译档案（kind="llm"）：选用该模型时自动套用的提示词格式与参数
    profile: ProfileId | None = None
    # 量化方式（GGUF），如 Q4_K_M
    quant: str | None = None
    # 能否直接把语音译为英文（Whisper 的 translate 任务）
    can_translate: bool = False
    # 用户自己添加的模型（不在精选目录中）；file_path 为本地 GGUF 文件或模型文件夹，从仓库下载的没有
    imported: bool | None = None
    file_path: str | None = None
    # 原版 Whisper 尚未转换为 faster-whisper 格式（“下载”时自动转换）
    needs_conversion: bool | None = None
    # 外部语音识别服务（engine="openai-api"）：没有本地文件，大小与显存为 0
    remote: RemoteServiceRef | None = None


class ImportModelRequest(CamelModel):
    """手动导入：把用户目录登记为某个模型（或其辅助模型）。"""

    entry_id: str
    path: str


class CustomModelSource(CamelModel):
    """用户自己的语音识别模型的来源：本地文件夹或仓库（“作者/名称”或模型页面网址），二选一。"""

    path: str | None = None
    repo: str | None = None


class AddCustomModelRequest(CustomModelSource):
    name: str = Field(default="", max_length=MODEL_NAME_MAX)
    languages: list[TargetLanguage] = Field(min_length=1)
    can_translate: bool = False


class CustomModelInfo(CamelModel):
    """识别结果：供用户确认；名称、语言、能否译为英文是建议值，可修改。"""

    format: Literal["ct2", "whisper", "qwen3-asr"]
    engine: EngineId
    name: str
    languages: list[TargetLanguage]
    can_translate: bool
    size_mb: float = Field(alias="sizeMB")
    # 还需要下载的对齐器大小（Qwen3-ASR，已安装时为空）
    aligner_mb: float | None = Field(default=None, alias="alignerMB")
    # 需要先安装的运行组件
    needs_component: ComponentRef | None = None


class TestRemoteServiceRequest(CamelModel):
    """测试外部语音识别服务。api_key 为刚填写、尚未保存的 Key；不传时使用该服务已保存的 Key。"""

    base_url: str
    model: str
    api_key: str | None = None


class RemoteServiceStatus(CamelModel):
    # 服务是否返回时间戳；没有时字幕时间按字数估算
    timestamps: bool


class AddRemoteServiceRequest(CamelModel):
    base_url: str = Field(max_length=500)
    model: str = Field(max_length=200)
    name: str = Field(default="", max_length=MODEL_NAME_MAX)
    languages: list[TargetLanguage] = Field(min_length=1)
    live_partials: bool = True


class ImportGgufRequest(CamelModel):
    """导入本地 GGUF 文件作为翻译模型（原地引用，不复制）。"""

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
    # 转写完成后用翻译服务把字幕翻译为该语言（None 不翻译）。原文已是该语言时跳过；
    # task="translate"（Whisper 直接输出英文）时忽略
    translate_to: TargetLanguage | None = None


class MediaInfo(CamelModel):
    kind: Literal["audio", "video"]
    duration: float | None = None


class TaskTranslation(CamelModel):
    """文件任务的整份翻译进度（逐句翻译，译文写入各 Segment.translation）。"""

    status: Literal["running", "done", "failed", "cancelled"]
    target: TargetLanguage
    progress: float = 0.0
    error: str | None = None


class TaskRestored(CamelModel):
    """重新转写失败或取消后恢复了原有内容；error 为转写失败原因。"""

    reason: Literal["cancelled", "failed"]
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
    # 重新转写失败或取消后恢复了原有内容；下一次重新转写、编辑或开始翻译时清除
    restored: TaskRestored | None = None
    # 自动翻译（options.translate_to）使用的翻译服务：加入队列 / 重新转写时由前端传入当时设置中的
    # 翻译服务（不含 API Key，Key 由主进程单独同步给后端）
    translator: TranslatorConfig | None = None


class NewTaskInput(CamelModel):
    file_path: str
    file_name: str
    kind: Literal["audio", "video"]
    duration: float | None = None


class CreateTasksRequest(CamelModel):
    inputs: list[NewTaskInput]
    options: TranscriptionOptions
    # 当前设置中的翻译服务，供转写完成后自动翻译（options.translate_to）使用
    translator: TranslatorConfig | None = None


class RetryTaskRequest(CamelModel):
    """重新转写。带 options 时先更新该任务自己的转写设置（排队中的任务只更新设置）。"""

    options: TranscriptionOptions | None = None
    # 当前设置中的翻译服务（自动翻译用），带上时替换任务原来记下的
    translator: TranslatorConfig | None = None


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


class ModelRemovedEvent(CamelModel):
    """导入的模型被移除（精选模型删除后仍在列表中，走 ModelEvent）。"""

    type: Literal["model-removed"] = "model-removed"
    id: str


# ---------------------------------------------------------------- 内置推理服务（/v1/llm）


class LlmRuntimeInfo(CamelModel):
    """llama.cpp 推理程序的安装状态。"""

    status: Literal["unsupported", "missing", "installing", "installed", "error"]
    version: str
    # 安装包大小（下载量）
    size_mb: float = Field(alias="sizeMB")
    progress: float | None = None
    error: str | None = None
    # 不支持当前平台等原因
    unavailable_reason: str | None = None
    # 随应用预装（exe 旁的 llama.cpp/），不可卸载
    bundled: bool | None = None
    # 当前版本未安装、但装过旧版本（应用升级改了推理程序版本）：前端据此自动安装新版本
    previous_version: str | None = None


class LlmServerConfig(CamelModel):
    """内置服务设置（持久化于数据目录 llm.json）。"""

    # 空闲多久后休眠（释放显存，下次请求自动重新加载）；0 表示不休眠
    idle_seconds: int = Field(default=600, ge=0, le=86400)
    # 允许其他程序使用：固定端口 + 固定 API Key（仍只监听本机回环地址）
    expose: bool = False
    port: int = Field(default=8766, ge=1024, le=65535)


class LowVram(CamelModel):
    """启动翻译模型时空闲显存不足：部分层留在 CPU 上运行，翻译会变慢。"""

    need_mb: int = Field(alias="needMB")  # 全部放进显存约需的空闲显存（含 llama.cpp 留出的余量）
    free_mb: int = Field(alias="freeMB")  # 启动时的空闲显存


class LlmServerInfo(CamelModel):
    status: Literal["stopped", "starting", "running", "error"]
    model_id: str | None = None
    error: str | None = None
    # 加载中 / 运行中且启动时空闲显存不足（界面提示翻译会变慢）
    low_vram: LowVram | None = None
    config: LlmServerConfig
    # 仅在允许其他程序使用时返回（供界面显示与复制）
    base_url: str | None = None
    api_key: str | None = None


class LlmState(CamelModel):
    runtime: LlmRuntimeInfo
    server: LlmServerInfo


class LlmEvent(CamelModel):
    type: Literal["llm"] = "llm"
    state: LlmState


class StartLlmServerRequest(CamelModel):
    model_id: str


class UpdateLlmConfigRequest(CamelModel):
    idle_seconds: int | None = Field(default=None, ge=0, le=86400)
    expose: bool | None = None
    port: int | None = Field(default=None, ge=1024, le=65535)


ApiEvent = Union[TaskEvent, TaskRemovedEvent, ModelEvent, ModelRemovedEvent, LlmEvent]


# ---------------------------------------------------------------- 实时（/v1/realtime）


TranslationEngine = Literal["builtin", "local", "cloud"]


class GlossaryEntry(CamelModel):
    """术语：原文中出现 source 时固定译为 target。"""

    source: str
    target: str


class TranslatorConfig(CamelModel):
    """翻译服务的非敏感配置；API Key 由 Electron 主进程经 /v1/secrets 单独下发。

    engine：builtin = 内置 llama-server（model_id 为翻译模型 id）；local = 外部 OpenAI 兼容服务；cloud = 云端。
    profile：翻译档案；auto 时内置模型用其绑定的档案，外部服务按模型名识别。
    """

    engine: TranslationEngine = "local"
    provider: Literal["openai-compatible", "deepl"] = "openai-compatible"
    base_url: str = "http://127.0.0.1:11434/v1"
    model: str = "qwen3:8b"
    model_id: str = ""
    profile: Literal["auto", "generic", "index-translate"] = "auto"
    glossary: list[GlossaryEntry] = []


class TranslateTaskRequest(CamelModel):
    """翻译整个文件任务（覆盖已有译文）。"""

    target: TargetLanguage
    translator: TranslatorConfig


class LiveTranslation(CamelModel):
    enabled: bool = False
    target: TargetLanguage = "zh"
    engine: TranslationEngine = "local"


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


class LiveUpdateTranslation(CamelModel):
    """会话进行中更新翻译设置（开关、目标语言、翻译服务）：只影响之后定稿的句子。"""

    type: Literal["update-translation"]
    translation: LiveTranslation
    translator: TranslatorConfig | None = None


LiveClientMessage = Annotated[Union[LiveStart, LiveStop, LiveUpdateTranslation], Field(discriminator="type")]


class SecretsPayload(CamelModel):
    """Electron 主进程推送的密钥（只保存在后端内存中）。"""

    secrets: dict[str, str]
