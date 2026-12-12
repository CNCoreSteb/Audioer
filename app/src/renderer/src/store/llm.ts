import { toast } from 'sonner'
import { create } from 'zustand'
import type { LlmState } from '@shared/types'
import i18n from '@/i18n'
import { api } from '@/lib/api'
import { formatSize } from '@/lib/format'

/** 内置推理服务（llama.cpp 推理程序 + llama-server）的状态，由后端 llm 事件推送更新 */
interface LlmStore {
  /** 未连接后端（或旧版后端没有该接口）时为 null */
  state: LlmState | null
  set: (state: LlmState | null) => void
}

/** 空闲显存不足的提示：每次加载模型只弹一次（加载中与运行中的状态推送都带着 lowVram） */
let lowVramShownFor: string | null = null

function notifyLowVram(state: LlmState | null): void {
  const s = state?.server
  if (!s?.lowVram || !s.modelId) {
    lowVramShownFor = null // 停止或显存充足：下次再遇到显存不足时重新提示
    return
  }
  const key = `${s.modelId}:${s.lowVram.freeMB}`
  if (key === lowVramShownFor) return
  lowVramShownFor = key
  toast.warning(i18n.t('llm.lowVramTitle'), { description: lowVramText(s.lowVram), duration: 10000 })
}

/** “约需 X GB、可用 Y GB …”的说明（模型页服务状态与提示共用） */
export function lowVramText(v: { needMB: number; freeMB: number }): string {
  const gb = (mb: number): string => (mb / 1024).toFixed(1)
  return i18n.t('llm.lowVram', { need: gb(v.needMB), free: gb(v.freeMB) })
}

/**
 * 推理程序随应用升级换了版本：之前装过旧版本（用过内置翻译）时自动安装新版本，装好后后端删除旧版本。
 * 每次运行只自动尝试一次，结束时提示结果；失败后在“模型”页手动重试。
 */
let runtimeAutoInstall: 'idle' | 'requested' | 'installing' | 'done' = 'idle'

function autoUpdateRuntime(state: LlmState | null): void {
  const r = state?.runtime
  if (!r) return
  if (runtimeAutoInstall === 'requested' || runtimeAutoInstall === 'installing') {
    // 安装在后台进行，结果经状态推送得知：installing → installed / error；
    // 请求发出后、开始安装前可能还会收到 missing 的推送，开始安装后又回到 missing 则是用户在“模型”页取消了
    if (r.status === 'installing') runtimeAutoInstall = 'installing'
    else if (r.status === 'installed') {
      runtimeAutoInstall = 'done'
      toast.success(i18n.t('llm.runtimeAutoUpdated', { version: r.version }))
    } else if (r.status === 'error') {
      runtimeAutoInstall = 'done'
      toast.error(i18n.t('llm.runtimeAutoUpdateFailed'), { description: r.error })
    } else if (r.status === 'missing' && runtimeAutoInstall === 'installing') runtimeAutoInstall = 'done'
    return
  }
  if (runtimeAutoInstall !== 'idle' || r.status !== 'missing' || !r.previousVersion) return
  runtimeAutoInstall = 'requested'
  toast.info(i18n.t('llm.runtimeAutoUpdate', { size: formatSize(r.sizeMB) }))
  void api.installLlmRuntime().catch((err: unknown) => {
    runtimeAutoInstall = 'done'
    toast.error(i18n.t('llm.runtimeAutoUpdateFailed'), { description: err instanceof Error ? err.message : String(err) })
  })
}

export const useLlm = create<LlmStore>()((set) => ({
  state: null,
  set: (state) => {
    set({ state })
    notifyLowVram(state)
    autoUpdateRuntime(state)
  }
}))
