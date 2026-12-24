import { create } from 'zustand'
import { resolveSources } from '@shared/download'
import { prepareToLeave } from '@/lib/leave'
import type { UpdateError, UpdateSnapshot } from '@shared/update'
import { useSettings } from './settings'

/**
 * 应用更新的界面状态。检查、下载、安装都在主进程（src/main/updater.ts），这里只同步其状态并控制更新对话框：
 * - 检查到新版本（版本信息已全部取得）时自动弹出对话框，由用户选择自动更新 / 手动更新 / 以后再说
 * - 选择“以后再说”后，本次运行中不再为同一版本自动弹出（设置页仍可查看）
 * 浏览器调试模式没有 window.audioer，snapshot 始终为 null。
 */
interface UpdateStore {
  snapshot: UpdateSnapshot | null
  dialogOpen: boolean
  /** 本次运行中选择了“以后再说”的版本 */
  dismissed: string | null
  /** 订阅主进程状态；返回取消订阅函数 */
  init(): () => void
  openDialog(): void
  /** 关闭对话框；对应的版本本次运行中不再自动弹出 */
  later(): void
  /** 手动检查（设置页）：有新版本时打开对话框 */
  check(): Promise<void>
  setAutoCheck(enabled: boolean): Promise<void>
  /** 下载安装程序：经“设置 → 下载”中的 GitHub 下载源 */
  download(): Promise<void>
  cancelDownload(): Promise<void>
  /** 运行安装程序（成功启动后应用退出） */
  install(): Promise<{ ok: boolean; error?: UpdateError }>
  openPage(): Promise<void>
}

export const useUpdate = create<UpdateStore>()((set, get) => {
  const apply = (snapshot: UpdateSnapshot): void => {
    const { state } = snapshot
    // 自动检查发现新版本：弹出对话框（已选择“以后再说”的版本不再弹出）
    const prompt = state.status === 'available' && state.release.version !== get().dismissed && !get().dialogOpen
    set({ snapshot, ...(prompt ? { dialogOpen: true } : {}) })
  }

  return {
    snapshot: null,
    dialogOpen: false,
    dismissed: null,

    init() {
      const bridge = window.audioer?.update
      if (!bridge) return () => undefined
      void bridge.get().then(apply)
      return bridge.onState(apply)
    },

    openDialog: () => set({ dialogOpen: true }),

    later() {
      const state = get().snapshot?.state
      const version = state && 'release' in state ? state.release?.version : undefined
      set({ dialogOpen: false, dismissed: version ?? get().dismissed })
    },

    async check() {
      const bridge = window.audioer?.update
      if (!bridge) return
      // 手动检查：即使之前选择过“以后再说”也弹出
      set({ dismissed: null })
      const snapshot = await bridge.check()
      set({ snapshot, ...(snapshot.state.status === 'available' ? { dialogOpen: true } : {}) })
    },

    async setAutoCheck(enabled) {
      const snapshot = await window.audioer?.update.setAutoCheck(enabled)
      if (snapshot) set({ snapshot })
    },

    async download() {
      const proxy = resolveSources(useSettings.getState().download).githubProxy
      await window.audioer?.update.download(proxy)
    },

    async cancelDownload() {
      await window.audioer?.update.cancelDownload()
    },

    async install() {
      const bridge = window.audioer?.update
      if (!bridge) return { ok: false }
      // 安装时应用会被直接结束：先保存内容；用户取消时不算失败，不提示错误
      if (!(await prepareToLeave('install'))) return { ok: false }
      return bridge.install()
    },

    async openPage() {
      const state = get().snapshot?.state
      const url = state && 'release' in state ? state.release?.url : undefined
      await window.audioer?.update.openPage(url)
    }
  }
})
