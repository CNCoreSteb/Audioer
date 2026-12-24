import { useLive } from '@/store/live'
import { flushPendingSaves } from '@/store/tasks'
import { askUnsaved } from '@/store/unsaved'

/**
 * 关闭应用 / 安装更新之前的收尾：保存还没写入后端的字幕修改，处理未保存的实时转写记录。
 * 返回 false 表示用户取消了操作。
 */
export async function prepareToLeave(reason: 'close' | 'install'): Promise<boolean> {
  if (!(await useLive.getState().resolveUnsaved(reason))) return false
  if (await flushPendingSaves()) return true
  return (await askUnsaved({ kind: 'edits', reason })) === 'discard'
}
