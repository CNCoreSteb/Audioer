import { useTranslation } from 'react-i18next'
import { Copy, Download, FileJson, FileText, Languages, Subtitles } from 'lucide-react'
import { toast } from 'sonner'
import type { Task } from '@shared/types'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { sanitizeFileName, stripExtension } from '@/lib/format'
import { saveTextFile } from '@/lib/platform'
import { EXPORT_META, renderExport, toPlainText, type ExportFormat } from '@/lib/subtitle'
import { useSettings } from '@/store/settings'

const ITEMS: { format: ExportFormat; key: string; icon: typeof FileText }[] = [
  { format: 'srt', key: 'export.srt', icon: Subtitles },
  { format: 'srt-bilingual', key: 'export.srtBilingual', icon: Languages },
  { format: 'vtt', key: 'export.vtt', icon: Subtitles },
  { format: 'txt', key: 'export.txt', icon: FileText },
  { format: 'txt-timed', key: 'export.txtTimed', icon: FileText },
  { format: 'json', key: 'export.json', icon: FileJson }
]

/** Suggest saving next to the source media (Electron) or just the file name (browser). */
function defaultPath(task: Task, format: ExportFormat, ext: string): string {
  // 任务名可以含 Windows 文件名禁用字符；只清洗默认导出名，不影响界面显示的任务名
  const base = sanitizeFileName(stripExtension(task.fileName)) + (format === 'srt-bilingual' ? '.bilingual.' : '.') + ext
  if (!task.filePath || task.filePath.startsWith('browser://')) return base
  const dir = task.filePath.slice(0, Math.max(task.filePath.lastIndexOf('\\'), task.filePath.lastIndexOf('/')) + 1)
  return dir + base
}

export function ExportMenu({ task }: { task: Task }): React.JSX.Element {
  const { t } = useTranslation()
  const maxLineWidth = useSettings((s) => s.maxLineWidth)
  const disabled = task.status !== 'done' || task.segments.length === 0
  const hasTranslation = task.segments.some((s) => s.translation)

  const exportAs = async (format: ExportFormat): Promise<void> => {
    const meta = EXPORT_META[format]
    const content = renderExport(task, format, { maxLineWidth })
    try {
      const saved = await saveTextFile(defaultPath(task, format, meta.ext), content, {
        name: meta.filterName,
        extensions: [meta.ext]
      })
      if (saved) toast.success(t('export.saved', { path: saved }))
    } catch (err) {
      toast.error(String(err))
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" className="h-8 gap-1.5" disabled={disabled}>
          <Download className="size-3.5" />
          {t('editor.export')}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {ITEMS.filter((i) => i.format !== 'srt-bilingual' || hasTranslation).map(({ format, key, icon: Icon }) => (
          <DropdownMenuItem key={format} onSelect={() => void exportAs(format)}>
            <Icon />
            <span className="flex-1">{t(key)}</span>
            <span className="text-muted-foreground font-mono text-[11px]">.{EXPORT_META[format].ext}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            void navigator.clipboard.writeText(toPlainText(task.segments)).then(() => toast.success(t('export.copied')))
          }}
        >
          <Copy />
          {t('export.copy')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
