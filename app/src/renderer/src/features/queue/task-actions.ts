import { api } from '@/lib/api'
import { useSettings } from '@/store/settings'
import { discardPendingSave } from '@/store/tasks'
import { useUi, type TaskDialog } from '@/store/ui'

/** 本地日期（YYYY-MM-DD），用于“今日不再提示” */
export function todayKey(d = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 删除任务（不再确认）。等待中的字幕保存直接丢弃，避免删除后再保存报“任务不存在”。 */
export function deleteTask(taskId: string): Promise<void> {
  discardPendingSave(taskId)
  return api.removeTask(taskId)
}

// ---------------------------------------------------------------- 从下拉菜单打开对话框
//
// 菜单关闭时有退出动画，期间仍挂载；若此时就打开对话框，菜单项的指针离开事件会移动焦点，
// 对话框的焦点陷阱再把焦点拉回输入框并全选，打乱对话框设置的初始焦点 / 选区。
// 因此菜单项只记下要打开的对话框，等菜单真正卸载（onCloseAutoFocus）后再打开。

let pendingDialog: TaskDialog | null = null
let fallbackTimer: ReturnType<typeof setTimeout> | undefined

function flushPendingDialog(): void {
  clearTimeout(fallbackTimer)
  const dialog = pendingDialog
  pendingDialog = null
  if (dialog) useUi.getState().openTaskDialog(dialog)
}

/** 菜单项调用：菜单关闭后打开对话框 */
export function openDialogFromMenu(dialog: TaskDialog): void {
  pendingDialog = dialog
  clearTimeout(fallbackTimer)
  // 兜底：菜单因故没有触发关闭回调（例如所在的列表项被删除）时也要打开
  fallbackTimer = setTimeout(flushPendingDialog, 500)
}

/** 会打开对话框的下拉菜单都要用它作为 DropdownMenuContent 的 onCloseAutoFocus */
export function handleMenuCloseAutoFocus(e: Event): void {
  // 不把焦点还给触发按钮（对话框会自行设置焦点）
  e.preventDefault()
  flushPendingDialog()
}

/** 删除单个任务（菜单项调用）：当天勾选过“今日不再提示”时直接删除，否则先弹出确认 */
export function requestDeleteTask(taskId: string): void {
  if (useSettings.getState().skipDeleteConfirmDate === todayKey()) void deleteTask(taskId)
  else openDialogFromMenu({ kind: 'delete', taskId })
}

/** 接口错误的可读描述（ApiError 的消息已是中文原因） */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
