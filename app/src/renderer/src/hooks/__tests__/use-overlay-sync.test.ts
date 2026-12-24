import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OverlayState } from '@shared/realtime'

vi.mock('@/lib/api', () => ({ api: {} }))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
// 主窗口最小化后浏览器不再执行动画帧
vi.stubGlobal('requestAnimationFrame', () => 1)
vi.stubGlobal('cancelAnimationFrame', () => {})

const { useLive } = await import('@/store/live')
const { startOverlaySync } = await import('../use-overlay-sync')

const pushed: OverlayState[] = []
const bridge = {
  overlay: {
    pushState: (s: OverlayState) => void pushed.push(s),
    onVisibility: () => () => {},
    isOpen: async () => true
  }
} as unknown as Parameters<typeof startOverlaySync>[0]
const line = (id: string): never => ({ id, start: 0, end: 1, text: id }) as never

describe('悬浮字幕同步', () => {
  let stop = (): void => {}
  afterEach(() => {
    stop()
    pushed.length = 0
    useLive.setState({ segments: [], partial: null })
  })

  it('没有动画帧时（主窗口最小化）仍然推送', async () => {
    stop = startOverlaySync(bridge)
    useLive.setState({ partial: { text: '你好', start: 0 } })
    await Promise.resolve()
    expect(pushed.at(-1)?.partial).toBe('你好')
    useLive.setState({ segments: [line('一')], partial: null })
    await Promise.resolve()
    expect(pushed.at(-1)).toMatchObject({ partial: '', lines: [{ text: '一' }] })
  })

  it('同一批变化只推送一次，停止后不再推送', async () => {
    stop = startOverlaySync(bridge)
    useLive.setState({ partial: { text: 'a', start: 0 } })
    useLive.setState({ partial: { text: 'ab', start: 0 } })
    await Promise.resolve()
    expect(pushed.map((s) => s.partial)).toEqual(['ab'])
    useLive.setState({ partial: { text: 'abc', start: 0 } })
    stop()
    await Promise.resolve()
    expect(pushed).toHaveLength(1)
  })
})
