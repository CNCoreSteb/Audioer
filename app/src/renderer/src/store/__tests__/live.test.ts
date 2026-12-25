import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveConfig, LiveEvent, LiveTranslationSettings } from '@shared/realtime'

// 实时 store 用到的 api.startLive 与音频采集都依赖浏览器环境，替换为假实现
const started: LiveConfig[] = []
const updates: LiveTranslationSettings[] = []
/** 当前会话的事件回调：测试用它模拟后端推送 */
let emit: (e: LiveEvent) => void = () => {}
const importLiveSession = vi.fn(async (_input: { segments: unknown[] }) => ({ id: 'saved' }))
const capture = vi.hoisted(() => ({ stopped: 0, recording: null as Blob | null, onStart: () => {} }))
/** 会话停止时执行：模拟等待剩余结果期间发生的事 */
const session = vi.hoisted(() => ({ onStop: async (): Promise<void> => {} }))
vi.mock('@/lib/api', () => ({
  api: {
    importLiveSession,
    startLive: vi.fn(async (config: LiveConfig, onEvent: (e: LiveEvent) => void) => {
      started.push(config)
      emit = onEvent
      return { sendAudio: () => {}, updateTranslation: (s: LiveTranslationSettings) => updates.push(s), stop: () => session.onStop() }
    })
  }
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/lib/audio/capture', () => ({
  AudioCapture: {
    start: vi.fn(async () => {
      capture.onStart()
      return {
        onEnded: () => {},
        stop: async () => {
          capture.stopped++
          return capture.recording
        }
      }
    })
  },
  CaptureError: class extends Error {}
}))

const { useLive } = await import('../live')
const { useSettings } = await import('../settings')
const { useUnsaved } = await import('../unsaved')

const showWindow = vi.fn(async () => {})
vi.stubGlobal('window', { audioer: { showWindow } })

const tick = (): Promise<void> => new Promise((r) => setTimeout(r))
const final = (id: string): LiveEvent => ({ type: 'final', segment: { id, start: 0, end: 1, text: id } }) as LiveEvent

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

describe('live store: lost connection', () => {
  beforeEach(() => {
    useLive.getState().clear()
    capture.stopped = 0
    capture.recording = null
    capture.onStart = () => {}
    session.onStop = async () => {}
  })

  const lose = (): void => {
    emit({ type: 'error', message: '连接已断开' })
    emit({ type: 'ended' })
  }

  it('stops capturing, keeps the transcript and shows why', async () => {
    await useLive.getState().start()
    emit(final('a'))
    lose()
    await tick()
    const s = useLive.getState()
    expect(s.status).toBe('idle')
    expect(capture.stopped).toBe(1)
    expect(s.finished?.segments).toHaveLength(1)
    expect([s.error, s.errorDetail]).toEqual(['backend', '连接已断开'])
  })

  it('keeps a recording without text only when the connection was lost', async () => {
    capture.recording = new Blob(['x'])
    await useLive.getState().start()
    lose()
    await tick()
    expect(useLive.getState().finished?.recording).toBe(capture.recording)
    useLive.getState().clear()

    await useLive.getState().start()
    const stopping = useLive.getState().stop()
    emit({ type: 'ended' }) // 正常停止时后端也会发 ended
    await stopping
    expect(useLive.getState().finished).toBeNull()
  })

  it('keeps a recording when the connection is lost while waiting for the last results', async () => {
    capture.recording = new Blob(['x'])
    session.onStop = async () => lose()
    await useLive.getState().start()
    await useLive.getState().stop()
    expect(useLive.getState().finished?.recording).toBe(capture.recording)
  })

  it('does not count the wait for the last results as recording time', async () => {
    vi.useFakeTimers()
    try {
      session.onStop = () => new Promise((r) => setTimeout(r, 15_000))
      await useLive.getState().start()
      emit(final('a'))
      await vi.advanceTimersByTimeAsync(4_000)
      const stopping = useLive.getState().stop()
      await vi.advanceTimersByTimeAsync(15_000)
      await stopping
      expect(useLive.getState().finished?.duration).toBeCloseTo(4, 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a recording when recognition kept failing, and asks before it is lost', async () => {
    useSettings.getState().setLive({ record: true })
    capture.recording = new Blob(['x'])
    await useLive.getState().start()
    emit({ type: 'error', message: '识别失败' }) // 外部服务断网、额度用完等：会话仍在继续
    const closing = useLive.getState().resolveUnsaved('close')
    expect(useUnsaved.getState().prompt).toEqual({ kind: 'live', reason: 'close' })
    useUnsaved.getState().answer('cancel')
    expect(await closing).toBe(false)
    await useLive.getState().stop()
    expect(useLive.getState().finished).toMatchObject({ segments: [], recording: capture.recording })

    // 之前的错误不影响下一次会话
    useLive.getState().clear()
    await useLive.getState().start()
    await useLive.getState().stop()
    expect(useLive.getState().finished).toBeNull()
  })

  it('fails to start when the connection is lost while opening the audio source', async () => {
    capture.onStart = lose
    await useLive.getState().start()
    expect(useLive.getState()).toMatchObject({ status: 'idle', error: 'backend', errorDetail: '连接已断开' })
    expect(capture.stopped).toBe(1)
  })
})

describe('live store: unsaved transcript', () => {
  const { answer } = useUnsaved.getState()

  beforeEach(async () => {
    useLive.getState().clear()
    capture.recording = null
    capture.onStart = () => {}
    importLiveSession.mockClear()
    await useLive.getState().start()
    emit(final('old'))
    await useLive.getState().stop()
    started.length = 0
  })

  it('asks before a new session replaces it', async () => {
    showWindow.mockClear()
    const cancelled = useLive.getState().start()
    expect(useUnsaved.getState().prompt).toEqual({ kind: 'live', reason: 'start' })
    expect(showWindow).toHaveBeenCalledOnce() // 窗口最小化时也能看到询问
    answer('cancel')
    await cancelled
    expect(started).toHaveLength(0)
    expect(useLive.getState().finished?.segments).toHaveLength(1)

    const discarded = useLive.getState().start()
    answer('discard')
    await discarded
    expect(useLive.getState()).toMatchObject({ status: 'running', segments: [] })
    expect(importLiveSession).not.toHaveBeenCalled()
    await useLive.getState().stop()
  })

  it('saves it first when asked to, and stays put when saving fails', async () => {
    importLiveSession.mockRejectedValueOnce(new Error('无法连接后端服务'))
    const failed = useLive.getState().start()
    answer('save')
    await failed
    expect(started).toHaveLength(0)
    expect(useLive.getState().finished).not.toBeNull()

    const saved = useLive.getState().start()
    answer('save')
    await saved
    expect(importLiveSession).toHaveBeenCalledTimes(2)
    expect(useLive.getState().status).toBe('running')
    await useLive.getState().stop()
  })

  it('ends a running session before saving when the app is closing', async () => {
    useLive.getState().clear()
    await useLive.getState().start()
    expect(await useLive.getState().resolveUnsaved('close')).toBe(true) // 还没有内容，不打扰
    emit(final('new'))
    const leaving = useLive.getState().resolveUnsaved('close')
    answer('save')
    expect(await leaving).toBe(true)
    expect(importLiveSession.mock.calls[0][0].segments).toHaveLength(1)
    expect(useLive.getState()).toMatchObject({ status: 'idle', finished: null })
  })

  it('asks when only a partial exists, and does not fail if stopping yields no final', async () => {
    useLive.getState().clear()
    await useLive.getState().start()
    emit({ type: 'partial', text: '正在说的一句话', start: 0 })
    const leaving = useLive.getState().resolveUnsaved('close')
    expect(useUnsaved.getState().prompt).toEqual({ kind: 'live', reason: 'close' })
    answer('save')
    expect(await leaving).toBe(true) // 后端异常地没有定稿时也不能卡住或报错
    expect(useLive.getState().status).toBe('idle')
  })

  it('saves only once when asked twice, and leaves a newer session alone', async () => {
    let finish: () => void = () => {}
    importLiveSession.mockImplementationOnce(() => new Promise((r) => (finish = () => r({ id: 'saved' }))))
    const twice = Promise.all([useLive.getState().saveAsTask(), useLive.getState().saveAsTask()])
    await tick()
    useLive.getState().clear() // 保存还没完成就开始新的会话
    await useLive.getState().start()
    emit(final('new'))
    finish()
    expect(await twice).toEqual(['saved', 'saved'])
    expect(importLiveSession).toHaveBeenCalledOnce()
    expect(useLive.getState().segments.map((s) => s.text)).toEqual(['new'])
    await useLive.getState().stop()
  })

  it('gives up waiting for a backend that hangs, so the window can still be closed', async () => {
    vi.useFakeTimers()
    try {
      importLiveSession.mockImplementationOnce(() => new Promise(() => {}))
      const save = useLive.getState().resolveUnsaved('close')
      answer('save')
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await save).toBe(false)
      const again = useLive.getState().resolveUnsaved('close')
      await vi.advanceTimersByTimeAsync(15_000)
      answer('discard')
      expect(await again).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats a second request as cancelling the first', async () => {
    const start = useLive.getState().start()
    const close = useLive.getState().resolveUnsaved('close')
    await start
    expect(started).toHaveLength(0)
    expect(useUnsaved.getState().prompt?.reason).toBe('close')
    answer('discard')
    expect(await close).toBe(true)
  })
})
