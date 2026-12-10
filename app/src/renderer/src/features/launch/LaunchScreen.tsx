import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Loader2, RotateCcw, ScrollText } from 'lucide-react'
import type { BackendState } from '@shared/backend'
import { Button } from '@/components/ui/button'
import { useBackend } from '@/store/backend'
// 与应用图标同一份源文件
import appIcon from '../../../../../resources/icon.svg'

/** 启动超过这么久（秒）后提示首次启动较慢 / 允许先进入应用 */
const SLOW_AFTER = 8
const SKIP_AFTER = 20

/**
 * 启动页：桌面版启动时等待托管后端就绪（或连上已有后端）后才进入主界面。
 * 启动失败时显示原因与日志，可重试，也可以先进入应用（例如到设置里检查数据目录）。
 */
export function LaunchScreen({ state }: { state: BackendState | null }): React.JSX.Element {
  const { t } = useTranslation()
  const failed = state?.status === 'error'
  const [startedAt, setStartedAt] = useState(() => Date.now())
  const [now, setNow] = useState(() => Date.now())
  const [logs, setLogs] = useState<string[]>([])
  const [showLogs, setShowLogs] = useState(false)

  // 每次（重新）进入启动中状态时重新计时
  useEffect(() => {
    if (state?.status === 'starting') setStartedAt(Date.now())
  }, [state?.status])

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  // 后端输出：启动中显示最后一行作为进度提示，失败时可展开查看
  useEffect(() => {
    const bridge = window.audioer
    if (!bridge) return
    let alive = true
    const load = (): void => {
      void bridge.backend.getLogs().then((lines) => alive && setLogs(lines))
    }
    load()
    const id = setInterval(load, 1000)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [])

  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  const lastLine = [...logs].reverse().find((l) => l.trim())
  const skip = (): void => useBackend.getState().skipLaunch()

  return (
    <div className="bg-background flex h-full flex-col" data-testid="launch-screen">
      {/* 顶部留出窗口拖动区域（系统窗口按钮由主进程绘制在右上角） */}
      <div className="drag-region h-11 shrink-0" />
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-8 pb-16">
        <img src={appIcon} alt="" draggable={false} className="size-20" />
        <h1 className="mt-4 text-2xl font-semibold tracking-tight">Audioer</h1>

        {!failed ? (
          <>
            <div className="text-muted-foreground mt-8 flex items-center gap-2 text-sm">
              <Loader2 className="text-primary size-4 animate-spin" />
              <span>{t('launch.starting')}</span>
              {seconds >= 3 && <span className="text-xs tabular-nums">{t('launch.elapsed', { seconds })}</span>}
            </div>
            {seconds >= SLOW_AFTER && <p className="text-muted-foreground mt-2 text-xs">{t('launch.slow')}</p>}
            {lastLine && (
              <p className="text-muted-foreground/70 mt-4 max-w-xl truncate font-mono text-[11px]" title={lastLine}>
                {lastLine}
              </p>
            )}
            {seconds >= SKIP_AFTER && (
              <Button variant="link" size="sm" className="mt-2 text-xs" onClick={skip} title={t('launch.skipHint')}>
                {t('launch.skip')}
              </Button>
            )}
          </>
        ) : (
          <div className="mt-8 w-full max-w-xl">
            <div className="text-destructive flex items-center gap-2 text-sm font-medium">
              <AlertCircle className="size-4" />
              {t('launch.failed')}
            </div>
            {state?.error && (
              <pre className="bg-muted mt-2 max-h-32 overflow-auto rounded-md p-3 font-mono text-[11px] whitespace-pre-wrap">
                {state.error}
              </pre>
            )}
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button className="gap-1.5" onClick={() => void window.audioer?.backend.restart()}>
                <RotateCcw className="size-3.5" />
                {t('launch.retry')}
              </Button>
              <Button variant="outline" className="gap-1.5" onClick={() => setShowLogs((v) => !v)}>
                <ScrollText className="size-3.5" />
                {t(showLogs ? 'launch.hideLogs' : 'launch.showLogs')}
              </Button>
              <Button variant="ghost" onClick={skip} title={t('launch.skipHint')}>
                {t('launch.skip')}
              </Button>
            </div>
            {showLogs && (
              <pre className="bg-muted mt-3 max-h-64 overflow-auto rounded-md p-3 font-mono text-[11px] whitespace-pre-wrap">
                {logs.slice(-200).join('\n') || '—'}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
