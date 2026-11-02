import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Lock, Minus, Plus, Unlock, X } from 'lucide-react'
import type { OverlayState } from '@shared/realtime'
import { cn } from '@/lib/utils'
import { useSettings } from '@/store/settings'

const bridge = window.audioer

/**
 * Floating subtitle window (rendered at `#/overlay`). Transparent, always on top.
 * Locked = click-through: mouse goes to whatever is underneath, except over the control strip.
 */
export function OverlayApp(): React.JSX.Element {
  const { t } = useTranslation()
  const prefs = useSettings((s) => s.overlay)
  const setOverlay = useSettings((s) => s.setOverlay)
  const [state, setState] = useState<OverlayState | null>(null)
  const [locked, setLocked] = useState(false)
  const [hover, setHover] = useState(false)

  useEffect(() => {
    document.documentElement.classList.add('overlay')
    return bridge?.overlay.onState(setState)
  }, [])

  // Unlocking makes the window interactive right away. Locking takes effect when the pointer leaves the
  // control strip (see onMouseLeave below) so the unlock button stays clickable.
  useEffect(() => {
    if (!locked) bridge?.overlay.setIgnoreMouse(false)
  }, [locked])

  const lines = state?.lines.slice(-prefs.maxLines) ?? []
  const showOriginal = prefs.showOriginal
  const showTranslation = prefs.showTranslation && !!state?.showTranslation
  const idle = !state?.running && lines.length === 0

  return (
    <div
      className={cn('group relative flex h-screen w-screen flex-col justify-end overflow-hidden rounded-xl', !locked && 'drag-region')}
      style={{ backgroundColor: `rgba(12, 12, 16, ${prefs.opacity})` }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {/* Control strip: stays interactive even when the window is click-through */}
      <div
        className={cn(
          'no-drag absolute top-1.5 right-1.5 z-10 flex items-center gap-0.5 rounded-lg bg-black/60 p-0.5 text-white/80 transition-opacity',
          hover || !locked ? 'opacity-100' : 'opacity-0'
        )}
        onMouseEnter={() => locked && bridge?.overlay.setIgnoreMouse(false)}
        onMouseLeave={() => locked && bridge?.overlay.setIgnoreMouse(true)}
      >
        <OverlayButton title={t('overlay.smaller')} onClick={() => setOverlay({ fontSize: Math.max(14, prefs.fontSize - 2) })}>
          <Minus />
        </OverlayButton>
        <OverlayButton title={t('overlay.larger')} onClick={() => setOverlay({ fontSize: Math.min(64, prefs.fontSize + 2) })}>
          <Plus />
        </OverlayButton>
        <OverlayButton title={t(locked ? 'overlay.unlock' : 'overlay.lock')} onClick={() => setLocked((v) => !v)}>
          {locked ? <Lock /> : <Unlock />}
        </OverlayButton>
        <OverlayButton title={t('common.close')} onClick={() => void bridge?.overlay.setOpen(false)}>
          <X />
        </OverlayButton>
      </div>

      <div className="flex flex-col gap-1.5 px-5 pt-8 pb-3 text-center" style={{ fontSize: prefs.fontSize }}>
        {idle && <p className="text-[0.6em] text-white/50">{t('overlay.waiting')}</p>}
        {lines.map((l) => (
          <div key={l.id} className="leading-snug">
            {showOriginal && (
              <p
                className={cn('text-white [text-shadow:0_1px_3px_rgb(0_0_0/0.9)]', showTranslation && 'text-[0.72em] text-white/80')}
              >
                {l.text}
              </p>
            )}
            {showTranslation && l.translation && (
              <p className="font-medium text-amber-200 [text-shadow:0_1px_3px_rgb(0_0_0/0.9)]">{l.translation}</p>
            )}
          </div>
        ))}
        {state?.partial && showOriginal && (
          <p
            className={cn(
              'leading-snug text-white/65 [text-shadow:0_1px_3px_rgb(0_0_0/0.9)]',
              showTranslation && 'text-[0.72em]'
            )}
          >
            {state.partial}
          </p>
        )}
      </div>
    </div>
  )
}

function OverlayButton(props: { title: string; onClick: () => void; children: React.ReactNode }): React.JSX.Element {
  return (
    <button
      title={props.title}
      onClick={props.onClick}
      className="grid size-7 place-items-center rounded-md transition-colors hover:bg-white/15 hover:text-white [&_svg]:size-3.5"
    >
      {props.children}
    </button>
  )
}
