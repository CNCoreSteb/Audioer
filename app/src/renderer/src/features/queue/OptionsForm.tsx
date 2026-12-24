import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, Sparkles } from 'lucide-react'
import type { TargetLanguage } from '@shared/realtime'
import type { LanguageCode, TranscriptionOptions } from '@shared/types'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { formatSize } from '@/lib/format'
import { recommendedModel, supportsTranslate } from '@/lib/models'
import { cn } from '@/lib/utils'
import { useAsrModels } from '@/store/models'
import { useTranslationServiceLabel } from './use-translation-service'

const LANGS: LanguageCode[] = ['auto', 'zh', 'en', 'ja']
const TARGETS: TargetLanguage[] = ['zh', 'en', 'ja']
/** “转写后翻译”选择框中“不翻译”的取值（选项的值不能为空字符串） */
const NO_TRANSLATION = 'none'

interface Props {
  value: TranscriptionOptions
  onChange: (patch: Partial<TranscriptionOptions>) => void
  /** Show VAD / timestamps / prompt expanded */
  advancedOpen?: boolean
}

export function OptionsForm({ value, onChange, advancedOpen = false }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const models = useAsrModels()
  const [showAdvanced, setShowAdvanced] = useState(advancedOpen)

  const auto = recommendedModel(value.language, models)
  const effective = value.modelId === 'auto' ? auto : models.find((m) => m.id === value.modelId)
  const canTranslate = supportsTranslate(effective)
  // Whisper 直接输出英文：结果已是译文，不再用翻译服务翻译（后端同样跳过）
  const directEnglish = canTranslate && value.task === 'translate'
  const service = useTranslationServiceLabel()
  // Language-specific models (kotoba) only make sense for their language
  const usable = models.filter((m) => value.language === 'auto' || m.languages.includes(value.language))

  return (
    <div className="grid gap-4">
      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label>{t('newTask.language')}</Label>
          <Select
            value={value.language}
            onValueChange={(v) => {
              const language = v as LanguageCode
              const keepModel =
                value.modelId === 'auto' || models.find((m) => m.id === value.modelId)?.languages.includes(language as never)
              onChange({ language, ...(keepModel || language === 'auto' ? {} : { modelId: 'auto' }) })
            }}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LANGS.map((l) => (
                <SelectItem key={l} value={l}>
                  {t(`lang.${l}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="grid gap-1.5">
          <Label>{t('newTask.task')}</Label>
          <Select
            value={canTranslate ? value.task : 'transcribe'}
            onValueChange={(v) => onChange({ task: v as TranscriptionOptions['task'] })}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="transcribe">{t('newTask.taskTranscribe')}</SelectItem>
              <SelectItem value="translate" disabled={!canTranslate}>
                {t('newTask.taskTranslate')}
                {!canTranslate && <span className="text-muted-foreground ml-1 text-xs">· {t('newTask.translateUnsupported')}</span>}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="grid gap-1.5">
        <Label>{t('newTask.model')}</Label>
        <Select value={value.modelId} onValueChange={(v) => onChange({ modelId: v })}>
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">
              <Sparkles className="text-primary" />
              {t('newTask.autoModel')}
              {auto && <span className="text-muted-foreground text-xs">· {auto.name}</span>}
            </SelectItem>
            {usable.map((m) => (
              <SelectItem key={m.id} value={m.id}>
                <span>{m.name}</span>
                <span
                  className={cn('ml-auto text-xs', m.status === 'installed' ? 'text-success' : 'text-muted-foreground')}
                >
                  {m.remote ? t('remoteAsr.badge') : m.status === 'installed' ? t('newTask.installed') : t('newTask.needsDownload', { size: formatSize(m.sizeMB) })}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="grid gap-1.5">
        <Label>{t('newTask.translateTo')}</Label>
        <Select
          value={directEnglish ? NO_TRANSLATION : (value.translateTo ?? NO_TRANSLATION)}
          disabled={directEnglish}
          onValueChange={(v) => onChange({ translateTo: v === NO_TRANSLATION ? undefined : (v as TargetLanguage) })}
        >
          <SelectTrigger className="w-full" aria-label={t('newTask.translateTo')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_TRANSLATION}>{t('newTask.translateNone')}</SelectItem>
            {TARGETS.map((l) => (
              // 指定了原文语言时不能翻译成同一种语言（自动检测时由后端按识别结果跳过）
              <SelectItem key={l} value={l} disabled={l === value.language}>
                {t(`lang.${l}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {directEnglish ? (
          <p className="text-muted-foreground text-xs">{t('newTask.translateDirect')}</p>
        ) : (
          value.translateTo && <p className="text-muted-foreground text-xs">{t('newTask.translateVia', { service })}</p>
        )}
      </div>

      <div>
        <button
          type="button"
          onClick={() => setShowAdvanced((v) => !v)}
          className="text-muted-foreground hover:text-foreground flex items-center gap-1 text-xs font-medium transition-colors"
        >
          <ChevronRight className={cn('size-3.5 transition-transform', showAdvanced && 'rotate-90')} />
          {t('newTask.advanced')}
        </button>

        {showAdvanced && (
          <div className="animate-in fade-in slide-in-from-top-1 mt-3 grid gap-3 duration-150">
            <ToggleRow
              label={t('newTask.vad')}
              hint={t('newTask.vadHint')}
              checked={value.vad}
              onChange={(vad) => onChange({ vad })}
            />
            <ToggleRow
              label={t('newTask.wordTimestamps')}
              hint={t('newTask.wordTimestampsHint')}
              checked={value.wordTimestamps}
              onChange={(wordTimestamps) => onChange({ wordTimestamps })}
            />
            <div className="grid gap-1.5">
              <Label>{t('newTask.prompt')}</Label>
              <Textarea
                value={value.prompt}
                onChange={(e) => onChange({ prompt: e.target.value })}
                placeholder={t('newTask.promptPlaceholder')}
                className="min-h-16 resize-none text-sm"
              />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export function ToggleRow(props: {
  label: string
  hint?: string
  checked: boolean
  onChange: (v: boolean) => void
}): React.JSX.Element {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-4">
      <div className="grid gap-0.5">
        <span className="text-sm">{props.label}</span>
        {props.hint && <span className="text-muted-foreground text-xs">{props.hint}</span>}
      </div>
      <Switch checked={props.checked} onCheckedChange={props.onChange} className="mt-0.5" />
    </label>
  )
}
