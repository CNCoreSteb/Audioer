import type { LanguageCode, ModelInfo } from '@shared/types'

/**
 * Default model catalogue. Sizes / VRAM are approximate and only used until the backend reports real values.
 */
export const MODEL_CATALOG: Omit<ModelInfo, 'status'>[] = [
  {
    id: 'qwen3-asr-1.7b',
    name: 'Qwen3-ASR 1.7B',
    engine: 'qwen3-asr',
    repo: 'Qwen/Qwen3-ASR-1.7B',
    languages: ['zh', 'en', 'ja'],
    recommendedFor: ['zh'],
    sizeMB: 4400,
    vramMB: 6000,
    speed: 3,
    accuracy: 5
  },
  {
    id: 'qwen3-asr-0.6b',
    name: 'Qwen3-ASR 0.6B',
    engine: 'qwen3-asr',
    repo: 'Qwen/Qwen3-ASR-0.6B',
    languages: ['zh', 'en', 'ja'],
    recommendedFor: [],
    sizeMB: 1800,
    vramMB: 3000,
    speed: 4,
    accuracy: 4
  },
  {
    id: 'whisper-large-v3-turbo',
    name: 'Whisper large-v3 turbo',
    engine: 'faster-whisper',
    repo: 'mobiuslabsgmbh/faster-whisper-large-v3-turbo',
    languages: ['zh', 'en', 'ja'],
    recommendedFor: ['en'],
    sizeMB: 1600,
    vramMB: 2500,
    speed: 5,
    accuracy: 4
  },
  {
    id: 'whisper-large-v3',
    name: 'Whisper large-v3',
    engine: 'faster-whisper',
    repo: 'Systran/faster-whisper-large-v3',
    languages: ['zh', 'en', 'ja'],
    recommendedFor: [],
    sizeMB: 3100,
    vramMB: 4500,
    speed: 3,
    accuracy: 4
  },
  {
    id: 'kotoba-whisper-v2.0',
    name: 'kotoba-whisper v2.0',
    engine: 'faster-whisper',
    repo: 'kotoba-tech/kotoba-whisper-v2.0-faster',
    languages: ['ja'],
    recommendedFor: ['ja'],
    sizeMB: 1500,
    vramMB: 2500,
    speed: 5,
    accuracy: 5
  },
  {
    id: 'kotoba-whisper-v2.2',
    name: 'kotoba-whisper v2.2',
    engine: 'hf-transformers',
    repo: 'kotoba-tech/kotoba-whisper-v2.2',
    languages: ['ja'],
    recommendedFor: [],
    sizeMB: 1550,
    vramMB: 4000,
    speed: 3,
    accuracy: 5
  }
]

/** The model 'auto' resolves to for a given language (the backend makes the final call after language ID). */
export function recommendedModel(language: LanguageCode, models: ModelInfo[]): ModelInfo | undefined {
  const lang = language === 'auto' ? 'zh' : language
  return (
    models.find((m) => m.recommendedFor.includes(lang) && m.status === 'installed') ??
    models.find((m) => m.recommendedFor.includes(lang)) ??
    models.find((m) => m.languages.includes(lang))
  )
}

export function supportsTranslate(model: ModelInfo | undefined): boolean {
  // Whisper-family models can translate to English; Qwen3-ASR / kotoba cannot.
  return model?.engine === 'faster-whisper' && !model.id.startsWith('kotoba')
}
