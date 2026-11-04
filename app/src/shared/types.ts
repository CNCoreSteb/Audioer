/**
 * Data contract shared by the renderer and (later) the Python backend.
 * Keep field names snake-free and JSON-serialisable; the FastAPI side mirrors these models.
 */

export type LanguageCode = 'auto' | 'zh' | 'en' | 'ja'
export type EngineId = 'faster-whisper' | 'qwen3-asr' | 'hf-transformers'

export type ModelStatus = 'available' | 'downloading' | 'installed'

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
  /** Why the last download failed (cleared when a new one starts) */
  downloadError?: string
  /** Set when the engine's dependencies are missing / not supported yet */
  unavailableReason?: string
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
}

export interface MediaInfo {
  kind: 'audio' | 'video'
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
  options: TranscriptionOptions
  /** The model actually used (resolved from 'auto') */
  resolvedModelId?: string
  detectedLanguage?: Exclude<LanguageCode, 'auto'>
  segments: Segment[]
  createdAt: number
  finishedAt?: number
  /** 未翻译过时为空（实时会话导入的任务译文直接带在片段里，这里也为空） */
  translation?: TaskTranslation
}

export type ApiEvent =
  | { type: 'task'; task: Task }
  | { type: 'task-removed'; id: string }
  | { type: 'model'; model: ModelInfo }

export const MEDIA_EXTENSIONS = {
  audio: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma'],
  video: ['mp4', 'mkv', 'mov', 'avi', 'webm', 'flv', 'wmv', 'm4v', 'ts']
} as const

export function mediaKindOf(path: string): MediaInfo['kind'] | null {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  if ((MEDIA_EXTENSIONS.audio as readonly string[]).includes(ext)) return 'audio'
  if ((MEDIA_EXTENSIONS.video as readonly string[]).includes(ext)) return 'video'
  return null
}
