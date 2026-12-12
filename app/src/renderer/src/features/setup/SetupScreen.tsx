import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, Gauge, Globe, Loader2, MapPin, PackageOpen, RefreshCw, ScrollText } from 'lucide-react'
import type { BackendState } from '@shared/backend'
import { MIRROR_CHOICES, type DownloadMode, type SourceSpeed } from '@shared/download'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { formatDuration } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useSettings } from '@/store/settings'

/** PyTorch 与其余依赖解压后的大致体积（MB），用于估算进度 */
const EXPECTED_MB = { 1: 4300, 2: 1000 } as const

/**
 * 打包版首次运行：安装 Python 运行环境（PyTorch 等，约 3 GB 下载 / 5 GB 磁盘）。
 * 选择下载源后开始（与“设置 → 下载”的全局下载源是同一个设置，在这里的选择会保存下来）；
 * 完成后主进程自动启动后端，本界面随之消失。
 *
 * 应用升级改了依赖时（install.update）：不需要用户操作，按全局下载源自动增量更新原有的运行环境，
 * 只显示进度；更新失败时才显示下载源选择，可重试更新或整体重新安装。
 */
export function SetupScreen({ state }: { state: BackendState }): React.JSX.Element {
  const { t } = useTranslation()
  const download = useSettings((s) => s.download)
  const setDownload = useSettings((s) => s.setDownload)
  // 初始为全局设置（中文界面默认国内镜像）；测速后自动选更快的，用户手动选过之后不再覆盖
  const [mode, setMode] = useState<DownloadMode>(download.mode)
  const installing = state.status === 'installing'
  const install = state.install
  const update = install?.update === true
  // 增量更新：进入 setup 状态后立即自动开始（每次进入只自动开始一次；失败后由用户重试）
  const autoStarted = useRef(false)
  useEffect(() => {
    if (state.status !== 'setup' || !update || install?.error || autoStarted.current) return
    autoStarted.current = true
    void window.audioer?.backend.installRuntime(useSettings.getState().download)
  }, [state.status, update, install?.error])
  const showProgress = installing || (update && !install?.error)

  const [speeds, setSpeeds] = useState<Partial<Record<DownloadMode, SourceSpeed>> | null>(null)
  const [recommended, setRecommended] = useState<DownloadMode | null>(null)
  const [measuring, setMeasuring] = useState(false)
  const userPicked = useRef(false)
  const measure = async (): Promise<void> => {
    const bridge = window.audioer
    if (!bridge) return
    setMeasuring(true)
    setSpeeds(null)
    try {
      const { results, recommended: best } = await bridge.backend.measureMirrors(useSettings.getState().download)
      setSpeeds(results)
      setRecommended(best)
      if (!userPicked.current) setMode(best)
    } finally {
      setMeasuring(false)
    }
  }
  useEffect(() => {
    // 增量更新自动开始，不需要先测速（失败后可手动“重新测速”）
    if (!installing && !update) void measure()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const mirrorName = (id: string): string => t(`download.names.${id}`)
  const sources: { value: DownloadMode; icon: typeof Globe; title: string; desc: string }[] = [
    {
      value: 'mirror',
      icon: MapPin,
      title: t('setup.china'),
      desc: t('setup.chinaDesc', { pypi: mirrorName(download.pypi), torch: mirrorName(download.torch) })
    },
    { value: 'direct', icon: Globe, title: t('setup.official'), desc: t('setup.officialDesc') }
  ]
  // 换了镜像后原来的测速结果不再适用
  const pickMirror = (patch: { pypi?: string; torch?: string }): void => {
    setDownload(patch as Partial<typeof download>)
    setSpeeds((prev) => (prev ? { ...prev, mirror: undefined } : prev))
    if (recommended === 'mirror') setRecommended(null)
  }
  /** full：增量更新失败后整体重新安装 */
  const start = (full = false): void => {
    // 保存为全局下载源：之后的模型、推理程序下载也按此进行
    setDownload({ mode })
    void window.audioer?.backend.installRuntime({ ...useSettings.getState().download, mode }, full)
  }

  return (
    <section className="flex min-w-0 flex-1 items-center justify-center overflow-y-auto p-8">
      <div className="w-full max-w-xl">
        <div className="bg-primary/10 text-primary mb-4 grid size-12 place-items-center rounded-2xl">
          <PackageOpen className="size-6" />
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">{t(update ? 'setup.updateTitle' : 'setup.title')}</h1>
        <p className="text-muted-foreground mt-2 text-sm">{t(update ? 'setup.updateDesc' : 'setup.desc')}</p>
        {install?.target && (
          <p className="text-muted-foreground mt-1 truncate font-mono text-xs" title={install.target}>
            {t('setup.target', { path: install.target })}
          </p>
        )}

        {!showProgress ? (
          <>
            <div className="mt-6 grid gap-2">
              {sources.map(({ value, icon: Icon, title, desc }) => (
                <button
                  key={value}
                  onClick={() => {
                    userPicked.current = true
                    setMode(value)
                  }}
                  className={cn(
                    'flex items-start gap-3 rounded-xl border p-4 text-left transition-colors',
                    mode === value ? 'border-primary bg-primary/5' : 'hover:bg-accent'
                  )}
                >
                  <Icon className={cn('mt-0.5 size-4', mode === value ? 'text-primary' : 'text-muted-foreground')} />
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
                  {mode === value && <Check className="text-primary size-4" />}
                </button>
              ))}
            </div>
            {/* 国内镜像：可更换 PyPI 与 PyTorch 镜像（某个镜像不可用或限流时） */}
            {mode === 'mirror' && (
              <div className="mt-3 grid grid-cols-2 gap-2" data-testid="setup-mirrors">
                {(['pypi', 'torch'] as const).map((category) => (
                  <label key={category} className="grid gap-1 text-xs">
                    <span className="text-muted-foreground">{t(`download.${category}`)}</span>
                    <Select value={download[category]} onValueChange={(v) => pickMirror({ [category]: v })}>
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {MIRROR_CHOICES[category].map((id) => (
                          <SelectItem key={id} value={id} className="text-xs">
                            {mirrorName(id)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                ))}
              </div>
            )}
            <div className="mt-2 flex justify-end">
              <Button variant="ghost" size="sm" className="text-muted-foreground h-7 gap-1.5 text-xs" disabled={measuring} onClick={() => void measure()}>
                <Gauge className="size-3.5" />
                {t(measuring ? 'setup.measuring' : 'setup.remeasure')}
              </Button>
            </div>
            {install?.error && (
              <p className="text-destructive mt-4 flex items-start gap-1.5 text-xs break-all">
                <AlertCircle className="mt-px size-3.5 shrink-0" />
                {t(update ? 'setup.updateFailed' : 'setup.failed', { error: install.error })}
              </p>
            )}
            <Button className="mt-6 w-full" size="lg" onClick={() => start()}>
              {update ? t('setup.retryUpdate') : install?.error ? t('setup.retry') : t('setup.start')}
            </Button>
            {update && (
              <div className="mt-3 flex items-center justify-between gap-3">
                <p className="text-muted-foreground text-xs">{t('setup.reinstallHint')}</p>
                <Button variant="outline" size="sm" className="shrink-0 gap-1.5" onClick={() => start(true)}>
                  <RefreshCw className="size-3.5" />
                  {t('setup.reinstall')}
                </Button>
              </div>
            )}
          </>
        ) : (
          <Installing state={state} />
        )}
      </div>
    </section>
  )
}

/** 单个下载源的测速结果：速度 + 延迟，不可用时显示原因。 */
function SpeedBadge({ speed, measuring }: { speed?: SourceSpeed; measuring: boolean }): React.JSX.Element {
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
  // 自动开始增量更新前（setup 状态）还没有开始时间
  const elapsed = install.startedAt ? (Date.now() - install.startedAt) / 1000 : 0
  const update = install.update === true

  return (
    <div className="mt-6 grid gap-3" data-testid="setup-progress">
      <div className="flex items-center gap-2 text-sm">
        <Loader2 className="text-primary size-4 animate-spin" />
        <span className="font-medium">{t(update ? `setup.updateStage${install.stage}` : `setup.stage${install.stage}`)}</span>
        <span className="text-muted-foreground ml-auto font-mono text-xs tabular-nums">
          {(install.downloadedMB / 1024).toFixed(2)} GB · {formatDuration(elapsed)}
        </span>
      </div>
      {update ? (
        // 增量更新的下载量事先不知道（取决于哪些包有变化），显示不定进度
        <div className="bg-primary/20 relative h-2 overflow-hidden rounded-full">
          <div className="bg-primary absolute inset-y-0 w-[35%] animate-[indeterminate_1.6s_ease-in-out_infinite] rounded-full" />
        </div>
      ) : (
        <Progress value={stagePercent * 100} className="h-2" />
      )}
      <p className="text-muted-foreground text-xs">{t(update ? 'setup.updateHint' : 'setup.hint')}</p>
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
