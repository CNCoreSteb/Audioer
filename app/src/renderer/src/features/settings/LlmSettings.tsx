import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import type { LlmServerConfig } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { api } from '@/lib/api'
import { useLlm } from '@/store/llm'
import { ToggleRow } from '@/features/queue/OptionsForm'
import { RuntimeStatus, ServerStatus, runAction } from '@/features/models/llm-parts'
import { Field, Section } from './parts'

/** 空闲释放显存的可选时长（秒）；0 表示不释放 */
const IDLE_OPTIONS = [300, 600, 1800, 3600, 0]

/** 设置页“内置推理服务”：推理程序、服务状态、空闲释放显存、开放给其他程序。 */
export function LlmSettingsSection(): React.JSX.Element {
  const { t } = useTranslation()
  const state = useLlm((s) => s.state)
  const config = state?.server.config
  const disabled = !state || state.runtime.status === 'unsupported'

  const update = (patch: Partial<LlmServerConfig>): void =>
    void runAction(async () => useLlm.getState().set(await api.updateLlmConfig(patch)))

  const idleLabel = (sec: number): string =>
    sec === 0
      ? t('llm.idleNever')
      : sec % 3600 === 0
        ? t('llm.idleHours', { count: sec / 3600 })
        : t('llm.idleMinutes', { count: Math.round(sec / 60) })
  // 配置文件里手动改过的时长也能显示
  const idleOptions = config && !IDLE_OPTIONS.includes(config.idleSeconds) ? [...IDLE_OPTIONS, config.idleSeconds] : IDLE_OPTIONS

  return (
    <Section title={t('llm.title')} hint={t('llm.hint')}>
      <Field label={t('llm.runtime')}>
        <RuntimeStatus state={state} />
        <ServerStatus state={state} />
      </Field>

      <Field label={t('llm.idle')} hint={t('llm.idleHint')}>
        <Select
          value={String(config?.idleSeconds ?? 600)}
          disabled={disabled}
          onValueChange={(v) => update({ idleSeconds: Number(v) })}
        >
          <SelectTrigger className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {idleOptions.map((sec) => (
              <SelectItem key={sec} value={String(sec)}>
                {idleLabel(sec)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>

      <ToggleRow
        label={t('llm.expose')}
        hint={t('llm.exposeHint')}
        checked={!!config?.expose}
        onChange={(v) => !disabled && update({ expose: v })}
      />
      {config?.expose && (
        <div className="grid gap-3 border-l-2 pl-4">
          <PortField port={config.port} onCommit={(port) => update({ port })} />
          {state?.server.status !== 'running' && <p className="text-muted-foreground text-xs">{t('llm.exposeNotRunning')}</p>}
          <CopyField label={t('llm.baseUrl')} value={state?.server.baseUrl ?? ''} />
          <CopyField label={t('llm.apiKey')} value={state?.server.apiKey ?? ''} secret />
          {state?.server.modelId && <CopyField label={t('llm.modelName')} value={state.server.modelId} />}
        </div>
      )}
    </Section>
  )
}

/** 端口：失焦或回车时提交（运行中会用新端口重启） */
function PortField({ port, onCommit }: { port: number; onCommit: (port: number) => void }): React.JSX.Element {
  const { t } = useTranslation()
  const [value, setValue] = useState(String(port))
  useEffect(() => setValue(String(port)), [port])
  const n = Number(value)
  const valid = Number.isInteger(n) && n >= 1024 && n <= 65535
  const commit = (): void => {
    if (valid && n !== port) onCommit(n)
  }
  return (
    <Field label={t('llm.port')}>
      <Input
        value={value}
        inputMode="numeric"
        onChange={(e) => setValue(e.target.value.replace(/\D/g, ''))}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
        className="w-28 font-mono text-sm"
      />
      {!valid && <p className="text-destructive text-xs">{t('llm.portInvalid')}</p>}
    </Field>
  )
}

/** 只读文本 + 复制按钮（地址、Key、模型名）；Key 默认遮住 */
function CopyField({ label, value, secret = false }: { label: string; value: string; secret?: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const [shown, setShown] = useState(!secret)
  return (
    <Field label={label}>
      <div className="flex gap-2">
        <Input
          readOnly
          value={value}
          type={shown ? 'text' : 'password'}
          onFocus={(e) => {
            if (secret) setShown(true)
            e.target.select()
          }}
          className="font-mono text-xs"
        />
        <Button
          variant="outline"
          size="icon"
          className="shrink-0"
          disabled={!value}
          title={t('llm.copy')}
          onClick={() => void navigator.clipboard.writeText(value).then(() => toast.success(t('llm.copied')))}
        >
          <Copy className="size-3.5" />
        </Button>
      </div>
    </Field>
  )
}
