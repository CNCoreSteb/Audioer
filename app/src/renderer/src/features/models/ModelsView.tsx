import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, Download, FolderInput, HardDrive, MemoryStick, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import type { LanguageCode, ModelInfo } from '@shared/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { api } from '@/lib/api'
import { formatSize } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useModels } from '@/store/models'
import { ManualDownloadDialog } from './ManualDownloadDialog'

type Filter = 'all' | Exclude<LanguageCode, 'auto'>

const ENGINE_LABEL: Record<ModelInfo['engine'], string> = {
  'faster-whisper': 'faster-whisper',
  'qwen3-asr': 'Qwen3-ASR',
  'hf-transformers': 'Transformers'
}

export function ModelsView(): React.JSX.Element {
  const { t } = useTranslation()
  const models = useModels((s) => s.models)
  const [filter, setFilter] = useState<Filter>('all')
  const [manual, setManual] = useState<ModelInfo | null>(null)
  const installed = models.filter((m) => m.status === 'installed')
  const shown = filter === 'all' ? models : models.filter((m) => m.languages.includes(filter))

  return (
    <div className="min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-5xl px-8 py-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{t('models.title')}</h1>
            <p className="text-muted-foreground mt-1 max-w-2xl text-sm">{t('models.subtitle')}</p>
          </div>
          <div className="text-muted-foreground flex items-center gap-1.5 text-xs">
            <HardDrive className="size-3.5" />
            {t('models.installedCount', {
              count: installed.length,
              size: formatSize(installed.reduce((a, m) => a + m.sizeMB, 0))
            })}
          </div>
        </div>

        <div className="bg-muted mt-6 inline-flex rounded-lg p-0.5">
          {(['all', 'zh', 'en', 'ja'] as Filter[]).map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={cn(
                'rounded-md px-3 py-1 text-xs font-medium transition-colors',
                filter === f ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {f === 'all' ? t('models.filterAll') : t(`lang.${f}`)}
            </button>
          ))}
        </div>

        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {shown.map((m) => (
            <ModelCard key={m.id} model={m} onManual={() => setManual(m)} />
          ))}
        </div>
      </div>
      <ManualDownloadDialog model={manual} onClose={() => setManual(null)} />
    </div>
  )
}

/** 根据进度变化估算下载速度（MB/s），平滑处理。 */
function useDownloadSpeed(m: ModelInfo): number | null {
  const last = useRef<{ p: number; t: number } | null>(null)
  const [speed, setSpeed] = useState<number | null>(null)
  useEffect(() => {
    if (m.status !== 'downloading' || m.downloadProgress === undefined) {
      last.current = null
      setSpeed(null)
      return
    }
    const now = performance.now()
    const prev = last.current
    if (prev && now - prev.t > 300) {
      const mbps = ((m.downloadProgress - prev.p) * m.sizeMB) / ((now - prev.t) / 1000)
      if (mbps >= 0) setSpeed((s) => (s === null ? mbps : s * 0.6 + mbps * 0.4))
      last.current = { p: m.downloadProgress, t: now }
    } else if (!prev) {
      last.current = { p: m.downloadProgress, t: now }
    }
  }, [m.status, m.downloadProgress, m.sizeMB])
  return speed
}

function Dots({ value }: { value: number }): React.JSX.Element {
  return (
    <span className="inline-flex gap-0.5">
      {[1, 2, 3, 4, 5].map((i) => (
        <span key={i} className={cn('size-1.5 rounded-full', i <= value ? 'bg-primary' : 'bg-muted-foreground/20')} />
      ))}
    </span>
  )
}

function ModelCard({ model: m, onManual }: { model: ModelInfo; onManual: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const percent = Math.round((m.downloadProgress ?? 0) * 100)
  const speed = useDownloadSpeed(m)

  return (
    <div
      className={cn(
        'bg-card flex flex-col gap-3 rounded-xl border p-4 transition-colors',
        m.status === 'installed' && 'border-primary/25'
      )}
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{m.name}</h3>
            {m.recommendedFor.map((l) => (
              <Badge key={l} className="bg-primary/10 text-primary h-5 border-0 px-1.5 text-[11px]">
                {t('models.recommended', { lang: t(`lang.${l}`) })}
              </Badge>
            ))}
          </div>
          <div className="text-muted-foreground mt-0.5 truncate font-mono text-[11px]" title={m.repo}>
            {m.repo}
          </div>
        </div>
        <div className="flex gap-1">
          {m.languages.map((l) => (
            <span
              key={l}
              className="bg-muted text-muted-foreground grid size-6 place-items-center rounded-md text-[11px] font-medium"
              title={t(`lang.${l}`)}
            >
              {t(`langShort.${l}`)}
            </span>
          ))}
        </div>
      </div>

      <dl className="grid grid-cols-4 gap-2 text-xs">
        <Stat label={t('models.engine')} value={ENGINE_LABEL[m.engine]} />
        <Stat label={t('models.size')} value={formatSize(m.sizeMB)} icon={<HardDrive className="size-3" />} />
        <Stat label={t('models.vram')} value={`~${formatSize(m.vramMB)}`} icon={<MemoryStick className="size-3" />} />
        <div className="grid gap-1">
          <dt className="text-muted-foreground flex items-center justify-between">
            {t('models.speed')} <Dots value={m.speed} />
          </dt>
          <dt className="text-muted-foreground flex items-center justify-between">
            {t('models.accuracy')} <Dots value={m.accuracy} />
          </dt>
        </div>
      </dl>

      <div className="mt-auto flex items-center gap-2 pt-1">
        {m.status === 'installed' && (
          <>
            <span className="text-success flex items-center gap-1 text-xs font-medium">
              <Check className="size-3.5" />
              {t('models.installed')}
            </span>
            <div className="flex-1" />
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-destructive h-7 gap-1 text-xs"
              onClick={() => void run(() => api.deleteModel(m.id))}
            >
              <Trash2 className="size-3.5" />
              {t('models.delete')}
            </Button>
          </>
        )}
        {m.status === 'downloading' && (
          <>
            <div className="flex-1">
              <div className="text-muted-foreground mb-1 flex justify-between text-xs">
                {/* 列文件、解析 CDN 地址期间还没有字节到达，显示“正在连接” */}
                <span>{(m.downloadProgress ?? 0) > 0 ? t('models.downloading', { percent }) : t('models.connecting')}</span>
                {speed !== null && speed > 0.05 && <span className="font-mono tabular-nums">{speed.toFixed(1)} MB/s</span>}
              </div>
              <Progress value={percent} className="h-1.5" />
            </div>
            <Button variant="ghost" size="sm" className="h-7 gap-1 text-xs" onClick={() => void run(() => api.cancelDownload(m.id))}>
              <X className="size-3.5" />
              {t('models.cancel')}
            </Button>
          </>
        )}
        {m.status === 'available' && (
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 text-xs"
            disabled={!!m.unavailableReason}
            onClick={() => void run(() => api.downloadModel(m.id))}
          >
            <Download className="size-3.5" />
            {t('models.download')}
          </Button>
        )}
        {m.status === 'available' && !m.unavailableReason && (
          <Button variant="ghost" size="sm" className="text-muted-foreground h-7 gap-1.5 text-xs" onClick={onManual}>
            <FolderInput className="size-3.5" />
            {t('manual.button')}
          </Button>
        )}
      </div>

      {/* 引擎不可用 / 上次下载失败的原因 */}
      {(m.unavailableReason || (m.downloadError && m.status === 'available')) && (
        <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
          <AlertCircle className={cn('mt-px size-3.5 shrink-0', m.downloadError && 'text-destructive')} />
          <span className="break-all">{m.unavailableReason ?? t('models.downloadFailed', { error: m.downloadError })}</span>
        </p>
      )}
    </div>
  )
}

/** 执行接口调用，失败时弹出错误提示（例如下载源不受支持、后端未连接）。 */
async function run(fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err))
  }
}

function Stat(props: { label: string; value: string; icon?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="grid gap-0.5">
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className="flex items-center gap-1 font-medium">
        {props.icon}
        {props.value}
      </dd>
    </div>
  )
}
