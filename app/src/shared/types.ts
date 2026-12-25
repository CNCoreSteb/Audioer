/**
 * Data contract shared by the renderer and (later) the Python backend.
 * Keep field names snake-free and JSON-serialisable; the FastAPI side mirrors these models.
 */

import type { MediaKind } from './media'
import type { TargetLanguage, TranslatorConfig } from './realtime'

export type LanguageCode = 'auto' | 'zh' | 'en' | 'ja'
export type EngineId = 'faster-whisper' | 'qwen3-asr' | 'hf-transformers' | 'llama.cpp' | 'openai-api'

export type ModelStatus = 'available' | 'downloading' | 'installed'
/** asr：语音识别模型；llm：翻译大模型（由内置 llama-server 运行） */
export type ModelKind = 'asr' | 'llm'
/** 翻译档案：针对特定翻译模型的提示词格式与参数（选用对应模型时自动套用） */
export type TranslationProfileId = 'generic' | 'index-translate'

export interface ModelInfo {
  id: string
  name: string
  engine: EngineId
  /** Hugging Face / ModelScope repository id */
  repo: string
  languages: Exclude<LanguageCode, 'auto'>[]
  /** Languages this model is the default pick for */
  recommendedFor: Exclude<LanguageCode, 'auto'>[]
  sizeMB: number
  vramMB: number
  /** Relative speed / accuracy, 1–5, for the UI */
  speed: number
  accuracy: number
  status: ModelStatus
  /** 0–1, only meaningful while downloading */
  downloadProgress?: number
  /**
   * 下载中的阶段：component = 正在安装运行组件（downloadProgress 为组件进度），files = 正在下载模型文件，
   * convert = 正在转换格式（没有进度）
   */
  downloadPhase?: 'component' | 'files' | 'convert'
  /** Why the last download failed (cleared when a new one starts) */
  downloadError?: string
  /** Set when the engine's dependencies are missing / not supported yet */
  unavailableReason?: string
  /**
   * 引擎依赖的运行组件尚未安装、可在应用内安装（打包版，如 Qwen3-ASR 的依赖）：
   * 未下载的模型下载时一并安装；已下载的模型需先“安装运行组件”才能使用
   */
  needsComponent?: { id: string; name: string; sizeMB: number }
  kind: ModelKind
  /** 翻译大模型绑定的翻译档案 */
  profile?: TranslationProfileId
  /** GGUF 量化方式，如 Q4_K_M */
  quant?: string
  /** 能否直接把语音译为英文（Whisper 的 translate 任务） */
  canTranslate?: boolean
  /**
   * 用户自己添加的模型（不在精选目录中，不参与自动选择）。filePath 为本地 GGUF 文件或模型文件夹，移除时不删除；
   * 从仓库下载的没有 filePath，移除时删除已下载的文件
   */
  imported?: boolean
  filePath?: string
  /** 原版 Whisper 尚未转换为 faster-whisper 格式（“下载”时自动转换） */
  needsConversion?: boolean
  /** 外部语音识别服务（engine 为 openai-api）：没有本地文件，大小与显存为 0 */
  remote?: RemoteServiceRef
}

/** 外部语音识别服务（OpenAI 兼容接口）。API Key 加密保存在主进程，不在其中 */
export interface RemoteServiceRef {
  /** 接口地址，通常以 /v1 结尾 */
  baseUrl: string
  model: string
  /** 实时转写时边说边出中间结果：每说半秒左右发送一次请求，按请求计费的服务建议关闭 */
  livePartials: boolean
}

export interface RemoteServiceOptions extends RemoteServiceRef {
  name: string
  languages: TargetLanguage[]
}

/** 用户自己的语音识别模型的来源：本地文件夹，或仓库（“作者/名称”或模型页面网址） */
export type CustomModelSource = { path: string; repo?: undefined } | { repo: string; path?: undefined }

/** 识别结果，供用户确认；名称、语言、能否译为英文是建议值，可修改 */
export interface CustomModelInfo {
  /** ct2：faster-whisper 格式；whisper：原版格式，需要转换 */
  format: 'ct2' | 'whisper' | 'qwen3-asr'
  engine: EngineId
  name: string
  languages: TargetLanguage[]
  canTranslate: boolean
  sizeMB: number
  /** 还需要下载的对齐器大小（Qwen3-ASR，已安装时为空） */
  alignerMB?: number
  /** 需要先安装的运行组件 */
  needsComponent?: { id: string; name: string; sizeMB: number }
}

export interface CustomModelOptions {
  name: string
  languages: TargetLanguage[]
  canTranslate: boolean
}

// ---------------------------------------------------------------- 内置推理服务（/v1/llm）

/** llama.cpp 推理程序的安装状态 */
export interface LlmRuntimeInfo {
  status: 'unsupported' | 'missing' | 'installing' | 'installed' | 'error'
  version: string
  /** 安装包大小（下载量） */
  sizeMB: number
  /** 0–1，安装中有效 */
  progress?: number
  error?: string
  unavailableReason?: string
  /** 随应用预装（exe 旁的 llama.cpp/），不可卸载 */
  bundled?: boolean
  /** 当前版本未安装、但装过旧版本（应用升级改了推理程序版本）：前端据此自动安装新版本 */
  previousVersion?: string
}

export interface LlmServerConfig {
  /** 空闲多久后休眠（释放显存，下次请求自动重新加载）；0 表示不休眠 */
  idleSeconds: number
  /** 允许其他程序使用：固定端口 + 固定 API Key（仍只监听本机） */
  expose: boolean
  port: number
}

export interface LlmServerInfo {
  status: 'stopped' | 'starting' | 'running' | 'error'
  modelId?: string
  error?: string
  /**
   * 加载中 / 运行中且启动时空闲显存不够把模型全部放进显存：部分层留在 CPU 上运行，翻译会变慢。
   * needMB 为全部放进显存约需的空闲显存，freeMB 为启动时的空闲显存
   */
  lowVram?: { needMB: number; freeMB: number }
  config: LlmServerConfig
  /** 仅在允许其他程序使用时返回 */
  baseUrl?: string
  apiKey?: string
}

export interface LlmState {
  runtime: LlmRuntimeInfo
  server: LlmServerInfo
}

export interface Word {
  start: number
  end: number
  text: string
  /** 0–1 */
  probability?: number
}

export interface Segment {
  id: string
  start: number
  end: number
  text: string
  words?: Word[]
  /** 0–1, average confidence of the segment */
  confidence?: number
  speaker?: string
  /** Translated text (from live translation or a translate pass) */
  translation?: string
}

export type TaskStatus = 'queued' | 'preparing' | 'transcribing' | 'aligning' | 'done' | 'failed' | 'cancelled'

export interface TranscriptionOptions {
  /** 'auto' lets the backend choose by detected language */
  modelId: string | 'auto'
  language: LanguageCode
  task: 'transcribe' | 'translate'
  wordTimestamps: boolean
  vad: boolean
  /** Hotwords / glossary / context prompt */
  prompt: string
  /**
   * 转写完成后用设置中的翻译服务把字幕翻译为该语言（不设置则不翻译）。原文已是该语言时跳过；
   * Whisper 直接输出了英文（task = 'translate' 且模型支持）时忽略
   */
  translateTo?: Exclude<LanguageCode, 'auto'>
}

export interface MediaInfo {
  kind: MediaKind
  /** Seconds; unknown until probed */
  duration?: number
}

/** 文件任务的整份翻译进度（逐句翻译，译文写入各 Segment.translation） */
export interface TaskTranslation {
  status: 'running' | 'done' | 'failed' | 'cancelled'
  target: Exclude<LanguageCode, 'auto'>
  /** 0–1 */
  progress: number
  error?: string
}

export interface Task {
  id: string
  filePath: string
  fileName: string
  media: MediaInfo
  status: TaskStatus
  /** 0–1 overall progress */
  progress: number
  /** Seconds of audio processed per wall-clock second */
  speed?: number
  error?: string
  /** 处理中的任务已请求取消、正在等后端停下（界面显示“正在取消…”） */
  cancelRequested?: boolean
  options: TranscriptionOptions
  /** The model actually used (resolved from 'auto') */
  resolvedModelId?: string
  detectedLanguage?: Exclude<LanguageCode, 'auto'>
  segments: Segment[]
  createdAt: number
  finishedAt?: number
  /** 未翻译过时为空（实时会话导入的任务译文直接带在片段里，这里也为空） */
  translation?: TaskTranslation
  /** 重新转写失败或取消后恢复了原来的字幕；再次转写、保存字幕或开始翻译时清除 */
  restored?: { reason: 'cancelled' | 'failed'; error?: string }
  /** 自动翻译（options.translateTo）使用的翻译服务：加入队列 / 重新转写时传入的设置（不含 API Key） */
  translator?: TranslatorConfig
}

export type ApiEvent =
  | { type: 'task'; task: Task }
  | { type: 'task-removed'; id: string }
  | { type: 'model'; model: ModelInfo }
  /** 导入的模型被移除（精选模型删除后仍在列表中，走 model 事件） */
  | { type: 'model-removed'; id: string }
  | { type: 'llm'; state: LlmState }
