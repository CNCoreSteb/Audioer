import { useLive } from '@/store/live'
import { discardAllPendingSaves, flushPendingSaves } from '@/store/tasks'
import { askUnsaved } from '@/store/unsaved'

/**
 * 提交正在输入的内容：字幕编辑框在失去焦点时才写入任务，直接关闭窗口或换掉任务列表会丢掉这一行。
 * within 限定输入框所在的元素（CSS 选择器），避免打断用户在别处的输入。
 */
export function commitActiveEdit(within?: string): void {
  const el = document.activeElement
  if (el instanceof HTMLElement && (!within || el.closest(within))) el.blur()
}

/** 保存还没写入后端的字幕修改；保存不了时询问是否放弃。返回 false 表示用户取消了操作 */
export async function saveEdits(reason: 'close' | 'install' | 'dataDir'): Promise<boolean> {
  if (await flushPendingSaves()) return true
  if ((await askUnsaved({ kind: 'edits', reason })) !== 'discard') return false
  discardAllPendingSaves()
  return true
}

/**
 * 关闭应用 / 安装更新之前的收尾：保存还没写入后端的字幕修改，处理未保存的实时转写记录。
 * 返回 false 表示用户取消了操作。
 */
export async function prepareToLeave(reason: 'close' | 'install'): Promise<boolean> {
  commitActiveEdit()
  if (!(await useLive.getState().resolveUnsaved(reason))) return false
  return saveEdits(reason)
}
