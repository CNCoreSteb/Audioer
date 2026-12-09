import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import { toast } from 'sonner'
import type { TargetLanguage } from '@shared/realtime'
import type { Task, TranscriptionOptions } from '@shared/types'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { api } from '@/lib/api'
import { resolveBuiltinModel } from '@/lib/models'
import { currentTranslator, defaultTranslateTarget } from '@/lib/translator'
import { useModels } from '@/store/models'
import { useSettings } from '@/store/settings'
import { flushSave, hasTranslations, isActive, useTasks } from '@/store/tasks'
import { useUi } from '@/store/ui'
import { OptionsForm } from './OptionsForm'
import { deleteTask, errorMessage, todayKey } from './task-actions'

const TARGETS: TargetLanguage[] = ['zh', 'en', 'ja']
const FINISHED: Task['status'][] = ['done', 'failed', 'cancelled']

/**
 * 任务相关的对话框（重命名 / 重新转写 / 翻译 / 删除确认 / 批量删除确认）。
 * 由 useUi.taskDialog 控制，全局只渲染一处：菜单项只负责打开，避免对话框随菜单一起卸载。
 */
export function TaskDialogs(): React.JSX.Element | null {
  const dialog = useUi((s) => s.taskDialog)
  const close = useUi((s) => s.closeTaskDialog)
  const taskId = dialog && 'taskId' in dialog ? dialog.taskId : null
  const task = useTasks((s) => (taskId ? s.tasks[taskId] : undefined))

  // 任务已被删除（例如批量删除、后端重连后列表变化）时关闭对应的对话框
  useEffect(() => {
    if (taskId && !task) close()
  }, [taskId, task, close])

  if (!dialog) return null
  if (dialog.kind === 'clear') return <ClearTasksDialog scope={dialog.scope} onClose={close} />
  if (!task) return null
  switch (dialog.kind) {
    case 'rename':
      return <RenameDialog task={task} onClose={close} />
    case 'retranscribe':
      return <RetranscribeDialog task={task} onClose={close} />
    case 'translate':
      return <TranslateDialog task={task} onClose={close} />
    case 'delete':
      return <DeleteTaskDialog task={task} onClose={close} />
  }
}

interface DialogProps {
  task: Task
  onClose: () => void
}

function RenameDialog({ task, onClose }: DialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const [name, setName] = useState(task.fileName)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const save = async (): Promise<void> => {
    const value = name.trim()
    if (!value || value === task.fileName) return onClose()
    setBusy(true)
    try {
      // 重命名后后端会推送整个任务，先保存尚未发出的字幕修改
      await flushSave(task.id)
      await api.renameTask(task.id, value)
      onClose()
    } catch (err) {
      toast.error(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="sm:max-w-md"
        // 像资源管理器一样默认只选中扩展名之前的部分（对话框默认的聚焦会全选，这里接管）
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          const el = inputRef.current
          if (!el) return
          el.focus()
          const dot = el.value.lastIndexOf('.')
          el.setSelectionRange(0, dot > 0 ? dot : el.value.length)
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('task.renameTitle')}</DialogTitle>
          <DialogDescription>{t('task.renameHint')}</DialogDescription>
        </DialogHeader>
        <Input
          ref={inputRef}
          aria-label={t('task.nameLabel')}
          value={name}
          maxLength={255}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void save()
            }
          }}
        />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void save()} disabled={busy || !name.trim()}>
            {t('task.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function RetranscribeDialog({ task, onClose }: DialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const queued = task.status === 'queued'
  // 以该任务自己的设置为起点（不是全局默认设置）
  const [options, setOptions] = useState<TranscriptionOptions>(() => structuredClone(task.options))
  const [busy, setBusy] = useState(false)
  const replacesResult = task.status === 'done' && task.segments.length > 0

  const start = async (): Promise<void> => {
    setBusy(true)
    try {
      await flushSave(task.id)
      await api.retryTask(task.id, options)
      useTasks.getState().select(task.id)
      onClose()
    } catch (err) {
      toast.error(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="gap-5 sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(queued ? 'task.editOptionsTitle' : 'task.retranscribeTitle')}</DialogTitle>
          <DialogDescription className="truncate" title={task.fileName}>
            {task.fileName} · {t('task.retranscribeHint')}
          </DialogDescription>
        </DialogHeader>
        <OptionsForm value={options} onChange={(p) => setOptions((o) => ({ ...o, ...p }))} />
        {replacesResult && (
          <p className="text-warning flex items-start gap-2 text-xs">
            <AlertTriangle className="mt-px size-3.5 shrink-0" />
            {t('task.retranscribeWarn')}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          {/* 打开期间任务开始处理时不能再提交（后端会拒绝） */}
          <Button onClick={() => void start()} disabled={busy || isActive(task)}>
            {t(queued ? 'task.save' : 'task.retranscribeStart')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function TranslateDialog({ task, onClose }: DialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const translation = useSettings((s) => s.translation)
  const [target, setTarget] = useState<TargetLanguage>(() => defaultTranslateTarget(task))
  const [busy, setBusy] = useState(false)
  const sameLanguage = target === task.detectedLanguage

  const models = useModels((s) => s.models)
  const builtinModel = resolveBuiltinModel(models, translation.builtin.modelId)

  const service =
    translation.engine === 'builtin'
      ? builtinModel
        ? t('task.serviceBuiltin', { model: builtinModel.name })
        : t('task.serviceBuiltinMissing')
      : translation.engine === 'local'
        ? t('task.serviceLocal', { model: translation.local.model })
        : translation.cloud.provider === 'deepl'
          ? t('task.serviceDeepl')
          : t('task.serviceCloud', { model: translation.cloud.model })

  const start = async (): Promise<void> => {
    setBusy(true)
    try {
      // 翻译开始后后端拒绝保存字幕，先把尚未发出的修改保存掉
      await flushSave(task.id)
      await api.translateTask(task.id, { target, translator: currentTranslator() })
      onClose()
    } catch (err) {
      toast.error(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="gap-5 sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('task.translateTitle')}</DialogTitle>
          <DialogDescription>{t('task.translateHint')}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-1.5">
          <Label>{t('task.target')}</Label>
          <Select value={target} onValueChange={(v) => setTarget(v as TargetLanguage)}>
            <SelectTrigger className="w-full" aria-label={t('task.target')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TARGETS.map((l) => (
                <SelectItem key={l} value={l}>
                  {t(`lang.${l}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {sameLanguage && <p className="text-destructive text-xs">{t('task.sameLanguage')}</p>}
        </div>

        <div className="grid gap-1.5">
          <Label>{t('task.service')}</Label>
          <div className="flex h-9 items-center justify-between gap-2 rounded-md border pr-1 pl-3 text-sm">
            <span className="truncate">{service}</span>
            <Button
              variant="link"
              size="sm"
              className="h-7 px-2"
              onClick={() => {
                onClose()
                useUi.getState().setView('settings')
              }}
            >
              {t('task.changeService')}
            </Button>
          </div>
        </div>

        {hasTranslations(task) && <p className="text-muted-foreground text-xs">{t('task.translateWarn')}</p>}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void start()} disabled={busy || sameLanguage || task.status !== 'done'} autoFocus>
            {t('task.translateStart')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function DeleteTaskDialog({ task, onClose }: DialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const [skipToday, setSkipToday] = useState(false)

  const confirm = (): void => {
    if (skipToday) useSettings.getState().set({ skipDeleteConfirmDate: todayKey() })
    onClose()
    deleteTask(task.id).catch((err) => toast.error(errorMessage(err)))
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('task.deleteTitle')}</DialogTitle>
          <DialogDescription className="break-all">{t('task.deleteDesc', { name: task.fileName })}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="items-center sm:justify-between">
          <label className="text-muted-foreground flex cursor-pointer items-center gap-2 text-xs">
            <Switch checked={skipToday} onCheckedChange={setSkipToday} className="scale-90" />
            {t('task.skipToday')}
          </label>
          <div className="flex gap-2">
            {/* 默认焦点在“取消”上，误按回车不会删除 */}
            <Button variant="outline" onClick={onClose} autoFocus>
              {t('common.cancel')}
            </Button>
            <Button variant="destructive" onClick={confirm}>
              {t('task.delete')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 批量删除：每次都确认（没有“不再提示”） */
function ClearTasksDialog({ scope, onClose }: { scope: 'finished' | 'all'; onClose: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const tasks = useTasks((s) => s.tasks)
  const order = useTasks((s) => s.order)
  const ids = scope === 'all' ? order : order.filter((id) => FINISHED.includes(tasks[id]?.status))
  const running = scope === 'all' ? ids.filter((id) => !FINISHED.includes(tasks[id]?.status)).length : 0

  const confirm = async (): Promise<void> => {
    const targets = [...ids]
    onClose()
    const results = await Promise.allSettled(targets.map((id) => deleteTask(id)))
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed.length) toast.error(t('task.clearFailed', { count: failed.length, error: errorMessage(failed[0].reason) }))
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t(scope === 'all' ? 'task.clearAllTitle' : 'task.clearFinishedTitle', { count: ids.length })}
          </DialogTitle>
          <DialogDescription>
            {t('task.clearDesc')}
            {running > 0 && <span className="text-warning mt-1 block">{t('task.clearActive', { count: running })}</span>}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} autoFocus>
            {t('common.cancel')}
          </Button>
          <Button variant="destructive" onClick={() => void confirm()} disabled={ids.length === 0}>
            {t('task.delete')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
