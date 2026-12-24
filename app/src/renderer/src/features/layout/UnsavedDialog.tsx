import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useUnsaved } from '@/store/unsaved'

/** 内容还没有保存时的询问（开始新的实时转写、关闭应用、安装更新、更改数据目录之前），由 askUnsaved 打开 */
export function UnsavedDialog(): React.JSX.Element | null {
  const { t } = useTranslation()
  const prompt = useUnsaved((s) => s.prompt)
  const { answer } = useUnsaved.getState()
  if (!prompt) return null
  return (
    <Dialog open onOpenChange={(open) => !open && answer('cancel')}>
      <DialogContent className="sm:max-w-md" data-testid="unsaved-dialog">
        <DialogHeader>
          <DialogTitle>{t(`unsaved.${prompt.kind}Title`)}</DialogTitle>
          <DialogDescription>{t(prompt.kind === 'live' ? `unsaved.live.${prompt.reason}` : 'unsaved.editsHint')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={() => answer('cancel')}>
            {t('common.cancel')}
          </Button>
          <Button variant={prompt.kind === 'live' ? 'outline' : 'destructive'} onClick={() => answer('discard')}>
            {t(`unsaved.discard.${prompt.reason}`)}
          </Button>
          {/* 字幕修改保存失败时已经重试过，只能取消或放弃 */}
          {prompt.kind === 'live' && <Button onClick={() => answer('save')}>{t('live.saveAsTask')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
