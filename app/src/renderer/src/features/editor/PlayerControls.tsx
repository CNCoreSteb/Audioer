import { useTranslation } from 'react-i18next'
import { LocateFixed, Pause, Play, RotateCcw, RotateCw, ZoomIn, ZoomOut } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { formatTime } from '@/lib/format'
import { cn } from '@/lib/utils'
import { usePlayer } from '@/store/player'
import { useSettings } from '@/store/settings'
import { useUi } from '@/store/ui'

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]

function IconButton(props: {
  label: string
  shortcut?: string
  onClick: () => void
  disabled?: boolean
  active?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={cn('size-8', props.active && 'text-primary bg-primary/10 hover:bg-primary/15')}
          onClick={props.onClick}
          disabled={props.disabled}
        >
          {props.children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {props.label}
        {props.shortcut && <kbd className="ml-2 font-mono opacity-70">{props.shortcut}</kbd>}
      </TooltipContent>
    </Tooltip>
  )
}

function Clock(): React.JSX.Element {
  const currentTime = usePlayer((s) => s.currentTime)
  const duration = usePlayer((s) => s.duration)
  return (
    <div className="font-mono text-xs tabular-nums">
      <span>{formatTime(currentTime)}</span>
      <span className="text-muted-foreground"> / {formatTime(duration, { fraction: false })}</span>
    </div>
  )
}

export function PlayerControls(props: { zoom: number; onZoom: (z: number) => void }): React.JSX.Element {
  const { t } = useTranslation()
  const playing = usePlayer((s) => s.playing)
  const rate = usePlayer((s) => s.rate)
  const ready = usePlayer((s) => !!s.media && !s.error)
  const { toggle, skip, setRate } = usePlayer.getState()
  const follow = useSettings((s) => s.followPlayback)
  const setSettings = useSettings((s) => s.set)

  return (
    <div className="flex h-12 items-center gap-1 border-t px-3">
      <IconButton label={t('editor.back5')} shortcut="←" onClick={() => skip(-5)} disabled={!ready}>
        <RotateCcw className="size-4" />
      </IconButton>
      <Button size="icon" className="size-9 rounded-full" onClick={toggle} disabled={!ready}>
        {playing ? <Pause className="size-4" fill="currentColor" /> : <Play className="ml-0.5 size-4" fill="currentColor" />}
      </Button>
      <IconButton label={t('editor.forward5')} shortcut="→" onClick={() => skip(5)} disabled={!ready}>
        <RotateCw className="size-4" />
      </IconButton>

      <div className="ml-2">
        <Clock />
      </div>

      <div className="flex-1" />

      <Select value={String(rate)} onValueChange={(v) => setRate(Number(v))}>
        <Tooltip>
          <TooltipTrigger asChild>
            <SelectTrigger size="sm" className="h-8 w-[72px] font-mono text-xs">
              {rate}×
            </SelectTrigger>
          </TooltipTrigger>
          <TooltipContent>{t('editor.rate')}</TooltipContent>
        </Tooltip>
        <SelectContent>
          {RATES.map((r) => (
            <SelectItem key={r} value={String(r)} className="font-mono text-xs">
              {r}×
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <div className="text-muted-foreground mx-2 flex items-center gap-2">
        <ZoomOut className="size-3.5" />
        <Slider
          className="w-24"
          min={0}
          max={300}
          step={10}
          value={[props.zoom]}
          onValueChange={([z]) => props.onZoom(z)}
          aria-label={t('editor.zoom')}
        />
        <ZoomIn className="size-3.5" />
      </div>

      <IconButton
        label={t('editor.follow')}
        active={follow}
        onClick={() => {
          setSettings({ followPlayback: !follow })
          useUi.getState().setFollowSuspended(false)
        }}
      >
        <LocateFixed className="size-4" />
      </IconButton>
    </div>
  )
}
