import { create } from 'zustand'
import type { LlmState } from '@shared/types'

/** 内置推理服务（llama.cpp 推理程序 + llama-server）的状态，由后端 llm 事件推送更新 */
interface LlmStore {
  /** 未连接后端（或旧版后端没有该接口）时为 null */
  state: LlmState | null
  set: (state: LlmState | null) => void
}

export const useLlm = create<LlmStore>()((set) => ({
  state: null,
  set: (state) => set({ state })
}))
