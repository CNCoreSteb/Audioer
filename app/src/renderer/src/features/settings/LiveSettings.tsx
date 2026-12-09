import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Box, Captions, Check, Cloud, KeyRound, Server } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Textarea } from '@/components/ui/textarea'
import type { TranslationProfileSetting } from '@shared/realtime'
import { api } from '@/lib/api'
import { parseGlossary } from '@/lib/glossary'
import { isLlm, resolveBuiltinModel } from '@/lib/models'
import { isElectron } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useLive } from '@/store/live'
import { useModels } from '@/store/models'
import { useUi } from '@/store/ui'
import { useSettings, type CloudProvider } from '@/store/settings'
import { ToggleRow } from '@/features/queue/OptionsForm'
import { Field, Section } from './parts'

export function LiveSettingsSection(): React.JSX.Element {
  const { t } = useTranslation()
  const live = useSettings((s) => s.live)
  const setLive = useSettings((s) => s.setLive)

  return (
    <Section title={t('live.settingsTitle')}>
      <Field label={t('live.endpoint')} hint={t('live.endpointHint')}>
        <div className="flex items-center gap-4">
          <Slider
            className="flex-1"
            min={300}
            max={1500}
            step={50}
            value={[live.endpointMs]}
            onValueChange={([v]) => setLive({ endpointMs: v })}
          />
          <span className="w-16 text-right font-mono text-sm tabular-nums">{live.endpointMs} ms</span>
        </div>
      </Field>
      <Field label={t('live.prompt')}>
        <Textarea
          value={live.prompt}
          onChange={(e) => setLive({ prompt: e.target.value })}
          placeholder={t('newTask.promptPlaceholder')}
          className="min-h-16 resize-none text-sm"
        />
      </Field>
    </Section>
  )
}

const SECRET_KEY = (provider: CloudProvider): string => `translation.${provider}.apiKey`

function ApiKeyField({ provider }: { provider: CloudProvider }): React.JSX.Element {
  const { t } = useTranslation()
  const [hasKey, setHasKey] = useState(false)
  const [value, setValue] = useState('')

  useEffect(() => {
    void window.audioer?.secrets.has(SECRET_KEY(provider)).then(setHasKey)
  }, [provider])

  if (!isElectron) {
    return (
      <Field label={t('translation.apiKey')}>
        <p className="text-muted-foreground text-xs">{t('translation.desktopOnly')}</p>
      </Field>
    )
  }

  const save = async (next: string | null): Promise<void> => {
    try {
      await window.audioer!.secrets.set(SECRET_KEY(provider), next)
      // 已连接后端时立即同步，无需重启
      await api.syncSecrets().catch(() => {})
      setHasKey(!!next)
      setValue('')
      toast.success(t(next ? 'translation.apiKeySaved' : 'translation.apiKeyCleared'))
    } catch (err) {
      toast.error(String(err))
    }
  }

  return (
    <Field label={t('translation.apiKey')}>
      <div className="flex gap-2">
        <div className="relative flex-1">
          <KeyRound className="text-muted-foreground absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
          <Input
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={hasKey ? t('translation.apiKeySet') : t('translation.apiKeyPlaceholder')}
            className="pl-8 font-mono text-sm"
            autoComplete="off"
          />
        </div>
        <Button variant="outline" disabled={!value.trim()} onClick={() => void save(value.trim())}>
          {t('translation.save')}
        </Button>
        {hasKey && (
          <Button variant="ghost" className="text-muted-foreground" onClick={() => void save(null)}>
            {t('translation.clear')}
          </Button>
        )}
      </div>
      {hasKey && (
        <p className="text-success flex items-center gap-1 text-xs">
          <Check className="size-3" />
          {t('translation.apiKeySet')}
        </p>
      )}
    </Field>
  )
}

export function TranslationSettingsSection(): React.JSX.Element {
  const { t } = useTranslation()
  const tr = useSettings((s) => s.translation)
  const setTranslation = useSettings((s) => s.setTranslation)

  const engines = [
    { value: 'builtin' as const, icon: Box, label: t('translation.builtin') },
    { value: 'local' as const, icon: Server, label: t('translation.local') },
    { value: 'cloud' as const, icon: Cloud, label: t('translation.cloud') }
  ]
  const deepl = tr.engine === 'cloud' && tr.cloud.provider === 'deepl'

  return (
    <Section title={t('translation.title')} hint={t('translation.hint')}>
      <Field label={t('translation.engine')}>
        <div className="grid grid-cols-3 gap-2">
          {engines.map(({ value, icon: Icon, label }) => (
            <button
              key={value}
              onClick={() => setTranslation({ engine: value })}
              className={cn(
                'flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-sm transition-colors',
                tr.engine === value ? 'border-primary bg-primary/5 text-primary' : 'hover:bg-accent'
              )}
            >
              <Icon className="size-4" />
              {label}
            </button>
          ))}
        </div>
      </Field>

      {tr.engine === 'builtin' ? (
        <BuiltinModelField />
      ) : tr.engine === 'local' ? (
        <>
          <Field label={t('translation.localUrl')} hint={t('translation.localHint')}>
            <Input
              value={tr.local.baseUrl}
              onChange={(e) => setTranslation({ local: { ...tr.local, baseUrl: e.target.value } })}
              className="font-mono text-sm"
            />
          </Field>
          <Field label={t('translation.localModel')}>
            <Input
              value={tr.local.model}
              onChange={(e) => setTranslation({ local: { ...tr.local, model: e.target.value } })}
              placeholder="qwen3:8b"
              className="w-64 font-mono text-sm"
            />
          </Field>
        </>
      ) : (
        <>
          <Field label={t('translation.provider')}>
            <Select
              value={tr.cloud.provider}
              onValueChange={(v) => setTranslation({ cloud: { ...tr.cloud, provider: v as CloudProvider } })}
            >
              <SelectTrigger className="w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="openai-compatible">{t('translation.providerOpenAI')}</SelectItem>
                <SelectItem value="deepl">{t('translation.providerDeepL')}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {tr.cloud.provider === 'openai-compatible' && (
            <>
              <Field label={t('translation.cloudUrl')}>
                <Input
                  value={tr.cloud.baseUrl}
                  onChange={(e) => setTranslation({ cloud: { ...tr.cloud, baseUrl: e.target.value } })}
                  className="font-mono text-sm"
                />
              </Field>
              <Field label={t('translation.cloudModel')}>
                <Input
                  value={tr.cloud.model}
                  onChange={(e) => setTranslation({ cloud: { ...tr.cloud, model: e.target.value } })}
                  className="w-64 font-mono text-sm"
                />
              </Field>
            </>
          )}
          <ApiKeyField provider={tr.cloud.provider} />
        </>
      )}

      {/* DeepL 是专用翻译接口，没有提示词，档案与术语表都不适用 */}
      {!deepl && (
        <Field label={t('translation.profile')} hint={t('translation.profileHint')}>
          <Select value={tr.profile} onValueChange={(v) => setTranslation({ profile: v as TranslationProfileSetting })}>
            <SelectTrigger className="w-64">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t('translation.profileAuto')}</SelectItem>
              <SelectItem value="generic">{t('translation.profileGeneric')}</SelectItem>
              <SelectItem value="index-translate">{t('translation.profileIndex')}</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      )}
      <GlossaryField disabled={deepl} />
    </Section>
  )
}

/** 内置引擎：选择已安装的翻译模型；还没有时引导去模型页下载。 */
function BuiltinModelField(): React.JSX.Element {
  const { t } = useTranslation()
  const models = useModels((s) => s.models)
  const tr = useSettings((s) => s.translation)
  const setTranslation = useSettings((s) => s.setTranslation)
  const installed = models.filter((m) => isLlm(m) && m.status === 'installed' && !m.unavailableReason)
  const current = resolveBuiltinModel(models, tr.builtin.modelId)

  if (!current) {
    return (
      <Field label={t('translation.builtinModel')}>
        <div className="bg-muted/50 flex items-center gap-3 rounded-lg border border-dashed px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <p className="text-sm">{t('translation.noModel')}</p>
            <p className="text-muted-foreground text-xs">{t('translation.noModelHint')}</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => useUi.getState().openModels('llm')}>
            {t('translation.goDownload')}
          </Button>
        </div>
      </Field>
    )
  }
  return (
    <Field label={t('translation.builtinModel')}>
      <Select value={current.id} onValueChange={(v) => setTranslation({ builtin: { modelId: v } })}>
        <SelectTrigger className="w-64">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {installed.map((m) => (
            <SelectItem key={m.id} value={m.id}>
              {m.name}
              {m.quant && <span className="text-muted-foreground ml-1.5 font-mono text-[11px]">{m.quant}</span>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  )
}

/** 术语表：每行“原文 = 译文”，格式不对的行给出提示。 */
function GlossaryField({ disabled }: { disabled: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const glossary = useSettings((s) => s.translation.glossary)
  const setTranslation = useSettings((s) => s.setTranslation)
  const { invalid } = parseGlossary(glossary)
  return (
    <Field label={t('translation.glossary')} hint={disabled ? t('translation.glossaryDeepl') : t('translation.glossaryHint')}>
      <Textarea
        value={glossary}
        disabled={disabled}
        onChange={(e) => setTranslation({ glossary: e.target.value })}
        placeholder={t('translation.glossaryPlaceholder')}
        className="min-h-20 resize-y font-mono text-sm"
        spellCheck={false}
      />
      {!disabled && invalid.length > 0 && (
        <p className="text-destructive text-xs">{t('translation.glossaryInvalid', { lines: invalid.join(', ') })}</p>
      )}
    </Field>
  )
}

export function OverlaySettingsSection(): React.JSX.Element {
  const { t } = useTranslation()
  const o = useSettings((s) => s.overlay)
  const setOverlay = useSettings((s) => s.setOverlay)
  const overlayOpen = useLive((s) => s.overlayOpen)
  const setOverlayOpen = useLive((s) => s.setOverlayOpen)

  return (
    <Section title={t('overlay.settingsTitle')} hint={t('live.overlayHint')}>
      <div>
        <Button
          variant={overlayOpen ? 'default' : 'outline'}
          size="sm"
          className="gap-1.5"
          disabled={!isElectron}
          onClick={() => setOverlayOpen(!overlayOpen)}
        >
          <Captions className="size-3.5" />
          {t('live.overlay')}
        </Button>
      </div>
      <Field label={t('overlay.fontSize')}>
        <div className="flex items-center gap-4">
          <Slider className="flex-1" min={14} max={64} step={1} value={[o.fontSize]} onValueChange={([v]) => setOverlay({ fontSize: v })} />
          <span className="w-12 text-right font-mono text-sm tabular-nums">{o.fontSize}px</span>
        </div>
      </Field>
      <Field label={t('overlay.opacity')}>
        <div className="flex items-center gap-4">
          <Slider className="flex-1" min={0} max={1} step={0.05} value={[o.opacity]} onValueChange={([v]) => setOverlay({ opacity: v })} />
          <span className="w-12 text-right font-mono text-sm tabular-nums">{Math.round(o.opacity * 100)}%</span>
        </div>
      </Field>
      <Field label={t('overlay.maxLines')}>
        <div className="flex items-center gap-4">
          <Slider className="flex-1" min={1} max={5} step={1} value={[o.maxLines]} onValueChange={([v]) => setOverlay({ maxLines: v })} />
          <span className="w-12 text-right font-mono text-sm tabular-nums">{o.maxLines}</span>
        </div>
      </Field>
      <ToggleRow label={t('overlay.showOriginal')} checked={o.showOriginal} onChange={(v) => setOverlay({ showOriginal: v })} />
      <ToggleRow label={t('overlay.showTranslation')} checked={o.showTranslation} onChange={(v) => setOverlay({ showTranslation: v })} />
    </Section>
  )
}
