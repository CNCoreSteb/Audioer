import { describe, expect, it } from 'vitest'
import type { ModelInfo } from '@shared/types'
import { MODEL_CATALOG, recommendedModel, recommendedTranslationModelId, resolveBuiltinModel, supportsTranslate } from '../models'

const all = (installed: string[]): ModelInfo[] =>
  MODEL_CATALOG.map((m) => ({ ...m, status: installed.includes(m.id) ? 'installed' : 'available' }))

const imported: ModelInfo = {
  ...MODEL_CATALOG.find((m) => m.id === 'index-translate-2b')!,
  id: 'gguf-abc',
  name: 'My-Model',
  status: 'installed',
  imported: true,
  filePath: 'D:\\m.gguf'
}

describe('speech model helpers', () => {
  it('only full Whisper models translate directly to English', () => {
    // turbo 与 kotoba 是蒸馏模型：后端会忽略直译请求而输出原文，界面不能提供该选项
    expect(MODEL_CATALOG.filter((m) => supportsTranslate({ ...m, status: 'installed' })).map((m) => m.id)).toEqual(['whisper-large-v3'])
    expect(supportsTranslate(undefined)).toBe(false)
  })

  it('never picks a user-added model automatically', () => {
    const own: ModelInfo = { ...MODEL_CATALOG[0], id: 'custom-1', status: 'installed', recommendedFor: [], imported: true }
    expect(recommendedModel('zh', [own, ...all([])])?.id).toBe('qwen3-asr-1.7b')
    expect(recommendedModel('zh', [own])).toBeUndefined()
  })
})

describe('translation model helpers', () => {
  it('recommends 9B only with enough VRAM', () => {
    expect(recommendedTranslationModelId(24 * 1024)).toBe('index-translate-9b')
    expect(recommendedTranslationModelId(8 * 1024)).toBe('index-translate-2b')
    expect(recommendedTranslationModelId(undefined)).toBe('index-translate-2b')
  })

  it('uses the chosen built-in model when installed, otherwise the first installed one', () => {
    const models = [...all(['index-translate-2b']), imported]
    expect(resolveBuiltinModel(models, 'gguf-abc')?.id).toBe('gguf-abc')
    expect(resolveBuiltinModel(models, 'index-translate-9b')?.id).toBe('index-translate-2b') // 9B 未下载
    expect(resolveBuiltinModel(models, '')?.id).toBe('index-translate-2b')
    expect(resolveBuiltinModel(all([]), '')).toBeUndefined()
    // 文件丢失（不可用）的导入模型不会被选中
    expect(resolveBuiltinModel([{ ...imported, unavailableReason: '文件不存在' }], 'gguf-abc')).toBeUndefined()
  })

  it('never picks a translation model for transcription', () => {
    // 翻译模型声明了 zh/en/ja，但不能用于语音识别
    const models = all(['index-translate-9b']).filter((m) => m.kind === 'llm' || m.id === 'kotoba-whisper-v2.0')
    expect(recommendedModel('zh', models)).toBeUndefined()
    expect(recommendedModel('ja', models)?.id).toBe('kotoba-whisper-v2.0')
  })
})
