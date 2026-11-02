import type { ApiEvent, ModelInfo, Segment, Task, TranscriptionOptions } from '@shared/types'
import type { LiveConfig, LiveEvent, LiveSegment } from '@shared/realtime'

export interface ManualEntry {
  id: string
  name: string
  repo: string
  pageUrl: string
  mirrorUrl: string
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
  /** Flushes pending audio; resolves after the backend has sent its last final segment. */
  stop(): Promise<void>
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
  createTasks(inputs: NewTaskInput[], options: TranscriptionOptions): Promise<Task[]>
  cancelTask(id: string): Promise<void>
  retryTask(id: string): Promise<void>
  removeTask(id: string): Promise<void>
  saveSegments(id: string, segments: Segment[]): Promise<void>
  /** Turns a finished live session into a regular (done) task so it can be edited and exported. */
  importLiveSession(input: ImportLiveInput): Promise<Task>

  startLive(config: LiveConfig, onEvent: (e: LiveEvent) => void): Promise<LiveSession>

  /** 让后端拿到最新的翻译 API Key（由 Electron 主进程转交）；演示模式下为空操作 */
  syncSecrets(): Promise<void>

  /** 手动下载说明（每个条目：仓库页面、目标目录、关键文件） */
  manualInfo(modelId: string): Promise<ManualEntry[]>
  /** 校验手动放入目标目录的文件，完整则标记为已安装；不完整时抛出缺失说明 */
  verifyModel(modelId: string): Promise<ModelInfo>
  /** 登记用户自己的模型目录（不复制文件）；entryId 可以是模型或其辅助模型 */
  importModel(modelId: string, entryId: string, path: string): Promise<ModelInfo>

  /** 释放资源（切换后端时调用） */
  dispose?(): void

  /** Push channel for task progress and model download updates. Returns an unsubscribe fn. */
  subscribe(listener: (event: ApiEvent) => void): () => void
}
