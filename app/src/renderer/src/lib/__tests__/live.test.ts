import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveConfig, LiveEvent } from '@shared/realtime'
import { floatToInt16, meterLevel, rmsInt16 } from '../audio/pcm'
import { MockLiveSession } from '../api/mock-live'
import { toBilingualSrt } from '../subtitle'

describe('pcm helpers', () => {
  it('converts and clamps floats to int16', () => {
    expect(floatToInt16(0)).toBe(0)
    expect(floatToInt16(1)).toBe(32767)
    expect(floatToInt16(-1)).toBe(-32768)
    expect(floatToInt16(2)).toBe(32767)
    expect(floatToInt16(-3)).toBe(-32768)
  })
  it('computes RMS and a dB meter', () => {
    expect(rmsInt16(new Int16Array(0))).toBe(0)
    expect(rmsInt16(new Int16Array(100).fill(16384))).toBeCloseTo(0.5)
    expect(meterLevel(0)).toBe(0)
    expect(meterLevel(1)).toBe(1)
    expect(meterLevel(0.001)).toBe(0) // -60 dBFS
    expect(meterLevel(0.0316)).toBeCloseTo(0.5, 1) // ~-30 dBFS
  })
})

describe('toBilingualSrt', () => {
  it('puts the translation under the original and skips missing ones', () => {
    const out = toBilingualSrt(
      [
        { id: 'a', start: 0, end: 1, text: 'こんにちは', translation: '你好' },
        { id: 'b', start: 1, end: 2, text: 'さようなら' }
      ],
      { maxLineWidth: 0 }
    )
    expect(out).toBe('1\n00:00:00,000 --> 00:00:01,000\nこんにちは\n你好\n\n2\n00:00:01,000 --> 00:00:02,000\nさようなら\n')
  })
})

describe('MockLiveSession', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const config: LiveConfig = {
    language: 'ja',
    modelId: 'auto',
    endpointMs: 500,
    prompt: '',
    translation: { enabled: true, target: 'zh', engine: 'local' }
  }
  const loud = (): Int16Array => Int16Array.from({ length: 1600 }, (_, i) => (i % 2 ? 8000 : -8000))
  const quiet = (): Int16Array => new Int16Array(1600)

  it('emits growing partials while voiced, then a final + translation after the endpoint pause', async () => {
    const events: LiveEvent[] = []
    const session = new MockLiveSession(config, (e) => events.push(e))
    for (let i = 0; i < 15; i++) session.sendAudio(loud()) // 1.5 s of "speech"
    const partials = events.filter((e) => e.type === 'partial')
    expect(partials.length).toBeGreaterThan(2)
    expect(events.some((e) => e.type === 'final')).toBe(false)

    for (let i = 0; i < 6; i++) session.sendAudio(quiet()) // 0.6 s silence > 500 ms endpoint
    const final = events.find((e) => e.type === 'final')
    expect(final?.type === 'final' && final.segment.language).toBe('ja')
    expect(final?.type === 'final' && final.segment.start).toBe(0.1)

    await vi.advanceTimersByTimeAsync(1000)
    const tr = events.find((e) => e.type === 'translation')
    expect(tr?.type === 'translation' && final?.type === 'final' && tr.id === final.segment.id).toBe(true)
    expect(tr?.type === 'translation' && /[一-鿿]/.test(tr.text)).toBe(true)
  })

  it('does not translate into the source language and flushes on stop', async () => {
    const events: LiveEvent[] = []
    const session = new MockLiveSession({ ...config, translation: { ...config.translation, target: 'ja' } }, (e) => events.push(e))
    for (let i = 0; i < 10; i++) session.sendAudio(loud())
    const stopping = session.stop()
    await vi.advanceTimersByTimeAsync(1000)
    await stopping
    expect(events.filter((e) => e.type === 'final')).toHaveLength(1)
    expect(events.some((e) => e.type === 'translation')).toBe(false)
    expect(events.at(-1)?.type).toBe('ended')
  })
})
