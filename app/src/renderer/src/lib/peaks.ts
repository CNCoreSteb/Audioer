/**
 * Client-side waveform peaks. Decodes at a low sample rate to keep memory bounded
 * (1 h of audio ≈ 115 MB at 8 kHz mono float32). Long files get a flat placeholder until the
 * backend can supply precomputed peaks.
 */

const DECODE_RATE = 8000
const PEAKS_PER_SECOND = 50

export const MAX_DECODE_SECONDS = { audio: 2 * 3600, video: 30 * 60 } as const

export async function computePeaks(url: string, signal?: AbortSignal): Promise<{ peaks: Float32Array; duration: number }> {
  const res = await fetch(url, { signal })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const buffer = await res.arrayBuffer()
  signal?.throwIfAborted()
  const ctx = new OfflineAudioContext(1, 1, DECODE_RATE)
  const audio = await ctx.decodeAudioData(buffer)
  signal?.throwIfAborted()

  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i))
  const total = Math.max(1, Math.ceil(audio.duration * PEAKS_PER_SECOND))
  const bucket = audio.length / total
  const peaks = new Float32Array(total)
  let max = 0
  for (let i = 0; i < total; i++) {
    const from = Math.floor(i * bucket)
    const to = Math.min(audio.length, Math.floor((i + 1) * bucket))
    let peak = 0
    for (const data of channels) {
      for (let j = from; j < to; j++) {
        const v = Math.abs(data[j])
        if (v > peak) peak = v
      }
    }
    peaks[i] = peak
    if (peak > max) max = peak
  }
  if (max > 0) for (let i = 0; i < total; i++) peaks[i] /= max
  return { peaks, duration: audio.duration }
}

export function flatPeaks(duration: number): Float32Array {
  return new Float32Array(Math.max(2, Math.ceil(duration * 2))).fill(0.02)
}
