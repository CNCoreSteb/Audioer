import { describe, expect, it, vi } from 'vitest'
import { usePlayer } from '../player'

// 主窗口最小化后浏览器不再执行动画帧，只剩媒体元素自己的 timeupdate 事件
vi.stubGlobal('requestAnimationFrame', () => 1)
vi.stubGlobal('cancelAnimationFrame', () => {})

class FakeMedia extends EventTarget {
  currentTime = 0
  duration = 60
  readyState = 4
  playbackRate = 1
  paused = true
  error = null
  play = async (): Promise<void> => {
    this.paused = false
    this.dispatchEvent(new Event('play'))
  }
  pause = (): void => {
    this.paused = true
    this.dispatchEvent(new Event('pause'))
  }
  advance(t: number): void {
    this.currentTime = t
    this.dispatchEvent(new Event('timeupdate'))
  }
}

describe('player store', () => {
  it('窗口在后台时“播放这一句”仍在句尾停下', () => {
    const el = new FakeMedia()
    usePlayer.getState().attach(el as unknown as HTMLMediaElement)
    usePlayer.getState().playRange(10, 12)
    el.advance(11)
    expect(el.paused).toBe(false)
    expect(usePlayer.getState().currentTime).toBe(11)
    el.advance(12.1)
    expect(el.paused).toBe(true)
    expect(usePlayer.getState()).toMatchObject({ playing: false, stopAt: null })
    usePlayer.getState().attach(null)
  })
})
