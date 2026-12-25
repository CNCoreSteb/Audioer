import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, Cloud, Download, FileInput, FolderInput, HardDrive, Info, MemoryStick, Package, Pencil, Plus, Sparkles, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import type { LanguageCode, ModelInfo } from '@shared/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { api, currentApi, HttpApi } from '@/lib/api'
import { formatSize } from '@/lib/format'
import { isAsr, isLlm, recommendedTranslationModelId, resolveBuiltinModel } from '@/lib/models'
import { isElectron } from '@/lib/platform'
import { saveRemoteKey } from '@/lib/remote-key'
import { cn } from '@/lib/utils'
import { useBackend } from '@/store/backend'
import { useModels } from '@/store/models'
import { useSettings } from '@/store/settings'
import { useUi, type ModelsTab } from '@/store/ui'
import { AddModelDialog } from './AddModelDialog'
import { ManualDownloadDialog } from './ManualDownloadDialog'
import { RemoteServiceDialog } from './RemoteServiceDialog'
import { RuntimeCard, runAction as run } from './llm-parts'

type Filter = 'all' | Exclude<LanguageCode, 'auto'>

const ENGINE_LABEL: Record<ModelInfo['engine'], string> = {
  'faster-whisper': 'faster-whisper',
  'qwen3-asr': 'Qwen3-ASR',
  'hf-transformers': 'Transformers',
  'llama.cpp': 'llama.cpp',
  'openai-api': 'OpenAI API'
}

/** 显卡总显存（MB），用于推荐翻译模型；未连接真实后端或没有 GPU 信息时为 undefined */
function useGpuVram(): number | undefined {
  const apiVersion = useBackend((s) => s.apiVersion)
  return useMemo(() => {
    void apiVersion // 后端切换后重新读取
    const impl = currentApi()
    return impl instanceof HttpApi ? impl.health.gpu?.vramTotalMB : undefined
  }, [apiVersion])
}

export function ModelsView(): React.JSX.Element {
  const { t } = useTranslation()
  const models = useModels((s) => s.models)
  const tab = useUi((s) => s.modelsTab)
  const setTab = useUi((s) => s.setModelsTab)
  const [filter, setFilter] = useState<Filter>('all')
  const [manual, setManual] = useState<ModelInfo | null>(null)
  const [adding, setAdding] = useState(false)
  /** 外部服务对话框：new 为接入新服务，否则为正在编辑的服务 */
  const [remote, setRemote] = useState<ModelInfo | 'new' | null>(null)
  const installed = models.filter((m) => m.status === 'installed' && !m.remote)
  const asr = models.filter(isAsr)
  const shown = filter === 'all' ? asr : asr.filter((m) => m.languages.includes(filter))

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

        {/* 分组：语音识别 / 翻译模型 */}
        <div className="mt-6 flex gap-5 border-b">
          {(['asr', 'llm'] as ModelsTab[]).map((k) => (
            <button
              key={k}
              onClick={() => setTab(k)}
              className={cn(
                '-mb-px border-b-2 px-0.5 pb-2 text-sm font-medium transition-colors',
                tab === k ? 'border-primary text-foreground' : 'text-muted-foreground hover:text-foreground border-transparent'
              )}
            >
              {t(k === 'asr' ? 'models.tabAsr' : 'models.tabLlm')}
            </button>
          ))}
        </div>

        {tab === 'asr' ? (
          <>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
              <div className="bg-muted inline-flex rounded-lg p-0.5">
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
              <div className="flex gap-2">
                <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={() => setRemote('new')}>
                  <Cloud className="size-3.5" />
                  {t('remoteAsr.button')}
                </Button>
                <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={() => setAdding(true)}>
                  <Plus className="size-3.5" />
                  {t('addModel.button')}
                </Button>
              </div>
            </div>

            <div className="mt-4 grid gap-3 md:grid-cols-2">
              {shown.map((m) => (
                <ModelCard key={m.id} model={m} onManual={() => setManual(m)} onEdit={() => setRemote(m)} />
              ))}
            </div>
          </>
        ) : (
          <TranslationModels models={models.filter(isLlm)} onManual={setManual} />
        )}
      </div>
      <ManualDownloadDialog model={manual} onClose={() => setManual(null)} />
      <AddModelDialog open={adding} onClose={() => setAdding(false)} />
      <RemoteServiceDialog open={remote !== null} editing={remote === 'new' ? null : remote} onClose={() => setRemote(null)} />
    </div>
  )
}

/** 根据进度变化估算下载速度（MB/s），平滑处理。 */
function useDownloadSpeed(m: ModelInfo): number | null {
  const last = useRef<{ p: number; t: number } | null>(null)
  const [speed, setSpeed] = useState<number | null>(null)
  // 安装运行组件阶段的进度按组件下载量估算、转换格式阶段没有进度，都不显示速度；进入下载文件阶段后重新计算
  const files = m.downloadPhase !== 'component' && m.downloadPhase !== 'convert'
  useEffect(() => {
    if (m.status !== 'downloading' || m.downloadProgress === undefined || !files) {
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
  }, [m.status, m.downloadProgress, m.sizeMB, files])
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

/** 翻译模型分组：推理程序卡片、导入 GGUF、精选与导入的模型。 */
function TranslationModels(props: { models: ModelInfo[]; onManual: (m: ModelInfo) => void }): React.JSX.Element {
  const { t } = useTranslation()
  const vram = useGpuVram()
  const recommended = recommendedTranslationModelId(vram)

  const importGguf = async (): Promise<void> => {
    const path = await window.audioer?.openGgufFile(t('models.importGgufTitle'))
    if (!path) return
    await run(async () => {
      const model = await api.importGguf(path)
      useModels.getState().upsert(model)
      toast.success(t('models.importedToast', { name: model.name }))
    })
  }

  return (
    <>
      <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
        <p className="text-muted-foreground max-w-2xl text-xs">{t('models.llmHint')}</p>
        <Button
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 text-xs"
          disabled={!isElectron}
          title={isElectron ? undefined : t('models.importDesktopOnly')}
          onClick={() => void importGguf()}
        >
          <FileInput className="size-3.5" />
          {t('models.importGguf')}
        </Button>
      </div>
      <div className="mt-4 grid gap-3 md:grid-cols-2">
        <div className="md:col-span-2">
          <RuntimeCard />
        </div>
        {props.models.map((m) => (
          <ModelCard key={m.id} model={m} onManual={() => props.onManual(m)} recommended={m.id === recommended} />
        ))}
      </div>
    </>
  )
}

function ModelCard({
  model: m,
  onManual,
  onEdit,
  recommended = false
}: {
  model: ModelInfo
  onManual: () => void
  /** 外部服务：修改名称、API Key 等 */
  onEdit?: () => void
  /** 翻译模型：按显存推荐 */
  recommended?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const converting = m.downloadPhase === 'convert'
  const percent = converting ? 100 : Math.round((m.downloadProgress ?? 0) * 100)
  // 引用本地文件的模型与外部服务只是取消登记，称“移除”；会删掉已下载文件的（含自己从仓库添加的）称“删除”
  const removeLabel = m.imported && (m.remote || m.filePath) ? 'models.remove' : 'models.delete'
  const removeHint = m.remote
    ? t('remoteAsr.removeHint')
    : m.imported
      ? t(m.filePath ? 'models.removeHint' : 'models.removeDownloadedHint')
      : undefined
  const remove = (): Promise<void> =>
    run(async () => {
      await api.deleteModel(m.id)
      if (m.remote) await saveRemoteKey(m.id, null)
    })
  const speed = useDownloadSpeed(m)
  // 依赖的运行组件未安装（可在应用内安装）：下载时先装组件；已下载的模型只需装组件
  const component = m.needsComponent
  const componentArgs = component ? { name: component.name, size: formatSize(component.sizeMB) } : undefined
  const llm = isLlm(m)
  const translation = useSettings((s) => s.translation)
  const models = useModels((s) => s.models)
  const isCurrent = llm && translation.engine === 'builtin' && resolveBuiltinModel(models, translation.builtin.modelId)?.id === m.id
  const useForTranslation = (): void => {
    const s = useSettings.getState()
    s.setTranslation({ engine: 'builtin', builtin: { modelId: m.id } })
  }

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
            {m.quant && <span className="text-muted-foreground font-mono text-[11px]">{m.quant}</span>}
            {m.recommendedFor.map((l) => (
              <Badge key={l} className="bg-primary/10 text-primary h-5 border-0 px-1.5 text-[11px]">
                {t('models.recommended', { lang: t(`lang.${l}`) })}
              </Badge>
            ))}
            {recommended && (
              <Badge className="bg-primary/10 text-primary h-5 border-0 px-1.5 text-[11px]">{t('models.recommendedVram')}</Badge>
            )}
            {m.profile === 'index-translate' && (
              <Badge
                className="h-5 gap-0.5 border-0 bg-amber-500/10 px-1.5 text-[11px] text-amber-600 dark:text-amber-400"
                title={t('models.profileBadgeHint')}
              >
                <Sparkles className="size-3" />
                {t('models.profileBadge')}
              </Badge>
            )}
            {m.imported && (
              <Badge variant="outline" className="h-5 px-1.5 text-[11px]">
                {t(m.remote ? 'remoteAsr.badge' : m.filePath ? 'models.importedBadge' : 'models.addedBadge')}
              </Badge>
            )}
          </div>
          {/* 外部服务显示接口地址，导入的模型显示文件路径，其余显示仓库 */}
          <div className="text-muted-foreground mt-0.5 truncate font-mono text-[11px]" title={m.remote?.baseUrl ?? m.filePath ?? m.repo}>
            {m.remote?.baseUrl ?? m.filePath ?? m.repo}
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
        {m.remote ? (
          <div className="col-span-3 min-w-0">
            <Stat label={t('remoteAsr.model')} value={m.remote.model} />
          </div>
        ) : (
          <>
            <Stat label={t('models.size')} value={formatSize(m.sizeMB)} icon={<HardDrive className="size-3" />} />
            <Stat label={t('models.vram')} value={`~${formatSize(m.vramMB)}`} icon={<MemoryStick className="size-3" />} />
          </>
        )}
        {/* 自己添加的模型没有评分 */}
        {m.speed > 0 && (
          <div className="grid gap-1">
            <dt className="text-muted-foreground flex items-center justify-between">
              {t('models.speed')} <Dots value={m.speed} />
            </dt>
            <dt className="text-muted-foreground flex items-center justify-between">
              {t('models.accuracy')} <Dots value={m.accuracy} />
            </dt>
          </div>
        )}
      </dl>

      <div className="mt-auto flex items-center gap-2 pt-1">
        {m.status === 'installed' && (
          <>
            <span className="text-success flex items-center gap-1 text-xs font-medium">
              <Check className="size-3.5" />
              {t(isCurrent ? 'models.currentTranslation' : m.remote ? 'remoteAsr.added' : 'models.installed')}
            </span>
            {component && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 text-xs"
                data-testid="install-component"
                onClick={() => void run(() => api.downloadModel(m.id))}
              >
                <Package className="size-3.5" />
                {t('models.installComponent')}
              </Button>
            )}
            {llm && !isCurrent && !m.unavailableReason && (
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={useForTranslation}>
                {t('models.useForTranslation')}
              </Button>
            )}
            <div className="flex-1" />
            {m.remote && (
              <Button variant="ghost" size="sm" className="text-muted-foreground h-7 gap-1 text-xs" onClick={onEdit}>
                <Pencil className="size-3.5" />
                {t('remoteAsr.edit')}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-destructive h-7 gap-1 text-xs"
              title={removeHint}
              onClick={() => void remove()}
            >
              <Trash2 className="size-3.5" />
              {t(removeLabel)}
            </Button>
          </>
        )}
        {m.status === 'downloading' && (
          <>
            <div className="flex-1">
              <div className="text-muted-foreground mb-1 flex justify-between text-xs">
                {/* 先安装运行组件；列文件、解析 CDN 地址期间还没有字节到达，显示“正在连接” */}
                <span>
                  {converting
                    ? t('models.converting')
                    : m.downloadPhase === 'component'
                      ? t('models.installingComponent', { name: component?.name ?? '', percent })
                      : (m.downloadProgress ?? 0) > 0
                        ? t('models.downloading', { percent })
                        : t('models.connecting')}
                </span>
                {speed !== null && speed > 0.05 && <span className="font-mono tabular-nums">{speed.toFixed(1)} MB/s</span>}
              </div>
              <Progress value={percent} className={cn('h-1.5', converting && 'animate-pulse')} />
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
            {t(m.needsConversion && m.filePath ? 'models.convert' : 'models.download')}
          </Button>
        )}
        {m.status === 'available' && m.imported && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-destructive ml-auto h-7 gap-1 text-xs"
            title={removeHint}
            onClick={() => void run(() => api.deleteModel(m.id))}
          >
            <Trash2 className="size-3.5" />
            {t(removeLabel)}
          </Button>
        )}
        {m.status === 'available' && !m.unavailableReason && !m.imported && (
          <Button variant="ghost" size="sm" className="text-muted-foreground h-7 gap-1.5 text-xs" onClick={onManual}>
            <FolderInput className="size-3.5" />
            {t('manual.button')}
          </Button>
        )}
      </div>

      {/* 运行组件：未下载的模型说明下载时会一并安装；已下载的模型说明需先安装才能使用 */}
      {component && componentArgs && m.status !== 'downloading' && !m.unavailableReason && (
        <p className="text-muted-foreground flex items-start gap-1.5 text-xs" data-testid="component-hint">
          <Info className="mt-px size-3.5 shrink-0" />
          <span>
            {t(
              m.needsConversion ? 'models.componentConvert' : m.status === 'installed' ? 'models.componentMissing' : 'models.componentHint',
              componentArgs
            )}
          </span>
        </p>
      )}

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
