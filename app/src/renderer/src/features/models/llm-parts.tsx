import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, Cpu, Download, Loader2, Play, Square, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import type { LlmState } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { api } from '@/lib/api'
import { formatSize } from '@/lib/format'
import { resolveBuiltinModel } from '@/lib/models'
import { cn } from '@/lib/utils'
import { lowVramText, useLlm } from '@/store/llm'
import { useModels } from '@/store/models'
import { useSettings } from '@/store/settings'

/** 执行接口调用，失败时弹出错误提示（例如推理程序未安装、后端未连接）。 */
export async function runAction(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err))
  }
}

/** 模型 id 对应的显示名（导入的模型被移除后退回 id） */
export function useModelName(id: string | undefined): string {
  const models = useModels((s) => s.models)
  return models.find((m) => m.id === id)?.name ?? id ?? ''
}

/** llama.cpp 推理程序的安装状态与操作（安装 / 取消 / 卸载）。 */
export function RuntimeStatus({ state }: { state: LlmState | null }): React.JSX.Element {
  const { t } = useTranslation()
  if (!state) return <p className="text-muted-foreground text-xs">{t('llm.notConnected')}</p>
  const r = state.runtime
  const busy = state.server.status === 'running' || state.server.status === 'starting'
  const percent = Math.round((r.progress ?? 0) * 100)

  if (r.status === 'unsupported') {
    return (
      <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
        <AlertCircle className="mt-px size-3.5 shrink-0" />
        {t('llm.unsupported', { reason: r.unavailableReason ?? '' })}
      </p>
    )
  }
  if (r.status === 'installing') {
    return (
      <div className="flex items-center gap-2">
        <div className="flex-1">
          <div className="text-muted-foreground mb-1 text-xs">{t('llm.installing', { percent })}</div>
          <Progress value={percent} className="h-1.5" />
        </div>
        <Button variant="ghost" size="sm" className="h-7 gap-1 text-xs" onClick={() => void runAction(() => api.cancelLlmRuntime())}>
          <X className="size-3.5" />
          {t('llm.cancel')}
        </Button>
      </div>
    )
  }
  if (r.status === 'installed') {
    return (
      <div className="flex items-center gap-2 text-xs">
        <span className="text-success flex items-center gap-1 font-medium">
          <Check className="size-3.5" />
          {t(r.bundled ? 'llm.bundled' : 'llm.installed', { version: r.version })}
        </span>
        <div className="flex-1" />
        {!r.bundled && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-destructive h-7 gap-1 text-xs"
            disabled={busy}
            onClick={() => void runAction(() => api.removeLlmRuntime())}
          >
            <Trash2 className="size-3.5" />
            {t('llm.uninstall')}
          </Button>
        )}
      </div>
    )
  }
  // missing / error
  return (
    <div className="grid gap-1.5">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground text-xs">{t('llm.runtimeDesc', { size: formatSize(r.sizeMB) })}</span>
        <div className="flex-1" />
        <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" onClick={() => void runAction(() => api.installLlmRuntime())}>
          <Download className="size-3.5" />
          {t(r.status === 'error' ? 'llm.retry' : 'llm.install')}
        </Button>
      </div>
      {r.status === 'error' && r.error && (
        <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
          <AlertCircle className="text-destructive mt-px size-3.5 shrink-0" />
          <span className="break-all">{t('llm.installFailed', { error: r.error })}</span>
        </p>
      )}
    </div>
  )
}

/** 内置服务的运行状态，附加载（当前选用的翻译模型）/ 停止按钮。 */
export function ServerStatus({ state }: { state: LlmState | null }): React.JSX.Element | null {
  const { t } = useTranslation()
  const models = useModels((s) => s.models)
  const preferred = useSettings((s) => s.translation.builtin.modelId)
  const s = state?.server
  const name = useModelName(s?.modelId)
  if (!state || !s || state.runtime.status !== 'installed') return null

  const target = resolveBuiltinModel(models, preferred)
  const dot = {
    stopped: 'bg-muted-foreground/40',
    starting: 'bg-amber-500 animate-pulse',
    running: 'bg-success',
    error: 'bg-destructive'
  }[s.status]
  const label =
    s.status === 'running'
      ? t('llm.serverRunning', { model: name })
      : s.status === 'starting'
        ? t('llm.serverStarting', { model: name })
        : s.status === 'error'
          ? t('llm.serverError', { error: s.error ?? '' })
          : t('llm.serverStopped')

  return (
    <div className="flex items-start gap-2 text-xs" data-testid="llm-server-status">
      <span className={cn('mt-1 size-2 shrink-0 rounded-full', dot)} />
      <div className="min-w-0 flex-1">
        <span className="text-muted-foreground">{t('llm.server')} · </span>
        <span className={cn('break-all whitespace-pre-line', s.status === 'error' && 'text-destructive')}>{label}</span>
        {s.lowVram && (s.status === 'running' || s.status === 'starting') && (
          // 启动时空闲显存不足：部分层在 CPU 上运行
          <p className="mt-0.5 text-amber-600 dark:text-amber-500" data-testid="llm-low-vram">
            {lowVramText(s.lowVram)}
          </p>
        )}
      </div>
      {s.status === 'running' || s.status === 'starting' ? (
        <Button variant="ghost" size="sm" className="-my-1 h-6 gap-1 text-xs" onClick={() => void runAction(() => api.stopLlmServer())}>
          {s.status === 'starting' ? <Loader2 className="size-3 animate-spin" /> : <Square className="size-3" />}
          {t('llm.stop')}
        </Button>
      ) : (
        target && (
          <Button
            variant="ghost"
            size="sm"
            className="-my-1 h-6 gap-1 text-xs"
            title={target.name}
            onClick={() => void runAction(() => api.startLlmServer(target.id))}
          >
            <Play className="size-3" />
            {t('llm.start')}
          </Button>
        )
      )}
    </div>
  )
}

/** 模型页“翻译模型”分组顶部：推理程序 + 服务状态。 */
export function RuntimeCard(): React.JSX.Element {
  const { t } = useTranslation()
  const state = useLlm((s) => s.state)
  return (
    <div className="bg-card grid gap-3 rounded-xl border p-4" data-testid="llm-runtime-card">
      <div className="flex items-center gap-2">
        <Cpu className="text-muted-foreground size-4" />
        <h3 className="text-sm font-semibold">{t('llm.runtime')}</h3>
      </div>
      <RuntimeStatus state={state} />
      <ServerStatus state={state} />
    </div>
  )
}
