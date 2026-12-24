import { create } from 'zustand'

/** 为什么要处理未保存的内容：开始新的实时转写 / 关闭应用 / 安装更新 */
export type LeaveReason = 'start' | 'close' | 'install'

/** live：实时转写记录还没有保存为任务；edits：字幕修改没能写入后端 */
export interface UnsavedPrompt {
  kind: 'live' | 'edits'
  reason: LeaveReason
}

export type UnsavedChoice = 'save' | 'discard' | 'cancel'

interface UnsavedStore {
  prompt: UnsavedPrompt | null
  answer: (choice: UnsavedChoice) => void
}

let resolvePrompt: ((choice: UnsavedChoice) => void) | null = null

/** “内容还没有保存”对话框的状态，全局只有一个，由 UnsavedDialog 渲染 */
export const useUnsaved = create<UnsavedStore>()((set) => ({
  prompt: null,
  answer: (choice) => {
    const resolve = resolvePrompt
    resolvePrompt = null
    set({ prompt: null })
    resolve?.(choice)
  }
}))

/** 询问用户如何处理；已有一个询问时（如等待选择期间又点了关闭窗口）先按取消处理它 */
export function askUnsaved(prompt: UnsavedPrompt): Promise<UnsavedChoice> {
  useUnsaved.getState().answer('cancel')
  return new Promise((resolve) => {
    resolvePrompt = resolve
    useUnsaved.setState({ prompt })
  })
}
