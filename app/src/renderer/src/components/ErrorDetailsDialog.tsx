import { useTranslation } from 'react-i18next'
import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useErrors } from '@/lib/errors'

/** 异常详情：来源、时间、消息与完整堆栈，可复制。 */
export function ErrorDetailsDialog(): React.JSX.Element {
  const { t } = useTranslation()
  const report = useErrors((s) => s.open)
  const setOpen = useErrors((s) => s.setOpen)
  const count = useErrors((s) => s.reports.length)

  const text = report
    ? [
        `${t('errors.sourceLabel')}: ${t(`errors.source.${report.source}`)} (${report.source})`,
        `${t('errors.time')}: ${new Date(report.time).toLocaleString()}`,
        `Audioer ${navigator.userAgent.match(/Audioer\/[\d.]+/)?.[0] ?? ''}`.trim(),
        '',
        report.detail
      ].join('\n')
    : ''

  return (
    <Dialog open={!!report} onOpenChange={(o) => !o && setOpen(null)}>
      <DialogContent className="gap-4 sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('errors.dialogTitle')}</DialogTitle>
          <DialogDescription className="break-all">{report?.message}</DialogDescription>
        </DialogHeader>
        {report && (
          <div className="text-muted-foreground flex flex-wrap gap-x-4 text-xs">
            <span>
              {t('errors.sourceLabel')}：{t(`errors.source.${report.source}`)}
            </span>
            <span>
              {t('errors.time')}：{new Date(report.time).toLocaleString()}
            </span>
            {count > 1 && <span>{t('errors.count', { count })}</span>}
          </div>
        )}
        <pre className="bg-muted max-h-80 overflow-auto rounded-md p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all">
          {report?.detail}
        </pre>
        <DialogFooter>
          <Button
            variant="outline"
            className="gap-1.5"
            onClick={() => void navigator.clipboard.writeText(text).then(() => toast.success(t('errors.copied')))}
          >
            <Copy className="size-4" />
            {t('errors.copy')}
          </Button>
          <Button onClick={() => setOpen(null)}>{t('common.close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
