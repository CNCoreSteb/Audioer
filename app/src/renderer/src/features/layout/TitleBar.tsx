import { AudioLines, Boxes, FlaskConical, Mic, Radio, Settings } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api } from '@/lib/api'
import { isElectron, platform } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useLive } from '@/store/live'
import { useUi, type View } from '@/store/ui'

const NAV: { view: View; icon: typeof Mic; key: string }[] = [
  { view: 'live', icon: Radio, key: 'nav.live' },
  { view: 'transcribe', icon: AudioLines, key: 'nav.transcribe' },
  { view: 'models', icon: Boxes, key: 'nav.models' },
  { view: 'settings', icon: Settings, key: 'nav.settings' }
]

export function TitleBar(): React.JSX.Element {
  const { t } = useTranslation()
  const view = useUi((s) => s.view)
  const liveRunning = useLive((s) => s.status === 'running')
  const setView = useUi((s) => s.setView)
  // Windows/Linux draw native caption buttons on the right (titleBarOverlay); leave room for them.
  const overlayPadding = isElectron && platform !== 'darwin' ? 'pr-[140px]' : 'pr-3'

  return (
    <header
      className={cn(
        'drag-region bg-titlebar flex h-11 shrink-0 items-center gap-4 border-b pl-3',
        overlayPadding,
        platform === 'darwin' && 'pl-20'
      )}
    >
      <div className="flex items-center gap-2 font-semibold tracking-tight">
        <div className="bg-primary text-primary-foreground grid size-6 place-items-center rounded-md">
          <AudioLines className="size-3.5" strokeWidth={2.5} />
        </div>
        <span>Audioer</span>
      </div>

      <nav className="no-drag flex items-center gap-0.5">
        {NAV.map(({ view: v, icon: Icon, key }) => (
          <button
            key={v}
            onClick={() => setView(v)}
            className={cn(
              'flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[13px] transition-colors',
              view === v
                ? 'bg-accent text-foreground font-medium'
                : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
            )}
          >
            <Icon className="size-3.5" />
            {t(key)}
            {v === 'live' && liveRunning && <span className="size-1.5 animate-pulse rounded-full bg-red-500" />}
          </button>
        ))}
      </nav>

      <div className="flex-1" />

      {api.mode === 'mock' && (
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="no-drag text-warning border-warning/40 bg-warning/10 flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs">
              <FlaskConical className="size-3" />
              {t('app.demoMode')}
            </div>
          </TooltipTrigger>
          <TooltipContent className="max-w-72">{t('app.demoModeHint')}</TooltipContent>
        </Tooltip>
      )}
    </header>
  )
}
