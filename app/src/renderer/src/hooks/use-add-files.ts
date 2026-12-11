import { useCallback } from 'react'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import { canPlayInApp } from '@shared/media'
import { api } from '@/lib/api'
import { fileToPicked, mediaUrl, pickMediaFiles, probeDuration, type PickedFile } from '@/lib/platform'
import { autoTranslator } from '@/lib/translator'
import { useSettings } from '@/store/settings'
import { useTasks } from '@/store/tasks'
import { useUi, type PendingFile } from '@/store/ui'

async function withDurations(files: PickedFile[]): Promise<PendingFile[]> {
  return Promise.all(
    files.map(async (f) => {
      // 内置播放器读不了的格式无法获取时长，留给后端解码时计算
      const url = canPlayInApp(f.path) ? mediaUrl(f.path) : null
      return { ...f, duration: url ? await probeDuration(url) : undefined }
    })
  )
}

/** Entry point for adding media: from the picker, drag & drop, or anything else that yields Files/paths. */
export function useAddFiles(): {
  browse: () => Promise<void>
  addDropped: (files: File[]) => Promise<void>
} {
  const { t } = useTranslation()

  const enqueue = useCallback(
    async (files: PickedFile[]) => {
      if (!files.length) {
        toast.error(t('drop.unsupported'))
        return
      }
      useUi.getState().setView('transcribe')
      const withMeta = await withDurations(files)
      const { skipNewTaskDialog, defaults } = useSettings.getState()
      if (skipNewTaskDialog) {
        const created = await api.createTasks(
          withMeta.map((f) => ({ filePath: f.path, fileName: f.name, kind: f.kind, duration: f.duration })),
          defaults,
          autoTranslator(defaults)
        )
        if (created[0]) useTasks.getState().select(created[0].id)
      } else {
        useUi.getState().setPending(withMeta)
      }
    },
    [t]
  )

  const browse = useCallback(async () => {
    const files = await pickMediaFiles()
    if (files.length) await enqueue(files)
  }, [enqueue])

  const addDropped = useCallback(
    (files: File[]) => enqueue(files.flatMap((f) => fileToPicked(f) ?? [])),
    [enqueue]
  )

  return { browse, addDropped }
}
