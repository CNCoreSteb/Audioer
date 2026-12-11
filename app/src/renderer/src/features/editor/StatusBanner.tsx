import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Clock, Languages, Loader2, RotateCcw, SlidersHorizontal, X, XCircle } from 'lucide-react'
import type { Task } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { api } from '@/lib/api'
import { formatDuration } from '@/lib/format'
import { autoTranslator } from '@/lib/translator'
import { cn } from '@/lib/utils'
import { isActive } from '@/store/tasks'
import { useUi } from '@/store/ui'
import { cancelTask } from '@/features/queue/task-actions'

/**
 * Progress / waiting / failure strip shown above the transcript while the task isn't done,
 * and the translation progress / result strip once it is.
 */
export function StatusBanner({ task }: { task: Task }): React.JSX.Element | null {
  const { t } = useTranslation()
  const openDialog = useUi((s) => s.openTaskDialog)

  const cancelling = !!task.cancelRequested
  // 点击取消后立即变为“正在取消…”（按钮禁用）；处理中的任务要等当前这一段推理结束才停下
  const cancelButton = (
    <Button
      variant="ghost"
      size="sm"
      className="h-7 gap-1.5 text-xs"
      disabled={cancelling}
      onClick={() => void cancelTask(task)}
    >
      {cancelling && <Loader2 className="size-3 animate-spin" />}
      {cancelling ? t('task.cancelling') : t('editor.cancel')}
    </Button>
  )

  if (isActive(task)) {
    const duration = task.media.duration
    const eta = duration && task.speed ? ((1 - task.progress) * duration) / task.speed : undefined
    return (
      <div className="bg-primary/[0.04] border-b px-4 py-3">
        <div className="flex items-center gap-3">
          <Loader2 className={cn('size-4 animate-spin', cancelling ? 'text-muted-foreground' : 'text-primary')} />
          <span className="text-sm font-medium">{cancelling ? t('task.cancelling') : t(`status.${task.status}`)}</span>
          <span className="text-muted-foreground font-mono text-xs tabular-nums">{Math.round(task.progress * 100)}%</span>
          {cancelling ? (
            <span className="text-muted-foreground truncate text-xs">{t('task.cancellingHint')}</span>
          ) : (
            <>
              {task.speed !== undefined && task.status === 'transcribing' && (
                <span className="text-muted-foreground text-xs">{t('editor.speed', { speed: task.speed.toFixed(0) })}</span>
              )}
              {eta !== undefined && eta > 1 && (
                <span className="text-muted-foreground text-xs">{t('editor.progressEta', { eta: formatDuration(eta) })}</span>
              )}
            </>
          )}
          <div className="flex-1" />
          {cancelButton}
        </div>
        <Progress value={task.progress * 100} className={cn('mt-2.5 h-1.5', cancelling && 'opacity-40')} />
      </div>
    )
  }

  if (task.status === 'queued') {
    return (
      <Banner icon={<Clock className="text-muted-foreground size-4" />} text={t('editor.waiting')}>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 gap-1.5 text-xs"
          disabled={cancelling}
          onClick={() => openDialog({ kind: 'retranscribe', taskId: task.id })}
        >
          <SlidersHorizontal className="size-3" />
          {t('task.editSettings')}
        </Button>
        {cancelButton}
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
        {/* 失败多半与设置有关（模型未下载、语言选错等）：可以直接改设置后重试 */}
        <Button
          variant="ghost"
          size="sm"
          className="h-7 gap-1.5 text-xs"
          onClick={() => openDialog({ kind: 'retranscribe', taskId: task.id })}
        >
          <SlidersHorizontal className="size-3" />
          {t('task.editSettings')}
        </Button>
        <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={() => void api.retryTask(task.id, undefined, autoTranslator(task.options))}>
          <RotateCcw className="size-3" />
          {t('editor.retry')}
        </Button>
      </Banner>
    )
  }

  // 转写已完成：显示翻译状态（任务切换时组件随编辑器重建，“关闭”只在本次查看中有效）
  return <TranslationBanner key={`${task.id}:${task.translation?.status}`} task={task} />
}

function TranslationBanner({ task }: { task: Task }): React.JSX.Element | null {
  const { t } = useTranslation()
  const openDialog = useUi((s) => s.openTaskDialog)
  const [dismissed, setDismissed] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const tr = task.translation
  if (!tr || tr.status === 'done' || dismissed) return null
  const lang = t(`lang.${tr.target}`)

  if (tr.status === 'running') {
    return (
      <div className="bg-primary/[0.04] border-b px-4 py-3">
        <div className="flex items-center gap-3">
          <Loader2 className="text-primary size-4 animate-spin" />
          <span className="text-sm font-medium">{t('task.translating', { lang })}</span>
          <span className="text-muted-foreground font-mono text-xs tabular-nums">{Math.round(tr.progress * 100)}%</span>
          <span className="text-muted-foreground truncate text-xs">{t('task.editingLocked')}</span>
          <div className="flex-1" />
          {/* 请求发出后立即禁用并显示“正在取消…”，直到后端推送翻译已取消 */}
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 text-xs"
            disabled={cancelling}
            onClick={() => {
              setCancelling(true)
              api.cancelTranslation(task.id).catch(() => setCancelling(false))
            }}
          >
            {cancelling && <Loader2 className="size-3 animate-spin" />}
            {cancelling ? t('task.cancelling') : t('task.cancelTranslation')}
          </Button>
        </div>
        <Progress value={tr.progress * 100} className="mt-2.5 h-1.5" />
      </div>
    )
  }

  const failed = tr.status === 'failed'
  const total = task.segments.length
  const translated = task.segments.filter((s) => s.translation).length
  return (
    <Banner
      tone={failed ? 'error' : 'muted'}
      icon={failed ? <AlertCircle className="text-destructive size-4" /> : <Languages className="text-muted-foreground size-4" />}
      text={`${failed ? t('task.translationFailed') : t('task.translationCancelled')} · ${t('task.translatedCount', { done: translated, total })}`}
      detail={tr.error}
    >
      <Button
        variant="outline"
        size="sm"
        className="h-7 gap-1.5 text-xs"
        onClick={() => openDialog({ kind: 'translate', taskId: task.id })}
      >
        <Languages className="size-3" />
        {t('task.retranslate')}
      </Button>
      <Button variant="ghost" size="icon" className="size-7" onClick={() => setDismissed(true)} aria-label={t('common.close')}>
        <X className="size-3.5" />
      </Button>
    </Banner>
  )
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
        {props.detail && (
          <div className="text-muted-foreground truncate font-mono text-xs" title={props.detail}>
            {props.detail}
          </div>
        )}
      </div>
      {props.children}
    </div>
  )
}
