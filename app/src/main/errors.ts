import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { isIgnorableError, makeReport, type ErrorReport } from '../shared/errors'

/**
 * 主进程侧的全局异常兜底：
 * - 主进程未捕获的异常 / 未处理的 Promise 拒绝 -> 发给主窗口弹出提示（无窗口时用原生对话框）
 * - 其它窗口（悬浮字幕）上报的异常 -> 转发给主窗口统一展示
 * - 界面进程崩溃 -> 原生对话框，可重新加载
 * 主窗口尚未加载完成时先缓存，加载后补发。
 */

let getMainWindow: () => BrowserWindow | null = () => null
let pending: ErrorReport[] = []

export function sendErrorToRenderer(report: ErrorReport): void {
  console.error(`[audioer:${report.source}] ${report.detail}`)
  if (isIgnorableError(report.message)) return
  const win = getMainWindow()
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
    win.webContents.send('error:show', report)
  } else {
    pending.push(report)
    if (pending.length > 20) pending = pending.slice(-20)
  }
}

export function installMainErrorHandlers(mainWindow: () => BrowserWindow | null): void {
  getMainWindow = mainWindow

  process.on('uncaughtException', (err) => {
    const report = makeReport('main', err)
    if (getMainWindow()) sendErrorToRenderer(report)
    // 没有窗口可以展示时（例如启动早期），退回原生对话框，避免异常被悄悄吞掉
    else if (app.isReady()) dialog.showErrorBox('Audioer', report.detail)
    else console.error(report.detail)
  })
  process.on('unhandledRejection', (reason) => sendErrorToRenderer(makeReport('main', reason)))

  // 其它窗口（悬浮字幕）上报的异常转给主窗口
  ipcMain.on('error:report', (_e, report: ErrorReport) => sendErrorToRenderer(report))
}

/** 主窗口创建后调用：加载完成后补发缓存的异常；界面进程崩溃时提示并可重新加载。 */
export function watchWindow(win: BrowserWindow): void {
  win.webContents.on('did-finish-load', () => {
    const queued = pending
    pending = []
    for (const r of queued) win.webContents.send('error:show', r)
  })
  win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return
    const report = makeReport('renderer', `界面进程意外退出（${details.reason}，退出码 ${details.exitCode}）`)
    console.error(report.detail)
    void dialog
      .showMessageBox(win, {
        type: 'error',
        title: 'Audioer',
        message: '界面进程意外退出',
        detail: `原因：${details.reason}\n退出码：${details.exitCode}\n\n已有数据不受影响，可以重新加载界面。`,
        buttons: ['重新加载', '关闭'],
        defaultId: 0
      })
      .then(({ response }) => {
        if (response === 0 && !win.isDestroyed()) {
          pending.push(report) // 重新加载后在界面里再提示一次，便于复制详情
          win.reload()
        }
      })
  })
}
