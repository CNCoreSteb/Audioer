import { memo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Clock,
  FileAudio,
  FileVideo,
  Loader2,
  MoreHorizontal,
  Plus,
  Trash2,
  XCircle
} from 'lucide-react'
import type { Task } from '@shared/types'
import { ResizeHandle } from '@/components/ResizeHandle'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { ScrollArea } from '@/components/ui/scroll-area'
import { formatDuration } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useAddFiles } from '@/hooks/use-add-files'
import { TASK_SIDEBAR_DEFAULT, TASK_SIDEBAR_MAX, TASK_SIDEBAR_MIN, useSettings } from '@/store/settings'
import { isActive, isTranslating, useTasks } from '@/store/tasks'
import { useUi } from '@/store/ui'
import { TaskMenuItems } from './TaskMenu'
import { handleMenuCloseAutoFocus, openDialogFromMenu } from './task-actions'

function StatusIcon({ task }: { task: Task }): React.JSX.Element {
  switch (task.status) {
    case 'done':
      return isTranslating(task) ? (
        <Loader2 className="text-primary size-3.5 animate-spin" />
      ) : task.restored?.reason === 'failed' ? (
        <AlertCircle className="text-destructive size-3.5" />
      ) : (
        <CheckCircle2 className="text-success size-3.5" />
      )
    case 'failed':
      return <AlertCircle className="text-destructive size-3.5" />
    case 'cancelled':
      return <XCircle className="text-muted-foreground size-3.5" />
    case 'queued':
      return task.cancelRequested ? (
        <Loader2 className="text-muted-foreground size-3.5 animate-spin" />
      ) : (
        <Clock className="text-muted-foreground size-3.5" />
      )
    default:
      return <Loader2 className={cn('size-3.5 animate-spin', task.cancelRequested ? 'text-muted-foreground' : 'text-primary')} />
  }
}

const TaskItem = memo(function TaskItem({ task, selected }: { task: Task; selected: boolean }) {
  const { t } = useTranslation()
  const select = useTasks((s) => s.select)
  const openDialog = useUi((s) => s.openTaskDialog)
  const active = isActive(task)
  const translating = isTranslating(task)
  const Icon = task.media.kind === 'video' ? FileVideo : FileAudio

  let detail: string = t(`status.${task.status}`)
  if (active) detail += ` · ${Math.round(task.progress * 100)}%`
  if (task.status === 'done') {
    const parts = [task.media.duration ? formatDuration(task.media.duration) : null]
    if (task.detectedLanguage) parts.push(t(`lang.${task.detectedLanguage}`))
    if (task.translation?.status === 'done') parts.push(`→ ${t(`lang.${task.translation.target}`)}`)
    detail = parts.filter(Boolean).join(' · ') || detail
    // 字幕已恢复、状态仍是完成：这里不提示的话，看着别的任务时不会发现重新转写失败了
    if (task.restored?.reason === 'failed') detail = t('task.retranscribeFailed')
  }
  if (translating && task.translation) {
    detail = `${t('task.translating', { lang: t(`lang.${task.translation.target}`) })} · ${Math.round(task.translation.progress * 100)}%`
  }
  // 已点击取消、等待处理停下
  const cancelling = !!task.cancelRequested && (active || task.status === 'queued')
  if (cancelling) detail = active ? `${t('task.cancelling')} · ${Math.round(task.progress * 100)}%` : t('task.cancelling')
  const progress = translating ? (task.translation?.progress ?? 0) : task.progress

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => select(task.id)}
      onDoubleClick={() => openDialog({ kind: 'rename', taskId: task.id })}
      onKeyDown={(e) => e.key === 'Enter' && select(task.id)}
      className={cn(
        'group relative flex cursor-default items-start gap-2.5 rounded-lg px-2.5 py-2 outline-none transition-colors',
        selected ? 'bg-accent' : 'hover:bg-accent/50 focus-visible:bg-accent/50'
      )}
    >
      <div
        className={cn(
          'mt-0.5 grid size-8 shrink-0 place-items-center rounded-md',
          selected ? 'bg-background text-primary' : 'bg-muted text-muted-foreground'
        )}
      >
        <Icon className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium" title={task.fileName}>
          {task.fileName}
        </div>
        <div className="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-xs">
          <StatusIcon task={task} />
          <span className="truncate">{detail}</span>
        </div>
        {(active || task.status === 'queued' || translating) && (
          <div className={cn('bg-muted mt-1.5 h-1 overflow-hidden rounded-full', cancelling && 'opacity-40')}>
            <div
              className="bg-primary h-full rounded-full transition-[width] duration-300"
              style={{ width: `${progress * 100}%` }}
            />
          </div>
        )}
      </div>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-6 opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100"
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onClick={(e) => e.stopPropagation()}
          // 菜单项会打开对话框：菜单关闭后再打开
          onCloseAutoFocus={handleMenuCloseAutoFocus}
        >
          <TaskMenuItems task={task} />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
})

export function TaskSidebar(): React.JSX.Element {
  const { t } = useTranslation()
  const order = useTasks((s) => s.order)
  const tasks = useTasks((s) => s.tasks)
  const selectedId = useTasks((s) => s.selectedId)
  const savedWidth = useSettings((s) => s.taskSidebarWidth)
  // 拖动过程中只更新本地宽度，松开后再保存（避免频繁写入设置）
  const [dragWidth, setDragWidth] = useState<number | null>(null)
  const width = dragWidth ?? savedWidth
  const { browse } = useAddFiles()
  const done = order.filter((id) => tasks[id]?.status === 'done').length
  const finished = order.filter((id) => ['done', 'failed', 'cancelled'].includes(tasks[id]?.status))

  return (
    <aside className="bg-sidebar relative flex shrink-0 flex-col border-r" style={{ width }}>
      <div className="flex items-center justify-between px-3 pt-3 pb-2">
        <h2 className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">{t('queue.title')}</h2>
        <Button size="sm" className="h-7 gap-1 px-2.5 text-xs" onClick={() => void browse()}>
          <Plus className="size-3.5" />
          {t('queue.add')}
        </Button>
      </div>

      {/*
        Radix ScrollArea 给内容容器加了 display: table（行内样式），宽度随内容增长：长文件名会把列表撑得比侧边栏宽，
        截断失效，点击任务时视口还会横向滚动，整列任务向左错位。改为 block，宽度固定为侧边栏宽度
      */}
      <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block!">
        <div className="flex flex-col gap-0.5 px-2 pb-2">
          {order.map((id) => (
            <TaskItem key={id} task={tasks[id]} selected={id === selectedId} />
          ))}
          {order.length === 0 && (
            <button
              onClick={() => void browse()}
              className="text-muted-foreground hover:border-primary/50 hover:text-foreground mt-2 flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-xs transition-colors"
            >
              <Plus className="size-5" />
              {t('queue.empty')}
            </button>
          )}
        </div>
      </ScrollArea>

      {order.length > 0 && (
        <div className="text-muted-foreground flex items-center justify-between border-t py-1.5 pr-1.5 pl-3 text-xs">
          <span className="truncate">{t('queue.summary', { done, total: order.length })}</span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="text-muted-foreground h-6 gap-1 px-1.5 text-xs">
                <Trash2 className="size-3" />
                {t('task.clear')}
                <ChevronDown className="size-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" onCloseAutoFocus={handleMenuCloseAutoFocus}>
              <DropdownMenuItem
                disabled={finished.length === 0}
                onSelect={() => openDialogFromMenu({ kind: 'clear', scope: 'finished' })}
              >
                {t('task.clearFinished', { count: finished.length })}
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => openDialogFromMenu({ kind: 'clear', scope: 'all' })}>
                {t('task.clearAll', { count: order.length })}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}

      <ResizeHandle
        width={width}
        min={TASK_SIDEBAR_MIN}
        max={TASK_SIDEBAR_MAX}
        defaultWidth={TASK_SIDEBAR_DEFAULT}
        label={t('task.resize')}
        onPreview={setDragWidth}
        onCommit={(w) => {
          setDragWidth(null)
          useSettings.getState().set({ taskSidebarWidth: w })
        }}
      />
    </aside>
  )
}
