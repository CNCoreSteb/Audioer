/** Pure helpers shared by the capture worklet and tests. */

/** Clamp a float sample to [-1, 1] and convert to signed 16-bit. */
export function floatToInt16(v: number): number {
  const s = v < -1 ? -1 : v > 1 ? 1 : v
  return s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff)
}

/** RMS of PCM16 samples, normalised to 0–1. */
export function rmsInt16(pcm: Int16Array): number {
  if (pcm.length === 0) return 0
  let sum = 0
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] / 0x8000
    sum += v * v
  }
  return Math.sqrt(sum / pcm.length)
}

/** Perceptual 0–1 meter value from RMS (−60 dBFS .. 0 dBFS). */
export function meterLevel(rms: number): number {
  if (rms <= 0) return 0
  const db = 20 * Math.log10(rms)
  return Math.max(0, Math.min(1, (db + 60) / 60))
}
