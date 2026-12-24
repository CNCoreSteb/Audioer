import { afterEach, describe, expect, it, vi } from 'vitest'
import { AudioCapture } from '../capture'

vi.mock('../pcm-worklet.ts?worker&url', () => ({ default: 'worklet.js' }))

afterEach(() => vi.unstubAllGlobals())

describe('AudioCapture.start', () => {
  it('releases the microphone when initialisation fails after it was opened', async () => {
    const stop = vi.fn()
    const close = vi.fn(async () => {})
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } })
    vi.stubGlobal(
      'AudioContext',
      class {
        audioWorklet = { addModule: () => Promise.reject(new Error('worklet 加载失败')) }
        close = close
      }
    )
    await expect(AudioCapture.start({ source: 'mic', record: false, onChunk: () => {} })).rejects.toMatchObject({
      code: 'unknown',
      message: 'worklet 加载失败'
    })
    expect(stop).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })
})
