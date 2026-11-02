import { useTranslation } from 'react-i18next'
import { AlertCircle, Clock, Loader2, RotateCcw, XCircle } from 'lucide-react'
import type { Task } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { api } from '@/lib/api'
import { formatDuration } from '@/lib/format'
import { isActive } from '@/store/tasks'

/** Progress / waiting / failure strip shown above the transcript while the task isn't done. */
export function StatusBanner({ task }: { task: Task }): React.JSX.Element | null {
  const { t } = useTranslation()

  if (isActive(task)) {
    const duration = task.media.duration
    const eta = duration && task.speed ? ((1 - task.progress) * duration) / task.speed : undefined
    return (
      <div className="bg-primary/[0.04] border-b px-4 py-3">
        <div className="flex items-center gap-3">
          <Loader2 className="text-primary size-4 animate-spin" />
          <span className="text-sm font-medium">{t(`status.${task.status}`)}</span>
          <span className="text-muted-foreground font-mono text-xs tabular-nums">{Math.round(task.progress * 100)}%</span>
          {task.speed !== undefined && task.status === 'transcribing' && (
            <span className="text-muted-foreground text-xs">{t('editor.speed', { speed: task.speed.toFixed(0) })}</span>
          )}
          {eta !== undefined && eta > 1 && (
            <span className="text-muted-foreground text-xs">{t('editor.progressEta', { eta: formatDuration(eta) })}</span>
          )}
          <div className="flex-1" />
          <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => void api.cancelTask(task.id)}>
            {t('editor.cancel')}
          </Button>
        </div>
        <Progress value={task.progress * 100} className="mt-2.5 h-1.5" />
      </div>
    )
  }

  if (task.status === 'queued') {
    return (
      <Banner icon={<Clock className="text-muted-foreground size-4" />} text={t('editor.waiting')}>
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => void api.cancelTask(task.id)}>
          {t('editor.cancel')}
        </Button>
      </Banner>
    )
  }

  if (task.status === 'failed' || task.status === 'cancelled') {
    const failed = task.status === 'failed'
    return (
      <Banner
        tone={failed ? 'error' : 'muted'}
        icon={
          failed ? <AlertCircle className="text-destructive size-4" /> : <XCircle className="text-muted-foreground size-4" />
        }
        text={failed ? t('editor.failed') : t('editor.cancelled')}
        detail={task.error}
      >
        <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={() => void api.retryTask(task.id)}>
          <RotateCcw className="size-3" />
          {t('editor.retry')}
        </Button>
      </Banner>
    )
  }

  return null
}

function Banner(props: {
  icon: React.ReactNode
  text: string
  detail?: string
  tone?: 'muted' | 'error'
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className={`flex items-center gap-3 border-b px-4 py-3 ${props.tone === 'error' ? 'bg-destructive/[0.06]' : ''}`}>
      {props.icon}
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{props.text}</div>
        {props.detail && <div className="text-muted-foreground truncate font-mono text-xs">{props.detail}</div>}
      </div>
      {props.children}
    </div>
  )
}
