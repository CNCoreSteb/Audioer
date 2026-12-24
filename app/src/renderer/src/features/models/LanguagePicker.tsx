import { useTranslation } from 'react-i18next'
import type { TargetLanguage } from '@shared/realtime'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'

const LANGS = ['zh', 'en', 'ja'] as const

/** 选择自己添加的模型 / 服务支持哪些语言（可多选） */
export function LanguagePicker(props: { value: TargetLanguage[]; onChange: (value: TargetLanguage[]) => void }): React.JSX.Element {
  const { t } = useTranslation()
  const { value, onChange } = props
  return (
    <div className="grid gap-1.5">
      <Label>{t('addModel.languages')}</Label>
      <div className="flex gap-1.5">
        {LANGS.map((l) => (
          <Button
            key={l}
            type="button"
            size="sm"
            variant={value.includes(l) ? 'default' : 'outline'}
            aria-pressed={value.includes(l)}
            className="h-7 text-xs"
            onClick={() => onChange(LANGS.filter((x) => (x === l) !== value.includes(x)))}
          >
            {t(`lang.${l}`)}
          </Button>
        ))}
      </div>
      <p className="text-muted-foreground text-xs">{t('addModel.languagesHint')}</p>
    </div>
  )
}
