import { create } from 'zustand'
import type { BackendState } from '@shared/backend'
import i18n from '@/i18n'
import { connectBackend, goOffline } from '@/lib/api'
import { reportError } from '@/lib/errors'

interface BackendStore {
  /** 主进程报告的托管后端状态；浏览器调试模式下为 null */
  state: BackendState | null
  /** 已连上（api 已切换为真实后端） */
  connected: boolean
  /** 每次切换后端实现时 +1，用于触发重新订阅与刷新 */
  apiVersion: number
  /**
   * 启动阶段已结束：首次连上后端，或用户在启动失败时选择先进入应用。
   * 之后后端重启 / 出错只在标题栏显示状态，不再回到启动页。
   */
  launched: boolean
  apply: (state: BackendState) => Promise<void>
  skipLaunch: () => void
}

export const useBackend = create<BackendStore>()((set, get) => ({
  state: null,
  connected: false,
  apiVersion: 0,
  launched: false,

  apply: async (state) => {
    const prev = get().state
    set({ state })
    // 后端意外退出 / 启动失败：弹出异常提示（标题栏同时显示状态）。
    // 启动阶段由启动页完整显示原因与日志，不再重复弹出
    if (state.status === 'error' && prev?.status !== 'error' && get().launched) {
      reportError('backend', state.error ?? 'backend error')
    }
    if (state.status === 'running' || state.status === 'external') {
      const ok = await connectBackend(state.url, state.token)
      // 连接期间状态可能已变化（例如又被重启），以最新状态为准
      if (get().state?.url !== state.url) return
      set((s) => ({
        connected: ok,
        apiVersion: ok && !s.connected ? s.apiVersion + 1 : s.apiVersion,
        launched: s.launched || ok
      }))
    } else if (get().connected) {
      goOffline()
      set((s) => ({ connected: false, apiVersion: s.apiVersion + 1 }))
    }
  },

  skipLaunch: () => set({ launched: true })
}))

/** 桌面版：跟随主进程的后端状态（启动 / 重启 / 退出 / 出错）。 */
/** 后端状态的文字（标题栏、设置共用）：运行环境增量更新时显示“更新”而不是“安装” */
export function backendStatusText(state: BackendState): string {
  if (state.install?.update && state.status === 'setup') return i18n.t('backend.status.setupUpdate')
  if (state.install?.update && state.status === 'installing') return i18n.t('backend.status.installingUpdate')
  return i18n.t(`backend.status.${state.status}`)
}

export function initBackend(): () => void {
  const bridge = window.audioer
  if (!bridge || bridge.demo) return () => {}
  void bridge.backend.getState().then((s) => useBackend.getState().apply(s))
  return bridge.backend.onState((s) => void useBackend.getState().apply(s))
}
