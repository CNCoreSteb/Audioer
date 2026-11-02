import { Component, type ErrorInfo, type ReactNode } from 'react'
import i18n from '@/i18n'
import { describeError } from '@shared/errors'
import { reportError } from '@/lib/errors'

interface Props {
  children: ReactNode
  /** 出错时显示的内容；不传则显示整页错误提示（带重新加载） */
  fallback?: ReactNode
  /** 用于日志中区分出错位置 */
  name?: string
}

interface State {
  error: Error | null
}

/**
 * 捕获子树中的渲染 / effect 异常。没有它时，任何一个组件抛出异常都会让 React 卸载整个界面（白屏）。
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 交给全局异常提示（弹出提示 + 可查看详情），附上组件栈便于定位
    reportError('render', error, `位置：${this.props.name ?? '-'}
组件栈：${info.componentStack ?? ''}`)
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    if (this.props.fallback !== undefined) return this.props.fallback
    const t = i18n.t.bind(i18n)
    // 堆栈第一行本身就是“类型: 消息”，直接使用，避免重复
    const detail = describeError(error).detail
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="w-full max-w-lg">
          <h1 className="text-lg font-semibold">{t('app.crashTitle')}</h1>
          <p className="text-muted-foreground mt-1 text-sm">{t('app.crashHint')}</p>
          <pre className="bg-muted mt-4 max-h-60 overflow-auto rounded-md p-3 font-mono text-[11px] whitespace-pre-wrap">{detail}</pre>
          <div className="mt-4 flex gap-2">
            <button
              className="bg-primary text-primary-foreground h-9 rounded-md px-4 text-sm font-medium"
              onClick={() => window.location.reload()}
            >
              {t('app.reload')}
            </button>
            <button
              className="h-9 rounded-md border px-4 text-sm"
              onClick={() => void navigator.clipboard.writeText(detail)}
            >
              {t('app.copyError')}
            </button>
          </div>
        </div>
      </div>
    )
  }
}
