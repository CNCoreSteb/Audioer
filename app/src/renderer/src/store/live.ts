import { create } from 'zustand'
import type { LiveConfig, LiveEvent, LiveSegment } from '@shared/realtime'
import { api, type LiveSession } from '@/lib/api'
import { AudioCapture, CaptureError, type CaptureErrorCode } from '@/lib/audio/capture'
import { meterLevel } from '@/lib/audio/pcm'
import { fileToPicked, isElectron } from '@/lib/platform'
import { useSettings } from './settings'
import { useTasks } from './tasks'

export type LiveStatus = 'idle' | 'starting' | 'running' | 'stopping'

interface FinishedSession {
  segments: LiveSegment[]
  recording: Blob | null
  duration: number
  startedAt: number
  language: LiveConfig['language']
}

interface LiveState {
  status: LiveStatus
  error: CaptureErrorCode | 'backend' | null
  errorDetail: string | null
  segments: LiveSegment[]
  partial: { text: string; start: number } | null
  /** 0–1 meter value, smoothed */
  level: number
  startedAt: number | null
  latencyMs: number | null
  /** The last stopped session, kept until saved or cleared */
  finished: FinishedSession | null
  overlayOpen: boolean
  start: () => Promise<void>
  stop: () => Promise<void>
  clear: () => void
  saveAsTask: () => Promise<string | null>
  setOverlayOpen: (open: boolean) => void
}

let capture: AudioCapture | null = null
let session: LiveSession | null = null

function buildConfig(): LiveConfig {
  const { live, translation } = useSettings.getState()
  return {
    language: live.language,
    modelId: live.modelId,
    endpointMs: live.endpointMs,
    prompt: live.prompt,
    translation: { enabled: live.translate, target: live.target, engine: translation.engine },
    // 非敏感的翻译服务配置；API Key 由主进程单独同步给后端
    translator:
      translation.engine === 'local'
        ? { engine: 'local', provider: 'openai-compatible', ...translation.local }
        : { engine: 'cloud', ...translation.cloud }
  }
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function sessionName(startedAt: number): string {
  const d = new Date(startedAt)
  return `live-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

export const useLive = create<LiveState>()((set, get) => {
  const onEvent = (e: LiveEvent): void => {
    switch (e.type) {
      case 'partial':
        set({ partial: { text: e.text, start: e.start } })
        break
      case 'final':
        set((s) => ({ segments: [...s.segments, e.segment], partial: null }))
        break
      case 'translation':
        set((s) => ({ segments: s.segments.map((x) => (x.id === e.id ? { ...x, translation: e.text } : x)) }))
        break
      case 'stats':
        set({ latencyMs: e.latencyMs })
        break
      case 'error':
        set({ error: 'backend', errorDetail: e.message })
        break
    }
  }

  return {
    status: 'idle',
    error: null,
    errorDetail: null,
    segments: [],
    partial: null,
    level: 0,
    startedAt: null,
    latencyMs: null,
    finished: null,
    overlayOpen: false,

    start: async () => {
      if (get().status !== 'idle') return
      const { live } = useSettings.getState()
      set({
        status: 'starting',
        error: null,
        errorDetail: null,
        segments: [],
        partial: null,
        level: 0,
        latencyMs: null,
        finished: null
      })
      try {
        session = await api.startLive(buildConfig(), onEvent)
        capture = await AudioCapture.start({
          source: live.source,
          micDeviceId: live.micDeviceId || undefined,
          record: live.record,
          onChunk: (pcm, rms) => {
            session?.sendAudio(pcm)
            // Fast attack, slow release
            const target = meterLevel(rms)
            const prev = get().level
            set({ level: target > prev ? target : prev * 0.8 + target * 0.2 })
          }
        })
        capture.onEnded(() => void get().stop())
        set({ status: 'running', startedAt: Date.now() })
      } catch (err) {
        await session?.stop().catch(() => {})
        session = null
        capture = null
        const code = err instanceof CaptureError ? err.code : 'backend'
        set({ status: 'idle', error: code, errorDetail: err instanceof Error ? err.message : String(err) })
      }
    },

    stop: async () => {
      if (get().status !== 'running') return
      set({ status: 'stopping' })
      const startedAt = get().startedAt ?? Date.now()
      const recording = (await capture?.stop()) ?? null
      capture = null
      await session?.stop()
      session = null
      const { segments } = get()
      set({
        status: 'idle',
        partial: null,
        level: 0,
        finished: segments.length
          ? {
              segments,
              recording,
              duration: (Date.now() - startedAt) / 1000,
              startedAt,
              language: useSettings.getState().live.language
            }
          : null
      })
    },

    clear: () => set({ segments: [], partial: null, finished: null, error: null, errorDetail: null }),

    saveAsTask: async () => {
      const f = get().finished
      if (!f) return null
      const name = sessionName(f.startedAt)
      let filePath: string | undefined
      if (f.recording && window.audioer) {
        filePath = await window.audioer.saveRecording(`${name}.webm`, new Uint8Array(await f.recording.arrayBuffer()))
      } else if (f.recording && !isElectron) {
        // Browser dev mode: keep it playable via an object URL
        filePath = fileToPicked(new File([f.recording], `${name}.webm`))?.path
      }
      const task = await api.importLiveSession({
        filePath,
        fileName: `${name}.webm`,
        duration: f.duration,
        language: f.language,
        segments: f.segments
      })
      useTasks.getState().select(task.id)
      // The session now lives on as a task; start the live view fresh
      set({ finished: null, segments: [], partial: null })
      return task.id
    },

    setOverlayOpen: (open) => {
      set({ overlayOpen: open })
      void window.audioer?.overlay.setOpen(open)
    }
  }
})
