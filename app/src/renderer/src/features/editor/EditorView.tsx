import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FileAudio, FileVideo, Languages, MoreHorizontal, Redo2, Search, Undo2, Upload } from 'lucide-react'
import type { Task } from '@shared/types'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { formatDuration } from '@/lib/format'
import { canPlayInApp } from '@shared/media'
import { mediaUrl } from '@/lib/platform'
import { findIndexAtOrBefore } from '@/lib/segments'
import { useAddFiles } from '@/hooks/use-add-files'
import { useModels } from '@/store/models'
import { usePlayer } from '@/store/player'
import { isEditable, isTranslating, useTasks } from '@/store/tasks'
import { useUi } from '@/store/ui'
import { TaskMenuItems } from '@/features/queue/TaskMenu'
import { handleMenuCloseAutoFocus } from '@/features/queue/task-actions'
import { ExportMenu } from './ExportMenu'
import { FindBar } from './FindBar'
import { MediaPlayer } from './MediaPlayer'
import { PlayerControls } from './PlayerControls'
import { StatusBanner } from './StatusBanner'
import { TranscriptList } from './TranscriptList'
import { Waveform } from './Waveform'

export function EditorView(): React.JSX.Element {
  const task = useTasks((s) => (s.selectedId ? s.tasks[s.selectedId] : undefined))
  if (!task) return <EmptyState />
  return <TaskEditor key={task.id} task={task} />
}

function TaskEditor({ task }: { task: Task }): React.JSX.Element {
  const { t } = useTranslation()
  // 内置播放器不支持的格式（如 AVI / WMV）不再尝试加载：不影响转写、编辑与导出
  const url = useMemo(() => (canPlayInApp(task.filePath) ? mediaUrl(task.filePath) : null), [task.filePath])
  const [zoom, setZoom] = useState(40)
  // 翻译进行中不能编辑（译文逐句写入，后端此时拒绝保存）
  const editable = isEditable(task)
  useEditorShortcuts(task, editable)

  return (
    <section className="flex min-w-0 flex-1 flex-col">
      <EditorHeader task={task} />
      <StatusBanner task={task} />
      <FindBar task={task} />

      <div className="flex min-h-0 flex-1">
        <TranscriptList task={task} />
        {task.media.kind === 'video' && (
          <div className="w-[42%] max-w-[560px] min-w-[300px] shrink-0 border-l p-4">
            <MediaPlayer task={task} url={url} />
          </div>
        )}
        {task.media.kind === 'audio' && <MediaPlayer task={task} url={url} />}
      </div>

      <div className="bg-sidebar border-t px-2 pt-2">
        {/* 波形只是预览：出错时降级为提示，不影响播放与编辑 */}
        <ErrorBoundary
          name="waveform"
          fallback={<div className="text-muted-foreground flex h-[84px] items-center justify-center text-xs">{t('editor.waveformUnavailable')}</div>}
        >
          <Waveform task={task} url={url} zoom={zoom} editable={editable} />
        </ErrorBoundary>
      </div>
      <PlayerControls zoom={zoom} onZoom={setZoom} />
    </section>
  )
}

function EditorHeader({ task }: { task: Task }): React.JSX.Element {
  const { t } = useTranslation()
  const models = useModels((s) => s.models)
  const history = useTasks((s) => s.history[task.id])
  const { undo, redo } = useTasks.getState()
  const setFind = useUi((s) => s.setFind)
  const openDialog = useUi((s) => s.openTaskDialog)
  const model = models.find((m) => m.id === task.resolvedModelId)
  const Icon = task.media.kind === 'video' ? FileVideo : FileAudio
  const editable = isEditable(task)
  const translation = task.translation

  return (
    <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4">
      <Icon className="text-muted-foreground size-5 shrink-0" />
      <div className="min-w-0 flex-1">
        {/* 双击标题重命名 */}
        <h1
          className="truncate text-[15px] font-semibold"
          title={task.filePath}
          onDoubleClick={() => openDialog({ kind: 'rename', taskId: task.id })}
        >
          {task.fileName}
        </h1>
        <div className="text-muted-foreground flex items-center gap-2 text-xs">
          {task.media.duration !== undefined && <span>{formatDuration(task.media.duration)}</span>}
          {task.detectedLanguage && (
            <Badge variant="secondary" className="h-[18px] px-1.5 text-[11px] font-normal">
              {t(`lang.${task.detectedLanguage}`)}
            </Badge>
          )}
          {model && <span>{model.name}</span>}
          {task.segments.length > 0 && <span>· {t('editor.segments', { count: task.segments.length })}</span>}
          {translation?.status === 'done' && (
            <Badge variant="outline" className="h-[18px] px-1.5 text-[11px] font-normal">
              {t('task.translatedTo', { lang: t(`lang.${translation.target}`) })}
            </Badge>
          )}
        </div>
      </div>

      <div className="flex items-center gap-1">
        <HeaderButton
          label={t('editor.undo')}
          shortcut="Ctrl+Z"
          disabled={!editable || !history?.past.length}
          onClick={() => undo(task.id)}
        >
          <Undo2 className="size-4" />
        </HeaderButton>
        <HeaderButton
          label={t('editor.redo')}
          shortcut="Ctrl+Y"
          disabled={!editable || !history?.future.length}
          onClick={() => redo(task.id)}
        >
          <Redo2 className="size-4" />
        </HeaderButton>
        <HeaderButton
          label={t('editor.find')}
          shortcut="Ctrl+F"
          disabled={!task.segments.length}
          onClick={() => setFind({ open: true })}
        >
          <Search className="size-4" />
        </HeaderButton>
        <div className="bg-border mx-1 h-5 w-px" />
        {task.status === 'done' && (
          <Button
            variant="outline"
            size="sm"
            className="h-8 gap-1.5"
            disabled={isTranslating(task) || task.segments.length === 0}
            onClick={() => openDialog({ kind: 'translate', taskId: task.id })}
          >
            <Languages className="size-3.5" />
            {t('task.translate')}
          </Button>
        )}
        <ExportMenu task={task} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="size-8" aria-label={t('task.more')}>
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={handleMenuCloseAutoFocus}>
            <TaskMenuItems task={task} />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  )
}

function HeaderButton(props: {
  label: string
  shortcut: string
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* span keeps the tooltip working while the button is disabled */}
        <span>
          <Button variant="ghost" size="icon" className="size-8" disabled={props.disabled} onClick={props.onClick}>
            {props.children}
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {props.label}
        <kbd className="ml-2 font-mono opacity-70">{props.shortcut}</kbd>
      </TooltipContent>
    </Tooltip>
  )
}

function isTyping(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
}

function useEditorShortcuts(task: Task, editable: boolean): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // Ignore while a dialog / menu is open
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return
      const mod = e.ctrlKey || e.metaKey
      const player = usePlayer.getState()
      const tasks = useTasks.getState()

      if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        useUi.getState().setFind({ open: true })
        return
      }
      if (isTyping(e)) return

      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) tasks.redo(task.id)
        else tasks.undo(task.id)
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        tasks.redo(task.id)
      } else if (e.key === ' ' && !mod) {
        e.preventDefault()
        player.toggle()
      } else if (e.key === 'ArrowLeft' && !mod) {
        e.preventDefault()
        player.skip(e.shiftKey ? -1 : -5)
      } else if (e.key === 'ArrowRight' && !mod) {
        e.preventDefault()
        player.skip(e.shiftKey ? 1 : 5)
      } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !mod) {
        const segs = tasks.tasks[task.id]?.segments ?? []
        if (!segs.length) return
        e.preventDefault()
        const i = findIndexAtOrBefore(segs, player.currentTime)
        // ArrowUp: restart current segment if we're >1s into it, otherwise previous one
        const target =
          e.key === 'ArrowDown'
            ? Math.min(segs.length - 1, i + 1)
            : i >= 0 && player.currentTime - segs[i].start > 1
              ? i
              : Math.max(0, i - 1)
        player.seek(segs[target].start)
        useUi.getState().setFollowSuspended(false)
      } else if (e.key === 'Enter' && !mod && editable) {
        // Edit the segment under the playhead
        const segs = tasks.tasks[task.id]?.segments ?? []
        const i = findIndexAtOrBefore(segs, player.currentTime)
        if (i >= 0) {
          e.preventDefault()
          useUi.getState().setEditingId(segs[i].id)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [task.id, editable])
}

function EmptyState(): React.JSX.Element {
  const { t } = useTranslation()
  const { browse } = useAddFiles()
  const hasTasks = useTasks((s) => s.order.length > 0)

  return (
    <section className="flex flex-1 items-center justify-center p-8">
      {hasTasks ? (
        <p className="text-muted-foreground text-sm">{t('editor.noSelection')}</p>
      ) : (
        <button
          onClick={() => void browse()}
          className="group hover:border-primary/50 hover:bg-primary/[0.03] flex w-full max-w-xl flex-col items-center gap-4 rounded-2xl border-2 border-dashed px-8 py-16 text-center transition-colors"
        >
          <div className="bg-primary/10 text-primary grid size-14 place-items-center rounded-2xl transition-transform group-hover:scale-105">
            <Upload className="size-6" />
          </div>
          <div>
            <p className="text-lg font-semibold">{t('drop.title')}</p>
            <p className="text-muted-foreground mt-1 text-sm">{t('drop.subtitle')}</p>
          </div>
          <span className="bg-primary text-primary-foreground inline-flex h-9 items-center rounded-md px-4 text-sm font-medium shadow-sm">
            {t('drop.browse')}
          </span>
          <span className="text-muted-foreground text-xs">
            <kbd className="bg-muted rounded border px-1.5 py-0.5 font-mono text-[11px]">Ctrl+O</kbd>
          </span>
        </button>
      )}
    </section>
  )
}
