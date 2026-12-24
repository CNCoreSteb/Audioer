import { create } from 'zustand'

/**
 * Playback state for the editor. The media element is owned by <MediaPlayer>; everything else
 * (transcript rows, waveform, shortcuts) talks to it through this store.
 */
interface PlayerState {
  media: HTMLMediaElement | null
  currentTime: number
  duration: number
  playing: boolean
  /** Media failed to load (missing file / unsupported codec) */
  error: boolean
  rate: number
  /** When set, playback pauses once currentTime reaches this point (play-a-segment). */
  stopAt: number | null
  /** `fallbackDuration` covers files without duration metadata (e.g. MediaRecorder webm) */
  attach: (el: HTMLMediaElement | null, fallbackDuration?: number) => void
  seek: (t: number, play?: boolean) => void
  playRange: (start: number, end: number) => void
  toggle: () => void
  skip: (delta: number) => void
  setRate: (rate: number) => void
}

let detach: (() => void) | null = null

export const usePlayer = create<PlayerState>()((set, get) => ({
  media: null,
  currentTime: 0,
  duration: 0,
  playing: false,
  error: false,
  rate: 1,
  stopAt: null,

  attach: (el, fallbackDuration = 0) => {
    detach?.()
    detach = null
    set({ media: el, currentTime: 0, duration: fallbackDuration, playing: false, error: false, stopAt: null })
    if (!el) return
    el.playbackRate = get().rate

    let raf = 0
    const sync = (): void => {
      const t = el.currentTime
      const { stopAt } = get()
      if (stopAt !== null && t >= stopAt) {
        el.pause()
        set({ stopAt: null })
      }
      set({ currentTime: t })
    }
    // rAF while playing gives smooth word highlighting (timeupdate only fires ~4×/s)
    const tick = (): void => {
      sync()
      if (!el.paused) raf = requestAnimationFrame(tick)
    }
    const readDuration = (): void => set({ duration: Number.isFinite(el.duration) ? el.duration : fallbackDuration })
    const handlers: [string, () => void][] = [
      [
        'play',
        () => {
          set({ playing: true })
          cancelAnimationFrame(raf)
          raf = requestAnimationFrame(tick)
        }
      ],
      [
        'pause',
        () => {
          cancelAnimationFrame(raf)
          set({ playing: false, currentTime: el.currentTime })
        }
      ],
      // 窗口最小化或被盖住时没有动画帧，靠它更新位置，并让“播放这一句”在句尾停下
      ['timeupdate', sync],
      ['error', () => set({ error: true })],
      ['seeked', () => set({ currentTime: el.currentTime })],
      ['loadedmetadata', readDuration],
      ['durationchange', readDuration]
    ]
    for (const [name, fn] of handlers) el.addEventListener(name, fn)
    if (el.error) set({ error: true })
    if (el.readyState >= 1) readDuration()

    detach = () => {
      cancelAnimationFrame(raf)
      for (const [name, fn] of handlers) el.removeEventListener(name, fn)
    }
  },

  seek: (t, play = false) => {
    const el = get().media
    if (!el) return
    const max = Number.isFinite(el.duration) ? el.duration : t
    el.currentTime = Math.max(0, Math.min(t, max))
    set({ currentTime: el.currentTime, stopAt: null })
    if (play) void el.play().catch(() => {})
  },

  playRange: (start, end) => {
    const el = get().media
    if (!el) return
    el.currentTime = start
    set({ stopAt: end, currentTime: start })
    void el.play().catch(() => {})
  },

  toggle: () => {
    const el = get().media
    if (!el) return
    if (el.paused) void el.play().catch(() => {})
    else el.pause()
  },

  skip: (delta) => get().seek(get().currentTime + delta),

  setRate: (rate) => {
    const el = get().media
    if (el) el.playbackRate = rate
    set({ rate })
  }
}))
