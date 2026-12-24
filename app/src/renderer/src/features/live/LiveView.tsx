import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertCircle,
  Captions,
  Circle,
  FileAudio,
  Languages,
  Mic,
  MonitorSpeaker,
  Radio,
  Save,
  Square,
  Trash2
} from 'lucide-react'
import { toast } from 'sonner'
import type { LanguageCode } from '@shared/types'
import type { LiveSource, TargetLanguage } from '@shared/realtime'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { listMicrophones } from '@/lib/audio/capture'
import { formatTime } from '@/lib/format'
import { isElectron } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useLive } from '@/store/live'
import { useAsrModels } from '@/store/models'
import { useSettings } from '@/store/settings'
import { useUi } from '@/store/ui'
import { LevelMeter } from './LevelMeter'

const SOURCES: { value: LiveSource; icon: typeof Mic; key: string }[] = [
  { value: 'system', icon: MonitorSpeaker, key: 'live.sourceSystem' },
  { value: 'mic', icon: Mic, key: 'live.sourceMic' },
  { value: 'both', icon: Radio, key: 'live.sourceBoth' }
]

export function LiveView(): React.JSX.Element {
  return (
    <section className="flex min-w-0 flex-1 flex-col">
      <LiveToolbar />
      <LiveError />
      <LiveTranscript />
      <LiveFooter />
    </section>
  )
}

function LiveToolbar(): React.JSX.Element {
  const { t } = useTranslation()
  const live = useSettings((s) => s.live)
  const engine = useSettings((s) => s.translation.engine)
  const setLive = useSettings((s) => s.setLive)
  const models = useAsrModels()
  const busy = useLive((s) => s.status !== 'idle')
  const overlayOpen = useLive((s) => s.overlayOpen)
  const setOverlayOpen = useLive((s) => s.setOverlayOpen)
  const [mics, setMics] = useState<MediaDeviceInfo[]>([])

  useEffect(() => {
    if (live.source === 'system') return
    const refresh = (): void => void listMicrophones().then(setMics).catch(() => setMics([]))
    refresh()
    navigator.mediaDevices.addEventListener('devicechange', refresh)
    return () => navigator.mediaDevices.removeEventListener('devicechange', refresh)
  }, [live.source])

  const usable = models.filter((m) => live.language === 'auto' || m.languages.includes(live.language))

  return (
    <div className="flex flex-col gap-2 border-b px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="bg-muted inline-flex rounded-lg p-0.5">
          {SOURCES.map(({ value, icon: Icon, key }) => (
            <button
              key={value}
              disabled={busy}
              onClick={() => setLive({ source: value })}
              className={cn(
                'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed',
                live.source === value ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <Icon className="size-3.5" />
              {t(key)}
            </button>
          ))}
        </div>

        {live.source !== 'system' && (
          <Select
            value={live.micDeviceId || 'default'}
            onValueChange={(v) => setLive({ micDeviceId: v === 'default' ? '' : v })}
            disabled={busy}
          >
            <SelectTrigger size="sm" className="h-8 w-56 text-xs">
              <Mic className="size-3.5" />
              <span className="min-w-0 flex-1 truncate text-left">
                <SelectValue />
              </span>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="default">{t('live.defaultMic')}</SelectItem>
              {mics
                .filter((m) => m.deviceId && m.deviceId !== 'default')
                .map((m) => (
                  <SelectItem key={m.deviceId} value={m.deviceId}>
                    {m.label || m.deviceId.slice(0, 8)}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        )}

        <div className="bg-border mx-1 h-5 w-px" />

        <Select
          value={live.language}
          onValueChange={(v) => {
            const language = v as LanguageCode
            // 所选模型不支持新语言时改回自动选择（与文件转写的选项一致），否则模型框是空白的，开始后才报错
            const keepModel =
              live.modelId === 'auto' || language === 'auto' || models.find((m) => m.id === live.modelId)?.languages.includes(language)
            setLive({ language, ...(keepModel ? {} : { modelId: 'auto' }) })
          }}
          disabled={busy}
        >
          <SelectTrigger size="sm" className="h-8 w-32 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(['auto', 'zh', 'en', 'ja'] as const).map((l) => (
              <SelectItem key={l} value={l}>
                {t(`lang.${l}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={live.modelId} onValueChange={(v) => setLive({ modelId: v })} disabled={busy}>
          <SelectTrigger size="sm" className="h-8 w-48 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">{t('newTask.autoModel')}</SelectItem>
            {usable.map((m) => (
              <SelectItem key={m.id} value={m.id} disabled={m.status !== 'installed'}>
                {m.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="flex-1" />

        <Tooltip>
          <TooltipTrigger asChild>
            <span>
              <Button
                variant={overlayOpen ? 'default' : 'outline'}
                size="sm"
                className="h-8 gap-1.5 text-xs"
                disabled={!isElectron}
                onClick={() => setOverlayOpen(!overlayOpen)}
              >
                <Captions className="size-3.5" />
                {t('live.overlay')}
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-64">{t(isElectron ? 'live.overlayHint' : 'live.overlayDesktopOnly')}</TooltipContent>
        </Tooltip>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
        <label className="flex cursor-pointer items-center gap-2">
          <Switch checked={live.translate} onCheckedChange={(v) => setLive({ translate: v })} className="scale-90" />
          <Languages className="text-muted-foreground size-3.5" />
          <span>{t('live.translate')}</span>
        </label>
        {live.translate && (
          <>
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">{t('live.target')}</span>
              <Select value={live.target} onValueChange={(v) => setLive({ target: v as TargetLanguage })}>
                <SelectTrigger size="sm" className="h-7 w-28 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(['zh', 'en', 'ja'] as const).map((l) => (
                    <SelectItem key={l} value={l}>
                      {t(`lang.${l}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <button
              className="text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
              onClick={() => useUi.getState().setView('settings')}
            >
              {t('live.engine')}: {t(`translation.${engine}`)}
            </button>
          </>
        )}
        <div className="flex-1" />
        <label className="text-muted-foreground flex cursor-pointer items-center gap-2">
          <Switch checked={live.record} onCheckedChange={(v) => setLive({ record: v })} disabled={busy} className="scale-90" />
          {t('live.record')}
        </label>
      </div>
    </div>
  )
}

function LiveError(): React.JSX.Element | null {
  const { t } = useTranslation()
  const error = useLive((s) => s.error)
  const detail = useLive((s) => s.errorDetail)
  if (!error) return null
  return (
    <div className="bg-destructive/[0.06] flex items-start gap-3 border-b px-4 py-3">
      <AlertCircle className="text-destructive mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 text-sm">
        <div className="font-medium">{t(`live.error.${error}`)}</div>
        {error === 'unknown' || error === 'backend' ? (
          <div className="text-muted-foreground truncate font-mono text-xs">{detail}</div>
        ) : null}
      </div>
    </div>
  )
}

function LiveTranscript(): React.JSX.Element {
  const { t } = useTranslation()
  const segments = useLive((s) => s.segments)
  const partial = useLive((s) => s.partial)
  const status = useLive((s) => s.status)
  const showTranslation = useSettings((s) => s.live.translate)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  // Stick to the bottom unless the user scrolled up to read
  useEffect(() => {
    const el = scrollRef.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [segments, partial])

  if (!segments.length && !partial) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <div className="bg-primary/10 text-primary grid size-14 place-items-center rounded-2xl">
          {status === 'running' ? <Radio className="size-6 animate-pulse" /> : <Captions className="size-6" />}
        </div>
        <p className="text-lg font-semibold">{t(status === 'running' ? 'live.listening' : 'live.emptyTitle')}</p>
        <p className="text-muted-foreground max-w-md text-sm">{t('live.emptyHint')}</p>
      </div>
    )
  }

  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-y-auto px-6 py-4"
      onScroll={(e) => {
        const el = e.currentTarget
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
      }}
    >
      <div className="mx-auto flex max-w-4xl flex-col gap-4">
        {segments.map((s) => (
          <div key={s.id} className="animate-in fade-in slide-in-from-bottom-1 flex gap-4 duration-200">
            <span className="text-muted-foreground mt-1 shrink-0 font-mono text-xs tabular-nums">
              {formatTime(s.start, { fraction: false })}
            </span>
            <div className="min-w-0 flex-1" lang={s.language}>
              <p className="text-[17px] leading-relaxed">{s.text}</p>
              {showTranslation && (
                <p className={cn('text-primary mt-0.5 text-[15px] leading-relaxed', !s.translation && 'opacity-40')}>
                  {s.translation ?? '…'}
                </p>
              )}
            </div>
          </div>
        ))}
        {partial && (
          <div className="flex gap-4">
            <span className="text-muted-foreground mt-1 shrink-0 font-mono text-xs tabular-nums">
              {formatTime(partial.start, { fraction: false })}
            </span>
            <p className="text-foreground/60 min-w-0 flex-1 text-[17px] leading-relaxed">
              {partial.text}
              <span className="bg-primary ml-0.5 inline-block h-[1.1em] w-0.5 translate-y-[3px] animate-pulse" />
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

function Elapsed(): React.JSX.Element | null {
  const startedAt = useLive((s) => s.startedAt)
  const running = useLive((s) => s.status === 'running')
  const [, tick] = useState(0)
  useEffect(() => {
    if (!running) return
    const id = setInterval(() => tick((n) => n + 1), 500)
    return () => clearInterval(id)
  }, [running])
  if (!running || !startedAt) return null
  return <span className="font-mono text-sm tabular-nums">{formatTime((Date.now() - startedAt) / 1000, { fraction: false })}</span>
}

function LiveFooter(): React.JSX.Element {
  const { t } = useTranslation()
  const status = useLive((s) => s.status)
  const latency = useLive((s) => s.latencyMs)
  const finished = useLive((s) => s.finished)
  const { start, stop, clear, saveAsTask } = useLive.getState()
  const [saving, setSaving] = useState(false)
  const running = status === 'running'
  const busy = status === 'starting' || status === 'stopping'

  return (
    <div className="bg-sidebar flex h-20 shrink-0 items-center gap-4 border-t px-6">
      <div className="flex w-56 items-center gap-3">
        <LevelMeter />
        <div className="flex flex-col">
          <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
            {running && <Circle className="size-2 animate-pulse fill-red-500 text-red-500" />}
            {t(`live.status.${status}`)}
          </span>
          <Elapsed />
        </div>
      </div>

      <div className="flex flex-1 justify-center">
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              disabled={busy}
              onClick={() => void (running ? stop() : start())}
              className={cn(
                'grid size-14 place-items-center rounded-full shadow-md transition-all hover:scale-105 active:scale-95 disabled:opacity-50',
                running ? 'bg-red-500 text-white' : 'bg-primary text-primary-foreground'
              )}
            >
              {running ? <Square className="size-5" fill="currentColor" /> : <Mic className="size-6" />}
            </button>
          </TooltipTrigger>
          <TooltipContent>
            {t(running ? 'live.stop' : 'live.start')}
            <kbd className="ml-2 font-mono opacity-70">Ctrl+Shift+R</kbd>
          </TooltipContent>
        </Tooltip>
      </div>

      <div className="flex w-56 items-center justify-end gap-2">
        {running && latency !== null && (
          <span className="text-muted-foreground text-xs">{t('live.latency', { ms: latency })}</span>
        )}
        {!running && finished && (
          <>
            <Button variant="ghost" size="sm" className="h-8 gap-1.5 text-xs" onClick={clear} disabled={saving}>
              <Trash2 className="size-3.5" />
              {t('live.discard')}
            </Button>
            <Button
              size="sm"
              className="h-8 gap-1.5 text-xs"
              disabled={saving}
              onClick={async () => {
                setSaving(true)
                try {
                  const id = await saveAsTask()
                  if (id) {
                    toast.success(t('live.saved'))
                    useUi.getState().setView('transcribe')
                  }
                } finally {
                  setSaving(false)
                }
              }}
            >
              {finished.recording ? <FileAudio className="size-3.5" /> : <Save className="size-3.5" />}
              {t('live.saveAsTask')}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
