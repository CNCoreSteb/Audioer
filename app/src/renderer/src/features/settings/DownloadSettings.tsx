import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Gauge, Globe, Loader2, MapPin, Sparkles } from 'lucide-react'
import {
  MIRROR_CHOICES,
  normalizeProxyPrefix,
  type DownloadMode,
  type DownloadSources,
  type SourceCategory,
  type SourceSpeed
} from '@shared/download'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { useSettings } from '@/store/settings'
import { Field, Section } from './parts'

const CATEGORIES: SourceCategory[] = ['model', 'pypi', 'torch', 'github']

/** 测速结果：类别 → 候选 id（'direct' 为官方源）→ 结果；null 表示正在测 */
type Speeds = Partial<Record<SourceCategory, Record<string, SourceSpeed | null>>>

/**
 * 设置 → 下载：全局下载源。一键在“直连”（官方源）与“国内镜像”之间切换；国内镜像下模型、Python 依赖、
 * PyTorch、GitHub 各自选择镜像。测速在主进程进行（桌面版才有），结果显示在各下拉项中，可一键改用最快的镜像。
 */
export function DownloadSettingsSection(): React.JSX.Element {
  const { t } = useTranslation()
  const download = useSettings((s) => s.download)
  const setDownload = useSettings((s) => s.setDownload)
  const { speeds, running, run } = useSpeedTest(download.githubCustom)

  const modes: { value: DownloadMode; icon: typeof Globe; label: string; desc: string }[] = [
    { value: 'direct', icon: Globe, label: t('download.direct'), desc: t('download.directDesc') },
    { value: 'mirror', icon: MapPin, label: t('download.mirror'), desc: t('download.mirrorDesc') }
  ]

  // 每类中测得最快且可用的镜像（不含官方源）
  const fastest = (category: SourceCategory): string | null => {
    const results = speeds[category]
    if (!results) return null
    const ok = Object.entries(results).filter(
      (e): e is [string, SourceSpeed] => e[0] !== 'direct' && !!e[1]?.ok
    )
    ok.sort((a, b) => (b[1].mbps ?? 0) - (a[1].mbps ?? 0))
    return ok[0]?.[0] ?? null
  }
  const tested = !running && CATEGORIES.some((c) => speeds[c])
  const useFastest = (): void => {
    const patch: Partial<DownloadSources> = {}
    for (const c of CATEGORIES) {
      const best = fastest(c)
      if (best) (patch as Record<string, string>)[c] = best
    }
    setDownload(patch)
  }

  return (
    <Section title={t('download.title')} hint={t('download.hint')}>
      <Field label={t('download.mode')}>
        <div className="grid grid-cols-2 gap-2" role="radiogroup" data-testid="download-mode">
          {modes.map(({ value, icon: Icon, label, desc }) => (
            <button
              key={value}
              role="radio"
              aria-checked={download.mode === value}
              onClick={() => setDownload({ mode: value })}
              className={cn(
                'flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors',
                download.mode === value ? 'border-primary bg-primary/5' : 'hover:bg-accent'
              )}
            >
              <Icon className={cn('mt-0.5 size-4 shrink-0', download.mode === value ? 'text-primary' : 'text-muted-foreground')} />
              <span className="min-w-0">
                <span className={cn('block text-sm font-medium', download.mode === value && 'text-primary')}>{label}</span>
                <span className="text-muted-foreground block text-xs">{desc}</span>
              </span>
            </button>
          ))}
        </div>
      </Field>

      {download.mode === 'mirror' && (
        <div className="grid gap-4 rounded-lg border p-4" data-testid="mirror-choices">
          {CATEGORIES.map((category) => (
            <MirrorRow
              key={category}
              category={category}
              value={download[category]}
              onChange={(v) => setDownload({ [category]: v } as Partial<DownloadSources>)}
              speeds={speeds[category]}
            />
          ))}
          {download.github === 'custom' && <GithubCustomField />}
        </div>
      )}

      {window.audioer && (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" className="h-8 gap-1.5" disabled={running} onClick={() => void run()}>
              {running ? <Loader2 className="size-3.5 animate-spin" /> : <Gauge className="size-3.5" />}
              {t(running ? 'download.testing' : 'download.test')}
            </Button>
            {tested && download.mode === 'mirror' && CATEGORIES.some((c) => fastest(c)) && (
              <Button variant="ghost" size="sm" className="h-8 gap-1.5" onClick={useFastest}>
                <Sparkles className="size-3.5" />
                {t('download.useFastest')}
              </Button>
            )}
          </div>
          {/* 直连模式下镜像下拉框不显示，在这里列出对比，便于决定是否切换 */}
          {download.mode === 'direct' && CATEGORIES.some((c) => speeds[c]) && (
            <ul className="text-muted-foreground grid gap-1 text-xs" data-testid="speed-summary">
              {CATEGORIES.map((c) => {
                const best = fastest(c)
                return (
                  <li key={c} className="flex flex-wrap items-center gap-x-1.5">
                    <span className="text-foreground">{t(`download.${c}`)}</span>
                    <span>· {t('download.direct')}</span>
                    <SpeedText speed={speeds[c]?.direct} />
                    {best && (
                      <>
                        <span>· {t(`download.names.${best}`)}</span>
                        <SpeedText speed={speeds[c]?.[best]} />
                      </>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </Section>
  )
}

/** 一类资源的镜像选择；测速后下拉项显示速度，右侧显示直连速度作参考 */
function MirrorRow(props: {
  category: SourceCategory
  value: string
  onChange: (value: string) => void
  speeds?: Record<string, SourceSpeed | null>
}): React.JSX.Element {
  const { t } = useTranslation()
  const { category, speeds } = props
  return (
    <Field label={t(`download.${category}`)} hint={t(`download.${category}Hint`)}>
      <div className="flex items-center gap-3">
        <Select value={props.value} onValueChange={props.onChange}>
          <SelectTrigger className="w-72" data-testid={`mirror-${category}`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {MIRROR_CHOICES[category].map((id) => (
              <SelectItem key={id} value={id}>
                <span className="flex w-56 items-center justify-between gap-3">
                  {t(`download.names.${id}`)}
                  {speeds && id in speeds && <SpeedText speed={speeds[id]} />}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {speeds && 'direct' in speeds && (
          <span className="text-muted-foreground flex items-center gap-1 text-xs">
            {t('download.direct')}
            <SpeedText speed={speeds.direct} />
          </span>
        )}
      </div>
    </Field>
  )
}

/** 自定义 GitHub 代理前缀：失焦时规范化（补末尾 /），无效时提示将直连 */
function GithubCustomField(): React.JSX.Element {
  const { t } = useTranslation()
  const value = useSettings((s) => s.download.githubCustom)
  const setDownload = useSettings((s) => s.setDownload)
  const [draft, setDraft] = useState(value)
  const invalid = draft.trim() !== '' && normalizeProxyPrefix(draft) === null
  const commit = (): void => {
    const normalized = normalizeProxyPrefix(draft)
    const next = normalized ?? draft.trim()
    setDraft(next)
    setDownload({ githubCustom: next })
  }
  return (
    <Field label={t('download.githubCustom')} hint={invalid || !draft.trim() ? t('download.githubCustomInvalid') : undefined}>
      <Input
        value={draft}
        placeholder="https://example.com/"
        className={cn('font-mono text-xs', invalid && 'border-destructive')}
        aria-invalid={invalid}
        data-testid="github-custom"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
      />
    </Field>
  )
}

/** 单个测速结果：速度；不可用时显示原因（悬停）；null 为正在测 */
function SpeedText({ speed }: { speed: SourceSpeed | null | undefined }): React.JSX.Element | null {
  const { t } = useTranslation()
  if (speed === undefined) return null
  if (speed === null) return <Loader2 className="text-muted-foreground size-3 animate-spin" />
  if (!speed.ok) {
    return (
      <span className="text-destructive text-xs" title={speed.error}>
        {t('download.unreachable')}
      </span>
    )
  }
  return (
    <span className="font-mono text-xs tabular-nums" title={`${speed.latencyMs} ms`}>
      {(speed.mbps ?? 0).toFixed(1)} MB/s
    </span>
  )
}

/**
 * 测速：四类资源同时进行（各自不同的服务器）；同一类内逐个测（避免同类镜像互相抢带宽导致比较失真）。
 * 每类先测官方源，再测各镜像。
 */
function useSpeedTest(githubCustom: string): { speeds: Speeds; running: boolean; run: () => Promise<void> } {
  const [speeds, setSpeeds] = useState<Speeds>({})
  const [running, setRunning] = useState(false)
  const run = async (): Promise<void> => {
    const bridge = window.audioer
    if (!bridge) return
    setRunning(true)
    const candidates = (c: SourceCategory): string[] =>
      ['direct', ...MIRROR_CHOICES[c]].filter((id) => id !== 'custom' || normalizeProxyPrefix(githubCustom))
    setSpeeds(Object.fromEntries(CATEGORIES.map((c) => [c, Object.fromEntries(candidates(c).map((id) => [id, null]))])))
    try {
      await Promise.all(
        CATEGORIES.map(async (c) => {
          for (const id of candidates(c)) {
            const result = await bridge.downloads.probe(c, id, githubCustom).catch(
              (e: Error): SourceSpeed => ({ ok: false, error: e.message })
            )
            setSpeeds((prev) => ({ ...prev, [c]: { ...prev[c], [id]: result } }))
          }
        })
      )
    } finally {
      setRunning(false)
    }
  }
  return { speeds, running, run }
}
