import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, Download, Gauge, Globe, Loader2, PackageOpen, ScrollText } from 'lucide-react'
import type { BackendState, MirrorSpeed, RuntimeMirror } from '@shared/backend'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { formatDuration } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useSettings } from '@/store/settings'

/** PyTorch 与其余依赖解压后的大致体积（MB），用于估算进度 */
const EXPECTED_MB = { 1: 4300, 2: 1000 } as const

/**
 * 打包版首次运行：安装 Python 运行环境（PyTorch 等，约 3 GB 下载 / 5 GB 磁盘）。
 * 选择下载源后开始；完成后主进程自动启动后端，本界面随之消失。
 */
export function SetupScreen({ state }: { state: BackendState }): React.JSX.Element {
  const { t } = useTranslation()
  const uiLanguage = useSettings((s) => s.uiLanguage)
  const [mirror, setMirror] = useState<RuntimeMirror>(uiLanguage === 'zh-CN' ? 'china' : 'official')
  const installing = state.status === 'installing'
  const install = state.install

  // 进入向导即测速，默认选中更快的源；用户手动选过之后不再自动覆盖
  const [speeds, setSpeeds] = useState<Partial<Record<RuntimeMirror, MirrorSpeed>> | null>(null)
  const [recommended, setRecommended] = useState<RuntimeMirror | null>(null)
  const [measuring, setMeasuring] = useState(false)
  const userPicked = useRef(false)
  const measure = async (): Promise<void> => {
    const bridge = window.audioer
    if (!bridge) return
    setMeasuring(true)
    setSpeeds(null)
    try {
      const { results, recommended: best } = await bridge.backend.measureMirrors()
      setSpeeds(Object.fromEntries(results.map((r) => [r.mirror, r])))
      setRecommended(best)
      if (!userPicked.current) setMirror(best)
    } finally {
      setMeasuring(false)
    }
  }
  useEffect(() => {
    if (!installing) void measure()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const sources: { value: RuntimeMirror; icon: typeof Globe; title: string; desc: string }[] = [
    { value: 'china', icon: Download, title: t('setup.china'), desc: t('setup.chinaDesc') },
    { value: 'official', icon: Globe, title: t('setup.official'), desc: t('setup.officialDesc') }
  ]

  return (
    <section className="flex min-w-0 flex-1 items-center justify-center overflow-y-auto p-8">
      <div className="w-full max-w-xl">
        <div className="bg-primary/10 text-primary mb-4 grid size-12 place-items-center rounded-2xl">
          <PackageOpen className="size-6" />
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">{t('setup.title')}</h1>
        <p className="text-muted-foreground mt-2 text-sm">{t('setup.desc')}</p>
        {install?.target && (
          <p className="text-muted-foreground mt-1 truncate font-mono text-xs" title={install.target}>
            {t('setup.target', { path: install.target })}
          </p>
        )}

        {!installing ? (
          <>
            <div className="mt-6 grid gap-2">
              {sources.map(({ value, icon: Icon, title, desc }) => (
                <button
                  key={value}
                  onClick={() => {
                    userPicked.current = true
                    setMirror(value)
                  }}
                  className={cn(
                    'flex items-start gap-3 rounded-xl border p-4 text-left transition-colors',
                    mirror === value ? 'border-primary bg-primary/5' : 'hover:bg-accent'
                  )}
                >
                  <Icon className={cn('mt-0.5 size-4', mirror === value ? 'text-primary' : 'text-muted-foreground')} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-sm font-medium">
                      {title}
                      {recommended === value && (
                        <span className="bg-primary/10 text-primary rounded px-1.5 py-0.5 text-[11px]">{t('setup.recommended')}</span>
                      )}
                    </div>
                    <div className="text-muted-foreground mt-0.5 text-xs">{desc}</div>
                  </div>
                  <SpeedBadge speed={speeds?.[value]} measuring={measuring} />
                  {mirror === value && <Check className="text-primary size-4" />}
                </button>
              ))}
            </div>
            <div className="mt-2 flex justify-end">
              <Button variant="ghost" size="sm" className="text-muted-foreground h-7 gap-1.5 text-xs" disabled={measuring} onClick={() => void measure()}>
                <Gauge className="size-3.5" />
                {t(measuring ? 'setup.measuring' : 'setup.remeasure')}
              </Button>
            </div>
            {install?.error && (
              <p className="text-destructive mt-4 flex items-start gap-1.5 text-xs break-all">
                <AlertCircle className="mt-px size-3.5 shrink-0" />
                {t('setup.failed', { error: install.error })}
              </p>
            )}
            <Button className="mt-6 w-full" size="lg" onClick={() => void window.audioer?.backend.installRuntime(mirror)}>
              {install?.error ? t('setup.retry') : t('setup.start')}
            </Button>
          </>
        ) : (
          <Installing state={state} />
        )}
      </div>
    </section>
  )
}

/** 单个下载源的测速结果：速度 + 延迟，不可用时显示原因。 */
function SpeedBadge({ speed, measuring }: { speed?: MirrorSpeed; measuring: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  if (!speed) {
    return measuring ? <Loader2 className="text-muted-foreground mt-0.5 size-3.5 animate-spin" /> : <span />
  }
  if (!speed.ok) {
    return (
      <span className="text-destructive mt-0.5 text-xs" title={speed.error}>
        {t('setup.unreachable')}
      </span>
    )
  }
  return (
    <span className="mt-0.5 text-right font-mono text-xs tabular-nums">
      <span className="font-medium">{(speed.mbps ?? 0).toFixed(1)} MB/s</span>
      <span className="text-muted-foreground block text-[11px]">{speed.latencyMs} ms</span>
    </span>
  )
}

function Installing({ state }: { state: BackendState }): React.JSX.Element {
  const { t } = useTranslation()
  const install = state.install!
  const [, tick] = useState(0)
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(id)
  }, [])

  // 第 1 步（PyTorch）占总进度约 80%，第 2 步约 18%，收尾 2%
  const stagePercent =
    install.stage === 1
      ? Math.min(0.8, (install.downloadedMB / EXPECTED_MB[1]) * 0.8)
      : install.stage === 2
        ? 0.8 + Math.min(0.18, (Math.max(0, install.downloadedMB - EXPECTED_MB[1]) / EXPECTED_MB[2]) * 0.18)
        : 0.98
  const elapsed = (Date.now() - install.startedAt) / 1000

  return (
    <div className="mt-6 grid gap-3">
      <div className="flex items-center gap-2 text-sm">
        <Loader2 className="text-primary size-4 animate-spin" />
        <span className="font-medium">{t(`setup.stage${install.stage}`)}</span>
        <span className="text-muted-foreground ml-auto font-mono text-xs tabular-nums">
          {(install.downloadedMB / 1024).toFixed(2)} GB · {formatDuration(elapsed)}
        </span>
      </div>
      <Progress value={stagePercent * 100} className="h-2" />
      <p className="text-muted-foreground text-xs">{t('setup.hint')}</p>
      <LogTail />
      <div>
        <Button variant="ghost" size="sm" className="text-muted-foreground h-7 text-xs" onClick={() => void window.audioer?.backend.cancelInstall()}>
          {t('common.cancel')}
        </Button>
      </div>
    </div>
  )
}

function LogTail(): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [lines, setLines] = useState<string[]>([])
  const pre = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (!open) return
    const load = (): void => void window.audioer?.backend.getLogs().then((l) => setLines(l.slice(-80)))
    load()
    const id = setInterval(load, 1000)
    return () => clearInterval(id)
  }, [open])
  useEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight
  }, [lines])
  return (
    <div>
      <Button variant="ghost" size="sm" className="h-7 gap-1.5 px-2 text-xs" onClick={() => setOpen((v) => !v)}>
        <ScrollText className="size-3.5" />
        {t(open ? 'backend.hideLogs' : 'backend.showLogs')}
      </Button>
      {open && (
        <pre ref={pre} className="bg-muted mt-2 max-h-48 overflow-auto rounded-md p-3 font-mono text-[11px] whitespace-pre-wrap">
          {lines.join('\n') || '—'}
        </pre>
      )}
    </div>
  )
}
