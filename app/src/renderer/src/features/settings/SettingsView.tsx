import { useTranslation } from 'react-i18next'
import { Monitor, Moon, Sun } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { HttpApi } from '@/lib/api/http'
import { cn } from '@/lib/utils'
import { useSettings, type ModelSource, type ThemePref, type UiLanguage } from '@/store/settings'
import { OptionsForm, ToggleRow } from '@/features/queue/OptionsForm'
import { LiveSettingsSection, OverlaySettingsSection, TranslationSettingsSection } from './LiveSettings'
import { Field, Section } from './parts'

const SHORTCUTS: [string, string][] = [
  ['Space', 'shortcuts.playPause'],
  ['← / →', 'shortcuts.seek'],
  ['↑ / ↓', 'shortcuts.nextPrev'],
  ['Ctrl+Z / Ctrl+Y', 'shortcuts.undoRedo'],
  ['Ctrl+F', 'shortcuts.find'],
  ['Ctrl+O', 'shortcuts.add'],
  ['Ctrl+Shift+R', 'shortcuts.live']
]

export function SettingsView(): React.JSX.Element {
  const { t } = useTranslation()
  const s = useSettings()

  const themes: { value: ThemePref; icon: typeof Sun; label: string }[] = [
    { value: 'system', icon: Monitor, label: t('settings.themeSystem') },
    { value: 'light', icon: Sun, label: t('settings.themeLight') },
    { value: 'dark', icon: Moon, label: t('settings.themeDark') }
  ]

  return (
    <div className="min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl px-8 py-8">
        <h1 className="text-2xl font-semibold tracking-tight">{t('settings.title')}</h1>

        <Section title={t('settings.appearance')}>
          <Field label={t('settings.theme')}>
            <div className="grid grid-cols-3 gap-2">
              {themes.map(({ value, icon: Icon, label }) => (
                <button
                  key={value}
                  onClick={() => s.set({ theme: value })}
                  className={cn(
                    'flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-sm transition-colors',
                    s.theme === value ? 'border-primary bg-primary/5 text-primary' : 'hover:bg-accent'
                  )}
                >
                  <Icon className="size-4" />
                  {label}
                </button>
              ))}
            </div>
          </Field>
          <Field label={t('settings.uiLanguage')}>
            <Select value={s.uiLanguage} onValueChange={(v) => s.set({ uiLanguage: v as UiLanguage })}>
              <SelectTrigger className="w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="zh-CN">简体中文</SelectItem>
                <SelectItem value="en">English</SelectItem>
                <SelectItem value="ja">日本語</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        </Section>

        <LiveSettingsSection />
        <TranslationSettingsSection />
        <OverlaySettingsSection />

        <Section title={t('settings.defaults')} hint={t('settings.defaultsHint')}>
          <OptionsForm value={s.defaults} onChange={s.setDefaults} advancedOpen />
          <ToggleRow
            label={t('settings.skipDialog')}
            hint={t('settings.skipDialogHint')}
            checked={s.skipNewTaskDialog}
            onChange={(v) => s.set({ skipNewTaskDialog: v })}
          />
        </Section>

        <Section title={t('settings.subtitles')}>
          <Field label={t('settings.maxLineWidth')} hint={t('settings.maxLineWidthHint')}>
            <div className="flex items-center gap-4">
              <Slider
                className="flex-1"
                min={0}
                max={42}
                step={1}
                value={[s.maxLineWidth]}
                onValueChange={([v]) => s.set({ maxLineWidth: v })}
              />
              <span className="w-14 text-right font-mono text-sm tabular-nums">
                {s.maxLineWidth === 0 ? '∞' : t('settings.chars', { count: s.maxLineWidth })}
              </span>
            </div>
          </Field>
        </Section>

        <Section title={t('settings.download')}>
          <Field label={t('settings.modelSource')}>
            <Select value={s.modelSource} onValueChange={(v) => s.set({ modelSource: v as ModelSource })}>
              <SelectTrigger className="w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="huggingface">{t('settings.sourceHf')}</SelectItem>
                <SelectItem value="hf-mirror">{t('settings.sourceMirror')}</SelectItem>
                <SelectItem value="modelscope">{t('settings.sourceModelscope')}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        </Section>

        <Section title={t('settings.backend')}>
          <Field label={t('settings.backendUrl')}>
            <Input
              value={s.backendUrl}
              onChange={(e) => s.set({ backendUrl: e.target.value })}
              className="w-72 font-mono text-sm"
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">{t('settings.backendStatus')}</span>
            <span className={cn('size-2 rounded-full', api.mode === 'mock' ? 'bg-warning' : 'bg-success')} />
            <span>{api.mode === 'mock' ? t('settings.backendMock') : t('settings.backendConnected')}</span>
            {api instanceof HttpApi && (
              <span className="text-muted-foreground font-mono text-xs">
                {api.health.device.toUpperCase()}
                {api.health.gpu && ` · ${api.health.gpu.name} · ${Math.round(api.health.gpu.vramTotalMB / 1024)} GB`}
              </span>
            )}
            {/* 地址变更或后端刚启动时，重新加载窗口以重新探测 */}
            <Button variant="outline" size="sm" className="ml-auto h-7 text-xs" onClick={() => window.location.reload()}>
              {t('settings.reconnect')}
            </Button>
          </div>
          {api.mode === 'mock' && <p className="text-muted-foreground text-xs">{t('settings.backendHint')}</p>}
        </Section>

        <Section title={t('settings.shortcuts')}>
          <dl className="grid gap-2 text-sm">
            {SHORTCUTS.map(([keys, label]) => (
              <div key={label} className="flex items-center justify-between">
                <dt className="text-muted-foreground">{t(label)}</dt>
                <dd>
                  <kbd className="bg-muted rounded border px-1.5 py-0.5 font-mono text-xs">{keys}</kbd>
                </dd>
              </div>
            ))}
          </dl>
        </Section>
      </div>
    </div>
  )
}
