/** 全局异常上报（各窗口与主进程 -> 主窗口统一展示）。 */

export type ErrorSource =
  | 'renderer' // 主窗口中未捕获的异常 / 未处理的 Promise 拒绝
  | 'render' // React 组件渲染出错（ErrorBoundary 捕获）
  | 'overlay' // 悬浮字幕窗
  | 'main' // Electron 主进程
  | 'backend' // Python 后端意外退出等

export interface ErrorReport {
  id: string
  source: ErrorSource
  /** 一行概要（错误类型 + 消息） */
  message: string
  /** 完整详情：堆栈、组件栈、附加信息 */
  detail: string
  /** 毫秒时间戳 */
  time: number
}

/** 浏览器 / 运行时的已知无害噪音，不提示用户 */
const IGNORED = [
  /ResizeObserver loop (limit exceeded|completed with undelivered notifications)/i,
  /^AbortError\b/,
  /The operation was aborted|signal is aborted/i
]

export function isIgnorableError(message: string): boolean {
  return IGNORED.some((re) => re.test(message))
}

/** 把任意抛出值（Error / 字符串 / 对象）整理成上报内容。 */
export function describeError(value: unknown, extra?: string): { message: string; detail: string } {
  let message: string
  let detail: string
  if (value instanceof Error) {
    message = `${value.name}: ${value.message}`
    detail = value.stack ?? message
    if (value.cause !== undefined) detail += `\n\nCaused by: ${describeError(value.cause).detail}`
  } else if (typeof value === 'string') {
    message = value
    detail = value
  } else {
    try {
      message = JSON.stringify(value)
    } catch {
      message = String(value)
    }
    detail = message
  }
  if (extra) detail += `\n\n${extra}`
  return { message: message.split('\n')[0].slice(0, 300), detail }
}

let counter = 0

export function makeReport(source: ErrorSource, value: unknown, extra?: string): ErrorReport {
  const { message, detail } = describeError(value, extra)
  return { id: `${Date.now().toString(36)}-${(counter++).toString(36)}`, source, message, detail, time: Date.now() }
}
