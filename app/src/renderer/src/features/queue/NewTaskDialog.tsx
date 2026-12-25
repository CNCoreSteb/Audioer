import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FileAudio, FileVideo, X } from 'lucide-react'
import type { TranscriptionOptions } from '@shared/types'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { api } from '@/lib/api'
import { formatDuration } from '@/lib/format'
import { autoTranslator } from '@/lib/translator'
import { useSettings } from '@/store/settings'
import { useTasks } from '@/store/tasks'
import { useUi } from '@/store/ui'
import { OptionsForm } from './OptionsForm'

export function NewTaskDialog(): React.JSX.Element {
  const { t } = useTranslation()
  const pending = useUi((s) => s.pending)
  const setPending = useUi((s) => s.setPending)
  const open = pending.length > 0

  const [options, setOptions] = useState<TranscriptionOptions>(useSettings.getState().defaults)
  const [remember, setRemember] = useState(false)

  // Reset to saved defaults each time the dialog opens
  useEffect(() => {
    if (open) {
      setOptions(useSettings.getState().defaults)
      setRemember(false)
    }
  }, [open])

  const start = async (): Promise<void> => {
    const files = pending
    setPending([])
    // 没有勾选“记住设置”时只用于这一次，不改动设置中的默认值
    if (remember) {
      useSettings.getState().setDefaults(options)
      useSettings.getState().set({ skipNewTaskDialog: true })
    }
    const created = await api.createTasks(
      files.map((f) => ({ filePath: f.path, fileName: f.name, kind: f.kind, duration: f.duration })),
      options,
      autoTranslator(options)
    )
    if (created[0]) useTasks.getState().select(created[0].id)
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && setPending([])}>
      <DialogContent
        className="gap-5 sm:max-w-lg"
        onKeyDown={(e) => {
          // Plain Enter activates the auto-focused Start button; Ctrl+Enter works from anywhere.
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault()
            void start()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('newTask.title')}</DialogTitle>
          <DialogDescription>{t('newTask.files', { count: pending.length })}</DialogDescription>
        </DialogHeader>

        <ul className="bg-muted/50 max-h-36 overflow-y-auto rounded-lg border p-1">
          {pending.map((f) => {
            const Icon = f.kind === 'video' ? FileVideo : FileAudio
            return (
              <li key={f.path} className="group flex items-center gap-2 rounded-md px-2 py-1.5 text-sm">
                <Icon className="text-muted-foreground size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate" title={f.path}>
                  {f.name}
                </span>
                {f.duration !== undefined && (
                  <span className="text-muted-foreground font-mono text-xs">{formatDuration(f.duration)}</span>
                )}
                {pending.length > 1 && (
                  <button
                    className="text-muted-foreground hover:text-foreground opacity-0 group-hover:opacity-100"
                    onClick={() => setPending(pending.filter((p) => p.path !== f.path))}
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </li>
            )
          })}
        </ul>

        <OptionsForm value={options} onChange={(p) => setOptions((o) => ({ ...o, ...p }))} />

        <DialogFooter className="items-center sm:justify-between">
          <label className="text-muted-foreground flex cursor-pointer items-center gap-2 text-xs">
            <Switch checked={remember} onCheckedChange={setRemember} className="scale-90" />
            {t('newTask.remember')}
          </label>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setPending([])}>
              {t('common.cancel')}
            </Button>
            <Button onClick={() => void start()} autoFocus>
              {t('newTask.start')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
