import { useTranslation } from 'react-i18next'
import { FolderOpen, Languages, Pencil, RotateCcw, SlidersHorizontal, Trash2, XCircle } from 'lucide-react'
import type { Task } from '@shared/types'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { api } from '@/lib/api'
import { autoTranslator } from '@/lib/translator'
import { canShowInFolder, showItemInFolder } from '@/lib/platform'
import { hasTranslations, isActive, isTranslating } from '@/store/tasks'
import { cancelTask, openDialogFromMenu as open, requestDeleteTask } from './task-actions'

/**
 * 单个任务的操作菜单项，任务侧边栏与编辑器标题栏共用：
 * 取消 / 重试 / 改设置重新转写 / 翻译（或取消翻译）/ 重命名 / 在文件夹中显示 / 删除。
 * 所在的 DropdownMenuContent 必须设置 onCloseAutoFocus={handleMenuCloseAutoFocus}，对话框才会打开。
 */
export function TaskMenuItems({ task }: { task: Task }): React.JSX.Element {
  const { t } = useTranslation()
  const active = isActive(task)
  const queued = task.status === 'queued'
  const translating = isTranslating(task)
  const canTranslate = task.status === 'done' && task.segments.length > 0
  const hasSource = !!task.filePath // 没有录音的实时转写记录无法重新转写

  return (
    <>
      {(active || queued) && (
        <DropdownMenuItem disabled={!!task.cancelRequested} onSelect={() => void cancelTask(task)}>
          <XCircle /> {task.cancelRequested ? t('task.cancelling') : t('queue.cancel')}
        </DropdownMenuItem>
      )}
      {hasSource && (task.status === 'failed' || task.status === 'cancelled') && (
        <DropdownMenuItem onSelect={() => void api.retryTask(task.id, undefined, autoTranslator(task.options))}>
          <RotateCcw /> {t('queue.retry')}
        </DropdownMenuItem>
      )}
      {hasSource && !active && (
        <DropdownMenuItem onSelect={() => open({ kind: 'retranscribe', taskId: task.id })}>
          <SlidersHorizontal /> {t(queued ? 'task.editOptions' : 'task.retranscribe')}
        </DropdownMenuItem>
      )}
      {translating ? (
        <DropdownMenuItem onSelect={() => void api.cancelTranslation(task.id)}>
          <Languages /> {t('task.cancelTranslation')}
        </DropdownMenuItem>
      ) : (
        canTranslate && (
          <DropdownMenuItem onSelect={() => open({ kind: 'translate', taskId: task.id })}>
            <Languages /> {t(hasTranslations(task) ? 'task.retranslate' : 'task.translate')}
          </DropdownMenuItem>
        )
      )}
      <DropdownMenuItem onSelect={() => open({ kind: 'rename', taskId: task.id })}>
        <Pencil /> {t('task.rename')}
      </DropdownMenuItem>
      {canShowInFolder(task.filePath) && (
        <DropdownMenuItem onSelect={() => showItemInFolder(task.filePath)}>
          <FolderOpen /> {t('queue.showInFolder')}
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="destructive" onSelect={() => requestDeleteTask(task.id)}>
        <Trash2 /> {t('task.delete')}
      </DropdownMenuItem>
    </>
  )
}
