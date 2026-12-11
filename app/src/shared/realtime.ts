/**
 * Real-time transcription / translation protocol (renderer <-> backend WebSocket `/v1/realtime`).
 *
 * Client -> server
 *   1. JSON  {type:'start', config: LiveConfig}
 *   2. binary frames: PCM16 little-endian, mono, 16 kHz (≈100 ms each)
 *      JSON  {type:'update-translation', translation, translator}   (any time after 'ready': 会话进行中切换翻译开关、
 *            目标语言或翻译服务，只影响之后定稿的句子；开启内置翻译时后端立即加载翻译模型)
 *   3. JSON  {type:'stop'}             (server flushes, sends remaining finals, then 'ended')
 *
 * Server -> client: LiveEvent JSON messages.
 */
import type { LanguageCode, TranslationProfileId } from './types'

export const LIVE_SAMPLE_RATE = 16000

export type LiveSource = 'system' | 'mic' | 'both'
export type TargetLanguage = Exclude<LanguageCode, 'auto'>
/** builtin：内置 llama-server；local：外部 OpenAI 兼容服务（Ollama / LM Studio 等）；cloud：云端 API */
export type TranslationEngine = 'builtin' | 'local' | 'cloud'
/** auto：内置模型用其绑定的档案，外部服务按模型名识别 */
export type TranslationProfileSetting = 'auto' | TranslationProfileId

export interface LiveConfig {
  language: LanguageCode
  /** ASR model id, or 'auto' */
  modelId: string
  /** Silence (ms) that closes an utterance; lower = snappier, higher = fewer broken sentences */
  endpointMs: number
  /** Hotwords / context */
  prompt: string
  translation: {
    enabled: boolean
    target: TargetLanguage
    engine: TranslationEngine
  }
  /** Non-secret translator settings; API keys reach the backend separately via the main process */
  translator?: TranslatorConfig
}

/** 会话的翻译设置：开始时随 LiveConfig 发送，会话进行中变化时经 update-translation 消息更新 */
export type LiveTranslationSettings = Pick<LiveConfig, 'translation' | 'translator'>

/** 术语：原文中出现 source 时固定译为 target（只发送原文中出现的术语；DeepL 不支持） */
export interface GlossaryEntry {
  source: string
  target: string
}

export interface TranslatorConfig {
  engine: TranslationEngine
  provider?: 'openai-compatible' | 'deepl'
  baseUrl?: string
  model?: string
  /** engine = builtin：使用的翻译模型 id（精选或导入的 GGUF） */
  modelId?: string
  profile?: TranslationProfileSetting
  glossary?: GlossaryEntry[]
}

export interface LiveSegment {
  id: string
  /** Seconds since session start */
  start: number
  end: number
  text: string
  language?: TargetLanguage
  translation?: string
  /** Which input produced it, when mic and system audio are captured separately */
  source?: 'system' | 'mic'
}

export type LiveEvent =
  | { type: 'ready' }
  /** Unstable hypothesis for the utterance currently being spoken; replaces the previous partial */
  | { type: 'partial'; text: string; start: number }
  /** Utterance is closed; text will not change any more (translation may follow) */
  | { type: 'final'; segment: LiveSegment }
  | { type: 'translation'; id: string; text: string }
  | { type: 'stats'; latencyMs: number; rtf?: number }
  | { type: 'error'; message: string }
  | { type: 'ended' }

/** What the floating subtitle window renders. Sent main window -> main process -> overlay. */
export interface OverlayState {
  running: boolean
  /** Last few closed lines, oldest first */
  lines: { id: string; text: string; translation?: string }[]
  partial: string
  showOriginal: boolean
  showTranslation: boolean
}

export interface OverlayPrefs {
  fontSize: number
  /** Background opacity 0–1 */
  opacity: number
  /** Number of closed lines to keep visible */
  maxLines: number
  showOriginal: boolean
  showTranslation: boolean
}
