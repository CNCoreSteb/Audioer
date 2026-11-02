import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  FileAudio,
  FileVideo,
  FolderOpen,
  Loader2,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Trash2,
  XCircle
} from 'lucide-react'
import type { Task } from '@shared/types'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { ScrollArea } from '@/components/ui/scroll-area'
import { api } from '@/lib/api'
import { formatDuration } from '@/lib/format'
import { canShowInFolder, showItemInFolder } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useAddFiles } from '@/hooks/use-add-files'
import { isActive, useTasks } from '@/store/tasks'

function StatusIcon({ task }: { task: Task }): React.JSX.Element {
  switch (task.status) {
    case 'done':
      return <CheckCircle2 className="text-success size-3.5" />
    case 'failed':
      return <AlertCircle className="text-destructive size-3.5" />
    case 'cancelled':
      return <XCircle className="text-muted-foreground size-3.5" />
    case 'queued':
      return <Clock className="text-muted-foreground size-3.5" />
    default:
      return <Loader2 className="text-primary size-3.5 animate-spin" />
  }
}

const TaskItem = memo(function TaskItem({ task, selected }: { task: Task; selected: boolean }) {
  const { t } = useTranslation()
  const select = useTasks((s) => s.select)
  const active = isActive(task)
  const Icon = task.media.kind === 'video' ? FileVideo : FileAudio

  let detail: string = t(`status.${task.status}`)
  if (active) detail += ` · ${Math.round(task.progress * 100)}%`
  if (task.status === 'done') {
    const parts = [task.media.duration ? formatDuration(task.media.duration) : null]
    if (task.detectedLanguage) parts.push(t(`lang.${task.detectedLanguage}`))
    detail = parts.filter(Boolean).join(' · ') || detail
  }

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => select(task.id)}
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
        {(active || task.status === 'queued') && (
          <div className="bg-muted mt-1.5 h-1 overflow-hidden rounded-full">
            <div
              className="bg-primary h-full rounded-full transition-[width] duration-300"
              style={{ width: `${task.progress * 100}%` }}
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
          >
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
          {(active || task.status === 'queued') && (
            <DropdownMenuItem onSelect={() => void api.cancelTask(task.id)}>
              <XCircle /> {t('queue.cancel')}
            </DropdownMenuItem>
          )}
          {(task.status === 'failed' || task.status === 'cancelled' || task.status === 'done') && (
            <DropdownMenuItem onSelect={() => void api.retryTask(task.id)}>
              <RotateCcw /> {t('queue.retry')}
            </DropdownMenuItem>
          )}
          {canShowInFolder(task.filePath) && (
            <DropdownMenuItem onSelect={() => showItemInFolder(task.filePath)}>
              <FolderOpen /> {t('queue.showInFolder')}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => void api.removeTask(task.id)}>
            <Trash2 /> {t('queue.remove')}
          </DropdownMenuItem>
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
  const { browse } = useAddFiles()
  const done = order.filter((id) => tasks[id]?.status === 'done').length
  const finished = order.filter((id) => ['done', 'failed', 'cancelled'].includes(tasks[id]?.status))

  return (
    <aside className="bg-sidebar flex w-72 shrink-0 flex-col border-r">
      <div className="flex items-center justify-between px-3 pt-3 pb-2">
        <h2 className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">{t('queue.title')}</h2>
        <Button size="sm" className="h-7 gap-1 px-2.5 text-xs" onClick={() => void browse()}>
          <Plus className="size-3.5" />
          {t('queue.add')}
        </Button>
      </div>

      <ScrollArea className="min-h-0 flex-1">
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
        <div className="text-muted-foreground flex items-center justify-between border-t px-3 py-2 text-xs">
          <span>{t('queue.summary', { done, total: order.length })}</span>
          {finished.length > 0 && (
            <button
              className="hover:text-foreground transition-colors"
              onClick={() => finished.forEach((id) => void api.removeTask(id))}
            >
              {t('queue.clearFinished')}
            </button>
          )}
        </div>
      )}
    </aside>
  )
}
