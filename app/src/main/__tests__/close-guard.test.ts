import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACK_TIMEOUT, CloseGuard } from '../close-guard'

describe('CloseGuard', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  function make(available = true): { guard: CloseGuard; ask: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } {
    const ask = vi.fn(() => available)
    const close = vi.fn()
    return { guard: new CloseGuard({ ask, close }), ask, close }
  }

  it('waits for the user after the renderer acknowledges, then closes', () => {
    const { guard, ask, close } = make()
    expect(guard.onClose()).toBe(false)
    guard.ack()
    vi.advanceTimersByTime(ACK_TIMEOUT * 100) // 用户还没选择
    expect(close).not.toHaveBeenCalled()
    guard.result(true)
    expect(close).toHaveBeenCalledOnce()
    expect(guard.onClose()).toBe(true) // close() 再次触发的 close 事件直接放行
    expect(ask).toHaveBeenCalledOnce()
  })

  it('stays open when the user cancels and asks again next time', () => {
    const { guard, ask, close } = make()
    guard.onClose()
    guard.ack()
    guard.result(false)
    vi.advanceTimersByTime(ACK_TIMEOUT * 2)
    expect(close).not.toHaveBeenCalled()
    expect(guard.onClose()).toBe(false)
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('closes when the renderer does not respond, even after an earlier acknowledgement', () => {
    const { guard, close } = make()
    guard.onClose()
    guard.ack()
    guard.onClose() // 界面随后卡死，用户再次点击关闭
    vi.advanceTimersByTime(ACK_TIMEOUT - 1)
    expect(close).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(close).toHaveBeenCalledOnce()
  })

  it('closes right away when the renderer is unavailable or leaving was already confirmed', () => {
    expect(make(false).guard.onClose()).toBe(true)
    const { guard, ask } = make()
    guard.allow()
    expect(guard.onClose()).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })
})
