import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { TranscriptionOptions } from '@shared/types'
import { DEFAULT_MIRRORS, type DownloadSources } from '@shared/download'
import type {
  LiveConfig,
  LiveSource,
  OverlayPrefs,
  TargetLanguage,
  TranslationEngine,
  TranslationProfileSetting
} from '@shared/realtime'

export type ThemePref = 'system' | 'light' | 'dark'
export type UiLanguage = 'zh-CN' | 'en' | 'ja'
export type CloudProvider = 'openai-compatible' | 'deepl'

export interface LiveSettings {
  source: LiveSource
  micDeviceId: string
  language: LiveConfig['language']
  modelId: string
  endpointMs: number
  prompt: string
  translate: boolean
  target: TargetLanguage
  /** Keep a compressed recording so the session can be reopened in the editor */
  record: boolean
}

export interface TranslationSettings {
  engine: TranslationEngine
  /** 内置推理服务：选用的翻译模型 id；为空或未安装时用第一个已安装的翻译模型 */
  builtin: { modelId: string }
  /** Any OpenAI-compatible local server: Ollama, LM Studio, llama.cpp server, vLLM … */
  local: { baseUrl: string; model: string }
  cloud: { provider: CloudProvider; baseUrl: string; model: string }
  /** 翻译档案：auto 时内置模型用其绑定的档案，外部服务按模型名识别 */
  profile: TranslationProfileSetting
  /** 术语表原文，每行“原文 = 译文”（解析见 lib/glossary.ts）；保存原文以便编辑时不丢失未写完的行 */
  glossary: string
}

export interface SettingsState {
  theme: ThemePref
  uiLanguage: UiLanguage
  defaults: TranscriptionOptions
  /** Skip the options dialog when adding files and use `defaults` directly */
  skipNewTaskDialog: boolean
  /** Max line width for subtitle export, in CJK characters (Latin counts as 0.5) */
  maxLineWidth: number
  /** 全局下载源：直连 / 国内镜像（及各类资源的镜像选择），见 shared/download.ts */
  download: DownloadSources
  /** 模型下载线程数（大文件分段并行下载） */
  downloadThreads: number
  /** 仅浏览器调试模式使用；桌面版由主进程托管后端 */
  backendUrl: string
  followPlayback: boolean
  /** 转写页任务侧边栏宽度（px），拖动边缘调整 */
  taskSidebarWidth: number
  /** 勾选“今日不再提示”的日期（本地 YYYY-MM-DD）：当天删除单个任务不再确认 */
  skipDeleteConfirmDate: string | null
  live: LiveSettings
  translation: TranslationSettings
  overlay: OverlayPrefs
  set: (
    patch: Partial<Omit<SettingsState, 'set' | 'setDefaults' | 'setLive' | 'setTranslation' | 'setOverlay' | 'setDownload'>>
  ) => void
  setDefaults: (patch: Partial<TranscriptionOptions>) => void
  setLive: (patch: Partial<LiveSettings>) => void
  setTranslation: (patch: Partial<TranslationSettings>) => void
  setOverlay: (patch: Partial<OverlayPrefs>) => void
  setDownload: (patch: Partial<DownloadSources>) => void
}

function detectUiLanguage(): UiLanguage {
  const l = navigator.language.toLowerCase()
  if (l.startsWith('ja')) return 'ja'
  if (l.startsWith('zh')) return 'zh-CN'
  return 'en'
}

const uiLang = detectUiLanguage()

/** 任务侧边栏宽度：默认 / 最小 / 最大（px） */
export const TASK_SIDEBAR_DEFAULT = 288
export const TASK_SIDEBAR_MIN = 220
export const TASK_SIDEBAR_MAX = 520

export const useSettings = create<SettingsState>()(
  persist(
    (set) => ({
      theme: 'system',
      uiLanguage: uiLang,
      defaults: {
        modelId: 'auto',
        language: 'auto',
        task: 'transcribe',
        wordTimestamps: true,
        vad: true,
        prompt: ''
      },
      skipNewTaskDialog: false,
      maxLineWidth: 22,
      // 中文界面默认使用国内镜像，其他语言直连官方源
      download: { mode: uiLang === 'zh-CN' ? 'mirror' : 'direct', ...DEFAULT_MIRRORS },
      downloadThreads: 8,
      backendUrl: 'http://127.0.0.1:8765',
      followPlayback: true,
      taskSidebarWidth: TASK_SIDEBAR_DEFAULT,
      skipDeleteConfirmDate: null,
      live: {
        source: 'system',
        micDeviceId: '',
        language: 'auto',
        modelId: 'auto',
        endpointMs: 600,
        prompt: '',
        translate: true,
        target: uiLang === 'en' ? 'en' : uiLang === 'ja' ? 'ja' : 'zh',
        record: true
      },
      translation: {
        // 新安装默认用内置推理服务（在“模型”页下载翻译模型即可使用）；已有设置保持原来的选择
        engine: 'builtin',
        builtin: { modelId: '' },
        profile: 'auto',
        glossary: '',
        local: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b' },
        cloud: { provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: '' }
      },
      overlay: { fontSize: 26, opacity: 0.6, maxLines: 2, showOriginal: true, showTranslation: true },
      set: (patch) => set(patch),
      setDefaults: (patch) => set((s) => ({ defaults: { ...s.defaults, ...patch } })),
      setLive: (patch) => set((s) => ({ live: { ...s.live, ...patch } })),
      setTranslation: (patch) => set((s) => ({ translation: { ...s.translation, ...patch } })),
      setOverlay: (patch) => set((s) => ({ overlay: { ...s.overlay, ...patch } })),
      setDownload: (patch) => set((s) => ({ download: { ...s.download, ...patch } }))
    }),
    {
      name: 'audioer.settings',
      version: 2,
      // v1 -> v2 added live / translation / overlay; fill them from the defaults
      migrate: (persisted) => persisted as SettingsState,
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<SettingsState>
        return {
          ...current,
          ...p,
          live: { ...current.live, ...p.live },
          translation: { ...current.translation, ...p.translation },
          overlay: { ...current.overlay, ...p.overlay },
          download: { ...current.download, ...p.download }
        }
      }
    }
  )
)

// The overlay window shares localStorage with the main window; pick up changes made there.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === 'audioer.settings') void useSettings.persist.rehydrate()
  })
}
