import { useTranslation } from 'react-i18next'
import { Loader2, RefreshCw } from 'lucide-react'
import { releaseOf } from '@shared/update'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Switch } from '@/components/ui/switch'
import { formatSize } from '@/lib/format'
import { useUpdate } from '@/store/update'
import { Section } from './parts'

/** 设置 → 更新：当前版本与更新方式、手动检查、自动检查开关；有新版本时可再次打开更新对话框。浏览器调试模式下不显示。 */
export function UpdateSettingsSection(): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const snapshot = useUpdate((s) => s.snapshot)
  const { check, setAutoCheck, openDialog } = useUpdate.getState()
  if (!snapshot) return null
  const { state } = snapshot
  const release = releaseOf(state)
  const busy = state.status === 'checking' || state.status === 'downloading' || state.status === 'installing'
  const time = (ms: number): string => new Date(ms).toLocaleString(i18n.language)

  let status: React.ReactNode = null
  switch (state.status) {
    case 'latest':
      status = (
        <p className="text-muted-foreground text-xs">
          {t('update.latest')} · {t('update.checkedAt', { time: time(state.checkedAt) })}
        </p>
      )
      break
    case 'downloading':
      status = (
        <div className="grid gap-1.5">
          <Progress value={state.total ? (state.received / state.total) * 100 : 0} />
          <button className="text-muted-foreground w-fit text-xs tabular-nums hover:underline" onClick={openDialog}>
            {t('update.downloading', { received: formatSize(state.received / 1048576), total: formatSize(state.total / 1048576) })}
          </button>
        </div>
      )
      break
    case 'error':
      if (!release) {
        status = (
          <p className="text-destructive text-xs break-all">
            {t(`update.${state.error.phase}Failed`)}：{state.error.message}
          </p>
        )
      }
      break
  }

  return (
    <Section title={t('update.section')}>
      <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="update-settings">
        <span className="text-muted-foreground">{t('update.version')}</span>
        <span className="font-mono">{snapshot.current}</span>
        <Badge variant="secondary" className="font-normal">
          {t(`update.mode.${snapshot.mode}`)}
        </Badge>
        <Button variant="outline" size="sm" className="ml-auto h-7 gap-1.5 text-xs" disabled={busy} onClick={() => void check()}>
          {state.status === 'checking' ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
          {state.status === 'checking' ? t('update.checking') : t('update.check')}
        </Button>
      </div>
      {release && state.status !== 'downloading' && (
        <div className="bg-primary/5 border-primary/30 flex items-center gap-3 rounded-md border px-3 py-2 text-sm">
          <span className="flex-1">
            {state.status === 'downloaded' || state.status === 'installing'
              ? t('update.readyToInstall', { version: release.version })
              : t('update.available', { version: release.version })}
          </span>
          <Button size="sm" className="h-7 text-xs" onClick={openDialog}>
            {state.status === 'downloaded' ? t('update.install') : t('update.view')}
          </Button>
        </div>
      )}
      {status}
      <label className="flex cursor-pointer items-start justify-between gap-4">
        <div className="grid gap-0.5">
          <span className="text-sm">{t('update.autoCheck')}</span>
          <span className="text-muted-foreground text-xs">{t('update.autoCheckHint')}</span>
        </div>
        <Switch checked={snapshot.autoCheck} onCheckedChange={(v) => void setAutoCheck(v)} className="mt-0.5" />
      </label>
    </Section>
  )
}
