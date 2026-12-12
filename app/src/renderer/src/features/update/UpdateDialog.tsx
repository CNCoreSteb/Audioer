import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Download, ExternalLink, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { releaseOf, type ReleaseInfo, type UpdateSnapshot } from '@shared/update'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Progress } from '@/components/ui/progress'
import { formatSize } from '@/lib/format'
import { parseReleaseNotes, type Inline } from '@/lib/release-notes'
import { useLive } from '@/store/live'
import { isActive, isTranslating, useTasks } from '@/store/tasks'
import { useUpdate } from '@/store/update'

const mb = (bytes: number): string => formatSize(bytes / 1048576)

/** 能否在应用内自动更新：安装版，且 Release 中有安装程序与校验文件 */
export function canAutoUpdate(snapshot: UpdateSnapshot, release: ReleaseInfo): boolean {
  return snapshot.mode === 'installer' && !!release.installer && !!release.checksums
}

/**
 * 新版本对话框：检查到新版本（版本号、更新说明、发布时间、安装程序大小都已取得）时由 store/update.ts 打开，
 * 用户选择自动更新（下载 → 校验 → 确认安装）、手动更新（打开下载页）或以后再说。
 * 下载与安装的进度也在这里显示；关闭对话框不影响后台下载，可在“设置 → 更新”中再次打开。
 */
export function UpdateDialog(): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const open = useUpdate((s) => s.dialogOpen)
  const snapshot = useUpdate((s) => s.snapshot)
  const { later, download, cancelDownload, install, openPage } = useUpdate.getState()
  // 安装会结束后端：提醒正在进行的转写会被中断
  const liveBusy = useLive((s) => s.status !== 'idle')
  const tasksBusy = useTasks((s) => Object.values(s.tasks).some((task) => isActive(task) || isTranslating(task)))

  const release = snapshot ? releaseOf(snapshot.state) : null
  if (!snapshot || !release) return null
  const { state } = snapshot
  const auto = canAutoUpdate(snapshot, release)
  const date = release.publishedAt ? new Date(release.publishedAt).toLocaleDateString(i18n.language) : null

  const runInstall = async (): Promise<void> => {
    const result = await install()
    if (!result.ok && result.error) toast.error(t('update.installFailed'), { description: result.error.message })
  }

  const manualButton = (primary: boolean): React.JSX.Element => (
    <Button variant={primary ? 'default' : 'outline'} className="gap-1.5" onClick={() => void openPage()}>
      <ExternalLink className="size-3.5" />
      {t('update.manual')}
    </Button>
  )

  let hint: string | null = null
  let body: React.ReactNode = null
  let footer: React.ReactNode

  switch (state.status) {
    case 'downloading': {
      const percent = state.total ? Math.min(100, (state.received / state.total) * 100) : 0
      body = (
        <div className="grid gap-2" data-testid="update-progress">
          <Progress value={percent} />
          <p className="text-muted-foreground text-xs tabular-nums">
            {t('update.downloading', { received: mb(state.received), total: mb(state.total) })}
          </p>
        </div>
      )
      footer = (
        <Button variant="outline" onClick={() => void cancelDownload()}>
          {t('update.cancelDownload')}
        </Button>
      )
      break
    }
    case 'downloaded':
    case 'installing': {
      const installing = state.status === 'installing'
      body = (
        <div className="grid gap-1.5 text-sm">
          <p className="font-medium">{t('update.downloaded')}</p>
          <p className="text-muted-foreground text-xs">{t('update.installHint')}</p>
          {(liveBusy || tasksBusy) && (
            <p className="text-warning flex items-center gap-1.5 text-xs">
              <AlertTriangle className="size-3.5 shrink-0" />
              {t('update.busyWarning')}
            </p>
          )}
        </div>
      )
      footer = (
        <>
          <Button variant="ghost" disabled={installing} onClick={later}>
            {t('update.installLater')}
          </Button>
          <Button className="gap-1.5" disabled={installing} onClick={() => void runInstall()}>
            {installing && <Loader2 className="size-3.5 animate-spin" />}
            {installing ? t('update.installing') : t('update.installNow')}
          </Button>
        </>
      )
      break
    }
    default: {
      // available，或出错但已知新版本（下载失败等）
      if (state.status === 'error') {
        body = (
          <div className="border-destructive/40 bg-destructive/5 grid gap-1 rounded-md border p-3 text-xs" data-testid="update-error">
            <p className="text-destructive font-medium">{t(`update.${state.error.phase}Failed`)}</p>
            <p className="text-muted-foreground break-all">{state.error.message}</p>
          </div>
        )
      }
      if (snapshot.mode === 'portable') hint = t('update.portableHint')
      else if (snapshot.mode === 'dev') hint = t('update.devHint')
      else if (!auto) hint = t('update.noInstaller')
      else hint = t('update.autoHint')
      footer = (
        <>
          <Button variant="ghost" onClick={later}>
            {t('update.later')}
          </Button>
          {manualButton(!auto)}
          {auto && (
            <Button className="gap-1.5" onClick={() => void download()}>
              <Download className="size-3.5" />
              {state.status === 'error' && state.error.phase !== 'check' ? t('update.retry') : t('update.auto')}
            </Button>
          )}
        </>
      )
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && later()}>
      <DialogContent className="sm:max-w-lg" data-testid="update-dialog">
        <DialogHeader>
          <DialogTitle>{t('update.dialogTitle', { version: release.version })}</DialogTitle>
          <DialogDescription>
            {[
              t('update.current', { version: snapshot.current }),
              date && t('update.publishedAt', { date }),
              auto && release.installer && t('update.size', { size: mb(release.installer.size) })
            ]
              .filter(Boolean)
              .join(' · ')}
          </DialogDescription>
        </DialogHeader>
        <ReleaseNotes notes={release.notes} />
        {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
        {body}
        <DialogFooter>{footer}</DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ReleaseNotes({ notes }: { notes: string }): React.JSX.Element {
  const { t } = useTranslation()
  const blocks = parseReleaseNotes(notes)
  return (
    <div className="bg-muted/40 max-h-64 overflow-y-auto rounded-md border px-4 py-3 text-sm" data-testid="update-notes">
      <p className="text-muted-foreground mb-1.5 text-xs font-medium">{t('update.notes')}</p>
      {blocks.length === 0 && <p className="text-muted-foreground text-xs">{t('update.noNotes')}</p>}
      <div className="grid gap-2">
        {blocks.map((block, i) => {
          if (block.type === 'heading') {
            return (
              <h3 key={i} className="text-[13px] font-semibold">
                <InlineText content={block.content} />
              </h3>
            )
          }
          if (block.type === 'list') {
            return (
              <ul key={i} className="ml-4 grid list-disc gap-1">
                {block.items.map((item, j) => (
                  <li key={j} className="break-words">
                    <InlineText content={item} />
                  </li>
                ))}
              </ul>
            )
          }
          return (
            <p key={i} className="break-words">
              <InlineText content={block.content} />
            </p>
          )
        })}
      </div>
    </div>
  )
}

function InlineText({ content }: { content: Inline[] }): React.JSX.Element {
  return (
    <>
      {content.map((part, i) => {
        switch (part.type) {
          case 'bold':
            return <strong key={i}>{part.text}</strong>
          case 'code':
            return (
              <code key={i} className="bg-muted rounded px-1 font-mono text-[12px]">
                {part.text}
              </code>
            )
          case 'link':
            // 主窗口的 setWindowOpenHandler 会在系统浏览器中打开 http(s) 链接
            return (
              <a key={i} href={part.url} target="_blank" rel="noreferrer" className="text-primary underline-offset-2 hover:underline">
                {part.text}
              </a>
            )
          default:
            return <span key={i}>{part.text}</span>
        }
      })}
    </>
  )
}

/** 应用重新打开后提示上次自动更新的结果（每次只提示一次） */
export function useUpdateNotices(): void {
  const { t } = useTranslation()
  const notice = useUpdate((s) => s.snapshot?.notice ?? null)
  const shown = useRef(false)
  useEffect(() => {
    if (!notice || shown.current) return
    shown.current = true
    if (notice.kind === 'updated') {
      toast.success(t('update.updated', { version: notice.version }))
    } else {
      toast.error(t('update.updateFailed', { version: notice.version }), {
        description: t('update.updateFailedHint'),
        duration: 15000,
        action: { label: t('update.manual'), onClick: () => void useUpdate.getState().openPage() }
      })
    }
    void window.audioer?.update.ackNotice()
  }, [notice, t])
}
