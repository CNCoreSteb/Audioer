import { toast } from 'sonner'
import { create } from 'zustand'
import type { LlmState } from '@shared/types'
import i18n from '@/i18n'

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

export const useLlm = create<LlmStore>()((set) => ({
  state: null,
  set: (state) => {
    set({ state })
    notifyLowVram(state)
  }
}))
