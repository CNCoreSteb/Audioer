import type { LanguageCode, ModelInfo } from '@shared/types'

/**
 * Default model catalogue. Sizes / VRAM are approximate and only used until the backend reports real values.
 */
export const MODEL_CATALOG: Omit<ModelInfo, 'status'>[] = [
  {
    id: 'qwen3-asr-1.7b',
    kind: 'asr',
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
    kind: 'asr',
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
    kind: 'asr',
    name: 'Whisper large-v3 turbo',
    engine: 'faster-whisper',
    repo: 'dropbox-dash/faster-whisper-large-v3-turbo',
    languages: ['zh', 'en', 'ja'],
    recommendedFor: ['en'],
    sizeMB: 1600,
    vramMB: 2500,
    speed: 5,
    accuracy: 4
  },
  {
    id: 'whisper-large-v3',
    kind: 'asr',
    name: 'Whisper large-v3',
    engine: 'faster-whisper',
    repo: 'Systran/faster-whisper-large-v3',
    languages: ['zh', 'en', 'ja'],
    recommendedFor: [],
    sizeMB: 3100,
    vramMB: 4500,
    speed: 3,
    accuracy: 4,
    canTranslate: true
  },
  {
    id: 'kotoba-whisper-v2.0',
    kind: 'asr',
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
    kind: 'asr',
    name: 'kotoba-whisper v2.2',
    engine: 'hf-transformers',
    repo: 'kotoba-tech/kotoba-whisper-v2.2',
    languages: ['ja'],
    recommendedFor: [],
    sizeMB: 1550,
    vramMB: 4000,
    speed: 3,
    accuracy: 5
  },
  // 精选翻译大模型（由内置 llama-server 运行），与后端 models/catalog.py 的 LLM_CATALOG 保持一致；显存为 RTX 4090 实测
  {
    id: 'index-translate-9b',
    kind: 'llm',
    name: 'Index-Translate 9B',
    engine: 'llama.cpp',
    repo: 'IndexTeam/Index-Translate-9B-GGUF',
    languages: ['zh', 'en', 'ja'],
    recommendedFor: [],
    sizeMB: 5512,
    vramMB: 5600,
    speed: 4,
    accuracy: 5,
    profile: 'index-translate',
    quant: 'Q4_K_M'
  },
  {
    id: 'index-translate-2b',
    kind: 'llm',
    name: 'Index-Translate 2B',
    engine: 'llama.cpp',
    repo: 'IndexTeam/Index-Translate-2B-GGUF',
    languages: ['zh', 'en', 'ja'],
    recommendedFor: [],
    sizeMB: 1251,
    vramMB: 1700,
    speed: 5,
    accuracy: 3,
    profile: 'index-translate',
    quant: 'Q4_K_M'
  }
]

/** 语音识别模型（模型列表中也包含翻译大模型，转写相关的选择只能用这一类） */
export const isAsr = (m: Pick<ModelInfo, 'kind'>): boolean => m.kind !== 'llm'
export const isLlm = (m: Pick<ModelInfo, 'kind'>): boolean => m.kind === 'llm'

/** 显存达到该值（MB）时推荐 9B，否则推荐 2B（9B 实测约 5.5 GB，需给语音识别模型留出空间） */
export const LLM_9B_MIN_VRAM_MB = 12 * 1024

/** 按显卡总显存推荐的精选翻译模型；显存未知（无 GPU 信息）时推荐小模型 */
export function recommendedTranslationModelId(vramTotalMB: number | undefined): string {
  return vramTotalMB !== undefined && vramTotalMB >= LLM_9B_MIN_VRAM_MB ? 'index-translate-9b' : 'index-translate-2b'
}

/**
 * 内置翻译实际使用的模型：设置中选择的模型已安装则用它，否则用第一个已安装的翻译模型（精选在前、导入在后）。
 * 都没有时返回 undefined（后端会提示先下载）。
 */
export function resolveBuiltinModel(models: ModelInfo[], preferredId: string): ModelInfo | undefined {
  const installed = models.filter((m) => isLlm(m) && m.status === 'installed' && !m.unavailableReason)
  return installed.find((m) => m.id === preferredId) ?? installed[0]
}

/** The model 'auto' resolves to for a given language (the backend makes the final call after language ID). */
export function recommendedModel(language: LanguageCode, all: ModelInfo[]): ModelInfo | undefined {
  const lang = language === 'auto' ? 'zh' : language
  // 与后端一致：用户自己添加的模型不参与自动选择
  const models = all.filter((m) => isAsr(m) && !m.imported)
  return (
    models.find((m) => m.recommendedFor.includes(lang) && m.status === 'installed') ??
    models.find((m) => m.recommendedFor.includes(lang)) ??
    models.find((m) => m.languages.includes(lang))
  )
}

/** 能否直接译为英文，以后端为准：只有完整的 Whisper 可以，Qwen3-ASR 与蒸馏模型（turbo、kotoba）不行 */
export function supportsTranslate(model: ModelInfo | undefined): boolean {
  return model?.canTranslate === true
}
