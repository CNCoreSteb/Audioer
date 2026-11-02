import type { ApiEvent, ModelInfo, Segment, Task, TranscriptionOptions } from '@shared/types'
import type { LiveConfig, LiveEvent, LiveSegment } from '@shared/realtime'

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
  readonly mode: 'mock' | 'http'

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

  /** Push channel for task progress and model download updates. Returns an unsubscribe fn. */
  subscribe(listener: (event: ApiEvent) => void): () => void
}
