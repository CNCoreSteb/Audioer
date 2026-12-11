import { describe, expect, it } from 'vitest'
import type { TranscriptionOptions } from '@shared/types'
import { useSettings } from '@/store/settings'
import { autoTranslator } from '../translator'

const options: TranscriptionOptions = {
  modelId: 'auto',
  language: 'auto',
  task: 'transcribe',
  wordTimestamps: true,
  vad: true,
  prompt: ''
}

describe('autoTranslator', () => {
  it('只在设置了转写后翻译时随任务发送当前的翻译服务', () => {
    expect(autoTranslator(options)).toBeUndefined()
    const { translation, set } = useSettings.getState()
    set({ translation: { ...translation, engine: 'local', local: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b' } } })
    expect(autoTranslator({ ...options, translateTo: 'zh' })).toMatchObject({
      engine: 'local',
      provider: 'openai-compatible',
      model: 'qwen3:8b'
    })
  })
})
