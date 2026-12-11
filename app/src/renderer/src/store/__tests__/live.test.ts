import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveConfig, LiveTranslationSettings } from '@shared/realtime'

// 实时 store 用到的 api.startLive 与音频采集都依赖浏览器环境，替换为假实现
const started: LiveConfig[] = []
const updates: LiveTranslationSettings[] = []
vi.mock('@/lib/api', () => ({
  api: {
    startLive: vi.fn(async (config: LiveConfig) => {
      started.push(config)
      return { sendAudio: () => {}, updateTranslation: (s: LiveTranslationSettings) => updates.push(s), stop: async () => {} }
    })
  }
}))
vi.mock('@/lib/audio/capture', () => ({
  AudioCapture: { start: vi.fn(async () => ({ onEnded: () => {}, stop: async () => null })) },
  CaptureError: class extends Error {}
}))

const { useLive } = await import('../live')
const { useSettings } = await import('../settings')

describe('live store: translation settings during a session', () => {
  beforeEach(() => {
    started.length = 0
    updates.length = 0
    useSettings.getState().setLive({ translate: false, target: 'zh' })
    useSettings.getState().setTranslation({ engine: 'local' })
  })

  it('tells the backend when translation is switched on or retargeted mid-session', async () => {
    await useLive.getState().start()
    expect(useLive.getState().status).toBe('running')
    expect(started[0].translation.enabled).toBe(false)
    expect(updates).toEqual([])

    // 转写开始后才打开翻译：之后的句子要翻译
    useSettings.getState().setLive({ translate: true })
    expect(updates).toHaveLength(1)
    expect(updates[0].translation).toEqual({ enabled: true, target: 'zh', engine: 'local' })
    expect(updates[0].translator?.engine).toBe('local')

    useSettings.getState().setLive({ target: 'en' })
    expect(updates.at(-1)?.translation.target).toBe('en')

    // 与翻译无关的设置变化不发送
    const count = updates.length
    useSettings.getState().setLive({ endpointMs: 900 })
    expect(updates).toHaveLength(count)

    // 会话结束后不再发送
    await useLive.getState().stop()
    useSettings.getState().setLive({ translate: false })
    expect(updates).toHaveLength(count)
  })

  it('sends nothing when the settings match what the session started with', async () => {
    useSettings.getState().setLive({ translate: true })
    await useLive.getState().start()
    expect(started.at(-1)?.translation.enabled).toBe(true)
    useSettings.getState().setLive({ translate: true }) // 值没变
    expect(updates).toEqual([])
    await useLive.getState().stop()
  })
})
