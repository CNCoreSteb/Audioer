import type { ApiEvent, CustomModelInfo, CustomModelOptions, CustomModelSource, LlmServerConfig, LlmState, ModelInfo, RemoteServiceOptions, Segment, Task, TranscriptionOptions } from '@shared/types'
import type { MediaKind } from '@shared/media'
import type { LiveConfig, LiveEvent, LiveSegment, LiveTranslationSettings, TargetLanguage, TranslatorConfig } from '@shared/realtime'

export interface ManualEntry {
  id: string
  name: string
  repo: string
  pageUrl: string
  mirrorUrl: string
  /** 魔搭 ModelScope 上的页面；魔搭没有该模型时为 null */
  modelscopeUrl?: string | null
  /** 文件应放入的目录 */
  dir: string
  requiredFiles: string[]
  installed: boolean
  /** 手动导入时登记的外部目录 */
  linkedPath?: string | null
  sizeMB: number
}

export interface NewTaskInput {
  filePath: string
  fileName: string
  kind: 'audio' | 'video'
  duration?: number
}

/** A running real-time session. Audio goes in as PCM16 mono 16 kHz chunks; events come back via the callback. */
export interface LiveSession {
  sendAudio(pcm: Int16Array): void
  /** 会话进行中更新翻译设置（开关、目标语言、翻译服务），只影响之后定稿的句子 */
  updateTranslation(settings: LiveTranslationSettings): void
  /** Flushes pending audio; resolves after the backend has sent its last final segment. */
  stop(): Promise<void>
}

export interface TranslateTaskInput {
  target: TargetLanguage
  /** 非敏感的翻译服务配置；API Key 由主进程单独同步给后端 */
  translator: TranslatorConfig
}

export interface ImportLiveInput {
  /** Recording of the session, if one was made */
  filePath?: string
  fileName: string
  duration: number
  language?: LiveConfig['language']
  segments: LiveSegment[]
}

/**
 * Everything the UI needs from the transcription backend.
 * `MockApi` implements it in-browser today; `HttpApi` (FastAPI + WebSocket) will replace it.
 */
export interface AudioerApi {
  /** offline：桌面版后端尚未就绪；mock：浏览器调试时的演示数据；http：真实后端 */
  readonly mode: 'mock' | 'http' | 'offline'

  listModels(): Promise<ModelInfo[]>
  downloadModel(id: string): Promise<void>
  cancelDownload(id: string): Promise<void>
  deleteModel(id: string): Promise<void>

  listTasks(): Promise<Task[]>
  /** translator：当前设置中的翻译服务，转写完成后自动翻译（options.translateTo）时使用（见 autoTranslator） */
  createTasks(inputs: NewTaskInput[], options: TranscriptionOptions, translator?: TranslatorConfig): Promise<Task[]>
  cancelTask(id: string): Promise<void>
  /**
   * 重新转写（成功时替换现有结果与译文，失败或取消时恢复原结果）；传入 options 时先更新该任务自己的设置，
   * 排队中的任务只更新设置。传入 translator 时替换自动翻译使用的翻译服务
   */
  retryTask(id: string, options?: TranscriptionOptions, translator?: TranslatorConfig): Promise<void>
  /** 修改任务显示名称（不改动原始文件） */
  renameTask(id: string, fileName: string): Promise<void>
  removeTask(id: string): Promise<void>
  /** 翻译中保存会被拒绝（后端返回 409） */
  saveSegments(id: string, segments: Segment[]): Promise<void>
  /** 翻译整份字幕（覆盖已有译文）；进度经 subscribe 的任务事件推送 */
  translateTask(id: string, input: TranslateTaskInput): Promise<void>
  /** 取消翻译，已翻译的句子保留 */
  cancelTranslation(id: string): Promise<void>
  /** Turns a finished live session into a regular (done) task so it can be edited and exported. */
  importLiveSession(input: ImportLiveInput): Promise<Task>

  startLive(config: LiveConfig, onEvent: (e: LiveEvent) => void): Promise<LiveSession>

  /** 后端格式处理器声明的可添加格式（合并进 shared/media 的注册表） */
  listMediaFormats(): Promise<Array<{ ext: string; kind: MediaKind }>>

  /** 让后端拿到最新的翻译 API Key（由 Electron 主进程转交）；演示模式下为空操作 */
  syncSecrets(): Promise<void>

  /** 手动下载说明（每个条目：仓库页面、目标目录、关键文件） */
  manualInfo(modelId: string): Promise<ManualEntry[]>
  /** 校验手动放入目标目录的文件，完整则标记为已安装；不完整时抛出缺失说明 */
  verifyModel(modelId: string): Promise<ModelInfo>
  /** 登记用户自己的模型目录（不复制文件）；entryId 可以是模型或其辅助模型 */
  importModel(modelId: string, entryId: string, path: string): Promise<ModelInfo>

  /** 识别用户自己的语音识别模型（不做改动）；不支持或文件不全时抛出原因 */
  inspectCustomModel(source: CustomModelSource): Promise<CustomModelInfo>
  /** 添加用户自己的语音识别模型，需要时自动开始下载 / 转换；同一来源重复添加时更新名称、语言等信息 */
  addCustomModel(source: CustomModelSource, options: CustomModelOptions): Promise<ModelInfo>
  /**
   * 测试外部语音识别服务（发送 1 秒静音），无法使用时抛出原因。apiKey 为刚填写、尚未保存的 Key，不传则用已保存的。
   * timestamps：服务是否返回时间戳，没有时字幕时间按字数估算
   */
  testRemoteService(service: { baseUrl: string; model: string; apiKey?: string }): Promise<{ timestamps: boolean }>
  /** 添加外部语音识别服务；同一地址的同一模型重复添加时更新名称、语言等信息 */
  addRemoteService(service: RemoteServiceOptions): Promise<ModelInfo>

  // ---------- 内置推理服务（翻译大模型） ----------

  /** 导入本地 GGUF 翻译模型（原地引用，不复制）；不是 GGUF 或无法读取时抛出原因 */
  importGguf(path: string): Promise<ModelInfo>
  getLlmState(): Promise<LlmState>
  /** 安装 llama.cpp 推理程序（后台进行，进度经 subscribe 的 llm 事件推送） */
  installLlmRuntime(): Promise<void>
  cancelLlmRuntime(): Promise<void>
  removeLlmRuntime(): Promise<void>
  /** 以指定模型启动内置服务（加载在后台进行）；模型或推理程序不可用时立即抛出原因 */
  startLlmServer(modelId: string): Promise<void>
  stopLlmServer(): Promise<void>
  /** 修改服务设置；运行中会用新设置重启 */
  updateLlmConfig(patch: Partial<LlmServerConfig>): Promise<LlmState>

  /** 释放资源（切换后端时调用） */
  dispose?(): void

  /** Push channel for task progress and model download updates. Returns an unsubscribe fn. */
  subscribe(listener: (event: ApiEvent) => void): () => void
  /** /v1/events 断开后重新连上时通知（首次连接不通知）；离线 / 演示实现没有 */
  onReconnected?(listener: () => void): () => void
}
