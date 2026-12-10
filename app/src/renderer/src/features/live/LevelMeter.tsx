import { cn } from '@/lib/utils'
import { useLive } from '@/store/live'

const BARS = 12

/** Horizontal segmented input level meter. */
export function LevelMeter(): React.JSX.Element {
  const level = useLive((s) => s.level)
  const lit = Math.round(level * BARS)
  return (
    <div className="flex h-6 items-end gap-[3px]" aria-hidden>
      {Array.from({ length: BARS }, (_, i) => (
        <span
          key={i}
          style={{ height: `${30 + (i / (BARS - 1)) * 70}%` }}
          className={cn(
            'w-[3px] rounded-full transition-colors duration-75',
            i >= lit ? 'bg-muted-foreground/20' : i >= BARS - 2 ? 'bg-red-500' : i >= BARS - 4 ? 'bg-warning' : 'bg-success'
          )}
        />
      ))}
    </div>
  )
}
