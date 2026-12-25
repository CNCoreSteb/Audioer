import { create } from 'zustand'
import { toast } from 'sonner'
import type { LiveConfig, LiveEvent, LiveSegment, LiveTranslationSettings } from '@shared/realtime'
import i18n from '@/i18n'
import { api, type LiveSession } from '@/lib/api'
import { AudioCapture, CaptureError, type CaptureErrorCode } from '@/lib/audio/capture'
import { meterLevel } from '@/lib/audio/pcm'
import { fileToPicked, isElectron } from '@/lib/platform'
import { useModels } from './models'
import { useSettings } from './settings'
import { useTasks } from './tasks'
import { askUnsaved, type LeaveReason } from './unsaved'
import { currentTranslator } from '@/lib/translator'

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
  /** 即将丢弃当前记录（开始新的转写、关闭应用等）时询问用户；返回 false 表示取消，不要继续 */
  resolveUnsaved: (reason: LeaveReason) => Promise<boolean>
  saveAsTask: () => Promise<string | null>
  setOverlayOpen: (open: boolean) => void
}

let capture: AudioCapture | null = null
let session: LiveSession | null = null
/** 会话进行中监听翻译设置的变化（见 watchTranslation），会话结束时取消 */
let unwatchTranslation: (() => void) | null = null
/** 会话被后端结束或连接断开（不是用户点击停止） */
let sessionLost = false
/** 会话中出现过错误（识别失败、等待结果超时等）：录音里可能有没识别出来的内容 */
let sessionFailed = false
/** 这次会话在录音 */
let recordingOn = false
/** 正在进行的停止操作：重复调用 stop 时等待同一次 */
let stopping: Promise<void> | null = null
/** 正在进行的保存：重复点击保存、保存期间关闭窗口时等待同一次，否则会生成重复的任务 */
let saving: { session: FinishedSession; done: Promise<string> } | null = null

/** 关闭应用等流程中等待保存的时间：后端卡住时不能让用户一直等下去（窗口也关不掉） */
const SAVE_TIMEOUT = 15_000

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(i18n.t('unsaved.saveTimeout'))), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** 当前的翻译设置：开关、目标语言与翻译服务。开始会话与会话中途更新共用 */
function translationSettings(): LiveTranslationSettings {
  const { live, translation } = useSettings.getState()
  return {
    translation: { enabled: live.translate, target: live.target, engine: translation.engine },
    // 非敏感的翻译服务配置；API Key 由主进程单独同步给后端
    translator: currentTranslator()
  }
}

function buildConfig(): LiveConfig {
  const { live } = useSettings.getState()
  return {
    language: live.language,
    modelId: live.modelId,
    endpointMs: live.endpointMs,
    prompt: live.prompt,
    ...translationSettings()
  }
}

/**
 * 会话进行中翻译设置变了（切换翻译开关、改目标语言，或在设置页换翻译服务 / 模型）就告诉后端：
 * 之后的句子按新设置翻译，开启内置翻译时后端随即加载翻译模型。翻译开关在转写进行中也能操作，
 * 只在开始时随配置发送会导致中途打开翻译不生效。sent 为开始会话时发送的设置；返回取消监听的函数。
 */
function watchTranslation(sent: LiveTranslationSettings): () => void {
  // 只比较翻译相关的两项（sent 可能是整份 LiveConfig），键的顺序与 translationSettings() 一致
  let last = JSON.stringify({ translation: sent.translation, translator: sent.translator })
  const check = (): void => {
    const next = translationSettings()
    const key = JSON.stringify(next)
    if (key === last) return
    last = key
    session?.updateTranslation(next)
  }
  // 翻译服务用的内置模型取决于已安装的模型（resolveBuiltinModel），模型列表变化也要检查
  const unsubscribe = [useSettings.subscribe(check), useModels.subscribe(check)]
  check() // 等后端就绪期间设置可能已经变了
  return () => unsubscribe.forEach((u) => u())
}

function stopWatchingTranslation(): void {
  unwatchTranslation?.()
  unwatchTranslation = null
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
        sessionFailed = true
        set({ error: 'backend', errorDetail: e.message })
        break
      case 'ended':
        // 正常停止时状态已是 stopping；还在转写就收到，说明连接断开了：结束采集并保留已有内容。
        // 仍在 starting（等待选择音源等）时由 start 检查 sessionLost
        if (get().status === 'stopping') break
        sessionLost = true
        void get().stop()
        break
    }
  }

  const finishSession = async (): Promise<void> => {
    set({ status: 'stopping' })
    stopWatchingTranslation()
    const startedAt = get().startedAt ?? Date.now()
    const recording = (await capture?.stop()) ?? null
    capture = null
    // 录音到此为止：之后等剩余识别与翻译的时间（外部服务可能要十几秒）不算在时长里
    const duration = (Date.now() - startedAt) / 1000
    await session?.stop()
    session = null
    const { segments } = get()
    set({
      status: 'idle',
      partial: null,
      level: 0,
      // 正常停止却没有字幕说明没有人说话，不必保留；连接断开或识别出错时录音里可能有还没识别的内容，保存后可重新转写
      finished:
        segments.length || (recording && (sessionLost || sessionFailed))
          ? {
              segments,
              recording,
              duration,
              startedAt,
              language: useSettings.getState().live.language
            }
          : null
    })
  }

  const saveSession = async (f: FinishedSession): Promise<string> => {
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
    // The session now lives on as a task; start the live view fresh.
    // 保存期间已经开始了新的会话时，界面上是新会话的内容，不能清空
    if (get().finished === f) set({ finished: null, segments: [], partial: null })
    return task.id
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
      if (get().finished) {
        if (!(await get().resolveUnsaved('start'))) return
        if (get().status !== 'idle') return // 等待选择期间已经开始
      }
      const { live } = useSettings.getState()
      sessionLost = false
      sessionFailed = false
      recordingOn = live.record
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
        const config = buildConfig()
        session = await api.startLive(config, onEvent)
        unwatchTranslation = watchTranslation(config)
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
        if (sessionLost) throw new Error(get().errorDetail ?? '')
        capture.onEnded(() => void get().stop())
        set({ status: 'running', startedAt: Date.now() })
      } catch (err) {
        stopWatchingTranslation()
        await capture?.stop().catch(() => {})
        await session?.stop().catch(() => {})
        session = null
        capture = null
        const code = err instanceof CaptureError ? err.code : 'backend'
        set({ status: 'idle', error: code, errorDetail: err instanceof Error ? err.message : String(err) })
      }
    },

    stop: async () => {
      if (get().status === 'running') {
        stopping = finishSession().finally(() => {
          stopping = null
        })
      }
      await stopping
    },

    clear: () => set({ segments: [], partial: null, finished: null, error: null, errorDetail: null }),

    resolveUnsaved: async (reason) => {
      // 这份记录正在保存时先等它完成（失败或超时则照常询问）
      if (saving && saving.session === get().finished) await withTimeout(saving.done, SAVE_TIMEOUT).catch(() => {})
      const { status, segments, partial, finished } = get()
      // 只有中间结果时也算有内容：后端收到 stop 会把它定稿，不询问就会直接丢掉这句话
      if (!finished && (status === 'idle' || !(segments.length || partial?.text.trim() || (recordingOn && sessionFailed)))) return true
      const choice = await askUnsaved({ kind: 'live', reason })
      if (choice !== 'save') return choice === 'discard'
      try {
        await get().stop() // 仍在转写时先结束，等剩余的句子定稿
        await withTimeout(get().saveAsTask(), SAVE_TIMEOUT)
        return true
      } catch (err) {
        toast.error(i18n.t('unsaved.saveFailed'), { description: err instanceof Error ? err.message : String(err) })
        return false
      }
    },

    saveAsTask: async () => {
      const session = get().finished
      if (!session) return null
      if (saving?.session !== session) {
        const current = { session, done: saveSession(session) }
        saving = current
        const clear = (): void => {
          if (saving === current) saving = null
        }
        current.done.then(clear, clear)
      }
      return saving!.done
    },

    setOverlayOpen: (open) => {
      set({ overlayOpen: open })
      void window.audioer?.overlay.setOpen(open)
    }
  }
})
