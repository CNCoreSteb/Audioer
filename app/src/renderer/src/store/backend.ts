import { create } from 'zustand'
import type { BackendState } from '@shared/backend'
import { connectBackend, goOffline } from '@/lib/api'
import { reportError } from '@/lib/errors'

interface BackendStore {
  /** 主进程报告的托管后端状态；浏览器调试模式下为 null */
  state: BackendState | null
  /** 已连上（api 已切换为真实后端） */
  connected: boolean
  /** 每次切换后端实现时 +1，用于触发重新订阅与刷新 */
  apiVersion: number
  apply: (state: BackendState) => Promise<void>
}

export const useBackend = create<BackendStore>()((set, get) => ({
  state: null,
  connected: false,
  apiVersion: 0,

  apply: async (state) => {
    const prev = get().state
    set({ state })
    // 后端意外退出 / 启动失败：弹出异常提示（标题栏同时显示状态）
    if (state.status === 'error' && prev?.status !== 'error') reportError('backend', state.error ?? 'backend error')
    if (state.status === 'running' || state.status === 'external') {
      const ok = await connectBackend(state.url)
      // 连接期间状态可能已变化（例如又被重启），以最新状态为准
      if (get().state?.url !== state.url) return
      set((s) => ({ connected: ok, apiVersion: ok && !s.connected ? s.apiVersion + 1 : s.apiVersion }))
    } else if (get().connected) {
      goOffline()
      set((s) => ({ connected: false, apiVersion: s.apiVersion + 1 }))
    }
  }
}))

/** 桌面版：跟随主进程的后端状态（启动 / 重启 / 退出 / 出错）。 */
export function initBackend(): () => void {
  const bridge = window.audioer
  if (!bridge || bridge.demo) return () => {}
  void bridge.backend.getState().then((s) => useBackend.getState().apply(s))
  return bridge.backend.onState((s) => void useBackend.getState().apply(s))
}
