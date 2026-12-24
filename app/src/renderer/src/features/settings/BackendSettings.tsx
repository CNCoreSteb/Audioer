import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FolderOpen, RotateCcw, ScrollText } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'
import { api, currentApi, HttpApi } from '@/lib/api'
import { saveEdits } from '@/lib/leave'
import { cn } from '@/lib/utils'
import { backendStatusText, useBackend } from '@/store/backend'
import { useSettings } from '@/store/settings'
import { Field, Section } from './parts'

const STATUS_DOT: Record<string, string> = {
  running: 'bg-success',
  external: 'bg-success',
  starting: 'bg-warning animate-pulse',
  stopped: 'bg-muted-foreground',
  error: 'bg-destructive'
}

/** 后端：托管状态、数据目录、下载线程数、日志。浏览器调试模式下只显示地址与重新连接。 */
export function BackendSettingsSection(): React.JSX.Element {
  const { t } = useTranslation()
  const bridge = window.audioer
  const state = useBackend((s) => s.state)
  useBackend((s) => s.apiVersion) // 切换实现后刷新 GPU 信息
  const threads = useSettings((s) => s.downloadThreads)
  const setSettings = useSettings((s) => s.set)
  const impl = currentApi()
  const health = impl instanceof HttpApi ? impl.health : null

  return (
    <Section title={t('settings.backend')}>
      {bridge && state ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">{t('settings.backendStatus')}</span>
            <span className={cn('size-2 rounded-full', STATUS_DOT[state.status])} />
            <span>{backendStatusText(state)}</span>
            {health && (
              <span className="text-muted-foreground font-mono text-xs">
                {health.device.toUpperCase()}
                {health.gpu && ` · ${health.gpu.name} · ${Math.round(health.gpu.vramTotalMB / 1024)} GB`}
              </span>
            )}
            <Button
              variant="outline"
              size="sm"
              className="ml-auto h-7 gap-1.5 text-xs"
              disabled={!state.managed || state.status === 'starting'}
              onClick={() => void bridge.backend.restart()}
            >
              <RotateCcw className="size-3" />
              {t('backend.restart')}
            </Button>
          </div>
          {state.error && <p className="text-destructive text-xs break-all">{state.error}</p>}
          {state.status === 'external' && <p className="text-muted-foreground text-xs">{t('backend.externalHint')}</p>}
          <DataDirField managed={state.managed} actual={state.dataDir} />
          <LogsPanel />
        </>
      ) : (
        <BrowserBackendFields mode={api.mode} />
      )}

      <Field label={t('backend.threads')} hint={t('backend.threadsHint')}>
        <div className="flex items-center gap-4">
          <Slider
            className="flex-1"
            min={1}
            max={32}
            step={1}
            value={[threads]}
            onValueChange={([v]) => setSettings({ downloadThreads: v })}
          />
          <span className="w-10 text-right font-mono text-sm tabular-nums">{threads}</span>
        </div>
      </Field>
    </Section>
  )
}

function DataDirField({ managed, actual }: { managed: boolean; actual: string }): React.JSX.Element {
  const { t } = useTranslation()
  const bridge = window.audioer!
  const [info, setInfo] = useState<{ current: string; default: string; custom: boolean } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void bridge.backend.getDataDir().then(setInfo)
  }, [bridge, actual])

  const change = async (dir: string | null): Promise<void> => {
    setBusy(true)
    try {
      if (!(await saveEdits('dataDir'))) return // 换目录后任务列表不同，未保存的修改无法再补上
      const result = await bridge.backend.setDataDir(dir)
      if (!result.ok) {
        toast.error(t('backend.dataDirInsideApp'))
        return
      }
      setInfo(await bridge.backend.getDataDir())
      toast.success(t('backend.dataDirChanged'))
    } catch (err) {
      toast.error(String(err))
    } finally {
      setBusy(false)
    }
  }

  const shown = managed ? (info?.current ?? actual) : actual
  return (
    <Field label={t('backend.dataDir')} hint={managed ? t('backend.dataDirHint') : t('backend.dataDirExternal')}>
      <div className="flex gap-2">
        <Input value={shown} readOnly className="flex-1 font-mono text-xs" title={shown} />
        <Button variant="outline" size="icon" title={t('backend.openFolder')} onClick={() => void bridge.openDir(shown)}>
          <FolderOpen className="size-4" />
        </Button>
      </div>
      {managed && (
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            disabled={busy}
            onClick={async () => {
              const dir = await bridge.openDirectory(t('backend.chooseDataDir'))
              if (dir && dir !== info?.current) await change(dir)
            }}
          >
            {t('backend.changeDataDir')}
          </Button>
          {info?.custom && (
            <Button variant="ghost" size="sm" className="h-7 text-xs" disabled={busy} onClick={() => void change(null)}>
              {t('backend.resetDataDir')}
            </Button>
          )}
        </div>
      )}
    </Field>
  )
}

/** 后端日志（展开时每秒刷新），首次启动同步依赖时可在这里看进度。 */
function LogsPanel(): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [lines, setLines] = useState<string[]>([])
  const pre = useRef<HTMLPreElement>(null)

  useEffect(() => {
    if (!open) return
    const load = (): void => void window.audioer!.backend.getLogs().then(setLines)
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
        <pre
          ref={pre}
          className="bg-muted mt-2 max-h-64 overflow-auto rounded-md p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap"
        >
          {lines.join('\n') || '—'}
        </pre>
      )}
    </div>
  )
}

function BrowserBackendFields({ mode }: { mode: string }): React.JSX.Element {
  const { t } = useTranslation()
  const backendUrl = useSettings((s) => s.backendUrl)
  const setSettings = useSettings((s) => s.set)
  return (
    <>
      <Field label={t('settings.backendUrl')}>
        <Input
          value={backendUrl}
          onChange={(e) => setSettings({ backendUrl: e.target.value })}
          className="w-72 font-mono text-sm"
        />
      </Field>
      <div className="flex items-center gap-2 text-sm">
        <span className="text-muted-foreground">{t('settings.backendStatus')}</span>
        <span className={cn('size-2 rounded-full', mode === 'http' ? 'bg-success' : 'bg-warning')} />
        <span>{mode === 'http' ? t('settings.backendConnected') : t('settings.backendMock')}</span>
        <Button variant="outline" size="sm" className="ml-auto h-7 text-xs" onClick={() => window.location.reload()}>
          {t('settings.reconnect')}
        </Button>
      </div>
    </>
  )
}
