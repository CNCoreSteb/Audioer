import { toast } from 'sonner'
import { create } from 'zustand'
import { isIgnorableError, makeReport, type ErrorReport, type ErrorSource } from '@shared/errors'
import i18n from '@/i18n'

/**
 * 渲染进程的全局异常兜底：任何未处理的异常都弹出提示（带“详情”），详情对话框显示完整堆栈。
 * 悬浮字幕窗不显示提示，而是经主进程转给主窗口统一展示。
 */

const isOverlay = (): boolean => window.location.hash === '#/overlay'
const MAX_REPORTS = 50
const DEDUPE_MS = 3000

interface ErrorStore {
  /** 最近的异常（新的在前） */
  reports: ErrorReport[]
  /** 正在查看详情的异常 */
  open: ErrorReport | null
  setOpen: (r: ErrorReport | null) => void
}

export const useErrors = create<ErrorStore>()((set) => ({
  reports: [],
  open: null,
  setOpen: (open) => set({ open })
}))

const lastShown = new Map<string, number>()

/** 在主窗口展示一条异常（来自本窗口、主进程或其它窗口）。 */
export function showReport(report: ErrorReport): void {
  if (isIgnorableError(report.message)) return
  // 同一异常短时间内只提示一次（例如每帧都抛出的错误），但都会记录
  const key = `${report.source}|${report.message}`
  const now = Date.now()
  const recent = (lastShown.get(key) ?? 0) > now - DEDUPE_MS
  lastShown.set(key, now)
  useErrors.setState((s) => ({ reports: [report, ...s.reports].slice(0, MAX_REPORTS) }))
  if (recent) return

  const t = i18n.t.bind(i18n)
  toast.error(`${t('errors.title')} · ${t(`errors.source.${report.source}`)}`, {
    id: report.id,
    description: report.message,
    duration: 10_000,
    action: { label: t('errors.details'), onClick: () => useErrors.getState().setOpen(report) }
  })
}

/** 上报一个异常：主窗口直接提示，悬浮字幕窗转交主进程。 */
export function reportError(source: ErrorSource, value: unknown, extra?: string): void {
  const report = makeReport(isOverlay() ? 'overlay' : source, value, extra)
  console.error(`[audioer:${report.source}]`, value, extra ?? '')
  if (isIgnorableError(report.message)) return
  if (isOverlay()) window.audioer?.reportError(report)
  else showReport(report)
}

let installed = false

/** 在应用启动时调用一次：捕获未处理的异常与 Promise 拒绝，并接收主进程转来的异常。 */
export function installGlobalErrorHandlers(): void {
  if (installed) return
  installed = true
  window.addEventListener('error', (e) => {
    const where = e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : undefined
    reportError('renderer', e.error ?? e.message, where)
  })
  window.addEventListener('unhandledrejection', (e) => reportError('renderer', e.reason))
  if (!isOverlay()) window.audioer?.onError((report) => showReport(report))
}
