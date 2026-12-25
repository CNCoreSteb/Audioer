import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { CaseSensitive, ChevronDown, ChevronUp, X } from 'lucide-react'
import { toast } from 'sonner'
import type { Task } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { findMatches, nextMatchAfterReplacement, replaceAll, replaceInSegment } from '@/lib/segments'
import { cn } from '@/lib/utils'
import { isEditable, useTasks } from '@/store/tasks'
import { useUi } from '@/store/ui'

export function FindBar({ task }: { task: Task }): React.JSX.Element | null {
  const { t } = useTranslation()
  const find = useUi((s) => s.find)
  const setFind = useUi((s) => s.setFind)
  const editSegments = useTasks((s) => s.editSegments)
  const inputRef = useRef<HTMLInputElement>(null)
  const editable = isEditable(task)

  const matches = useMemo(
    () => findMatches(task.segments, find.query, find.caseSensitive),
    [task.segments, find.query, find.caseSensitive]
  )
  const current = matches.length ? Math.min(find.current, matches.length - 1) : -1

  useEffect(() => {
    if (find.open) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [find.open])

  if (!find.open) return null

  const step = (dir: 1 | -1): void => {
    if (!matches.length) return
    if (current < 0) {
      setFind({ current: dir === 1 ? 0 : matches.length - 1 })
      return
    }
    setFind({ current: (current + dir + matches.length) % matches.length })
  }

  const replaceCurrent = (): void => {
    if (current < 0) return
    const replaced = matches[current]
    editSegments(task.id, (segs) => replaceInSegment(segs, replaced, find.replacement))
    const { segments } = useTasks.getState().tasks[task.id]
    const next = findMatches(segments, find.query, find.caseSensitive)
    setFind({ current: nextMatchAfterReplacement(segments, next, replaced, find.replacement) })
  }

  const replaceEverything = (): void => {
    let count = 0
    editSegments(task.id, (segs) => {
      const r = replaceAll(segs, find.query, find.replacement, find.caseSensitive)
      count = r.count
      return r.segments
    })
    if (count) toast.success(t('find.replaced', { count }))
  }

  const close = (): void => setFind({ open: false })

  return (
    <div
      className="bg-card animate-in fade-in slide-in-from-top-1 flex flex-wrap items-center gap-2 border-b px-4 py-2 duration-150"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
        }
      }}
    >
      <div className="relative">
        <Input
          ref={inputRef}
          value={find.query}
          onChange={(e) => setFind({ query: e.target.value, current: 0 })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              step(e.shiftKey ? -1 : 1)
            }
          }}
          placeholder={t('find.placeholder')}
          className="h-8 w-56 pr-20 text-sm"
        />
        <span className="text-muted-foreground absolute top-1/2 right-2 -translate-y-1/2 font-mono text-[11px]">
          {find.query
            ? matches.length
              ? current >= 0
                ? t('find.matches', { current: current + 1, total: matches.length })
                : t('find.noCurrent', { total: matches.length })
              : t('find.noMatches')
            : ''}
        </span>
      </div>
      <Button
        variant="ghost"
        size="icon"
        className={cn('size-8', find.caseSensitive && 'bg-primary/10 text-primary')}
        title={t('find.caseSensitive')}
        onClick={() => setFind({ caseSensitive: !find.caseSensitive, current: 0 })}
      >
        <CaseSensitive className="size-4" />
      </Button>
      <Button variant="ghost" size="icon" className="size-8" onClick={() => step(-1)} disabled={!matches.length}>
        <ChevronUp className="size-4" />
      </Button>
      <Button variant="ghost" size="icon" className="size-8" onClick={() => step(1)} disabled={!matches.length}>
        <ChevronDown className="size-4" />
      </Button>

      {editable && (
        <>
          <Input
            value={find.replacement}
            onChange={(e) => setFind({ replacement: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                if (e.ctrlKey || e.metaKey) replaceEverything()
                else replaceCurrent()
              }
            }}
            placeholder={t('find.replacePlaceholder')}
            className="h-8 w-48 text-sm"
          />
          <Button variant="outline" size="sm" className="h-8" onClick={replaceCurrent} disabled={current < 0}>
            {t('find.replace')}
          </Button>
          <Button variant="outline" size="sm" className="h-8" onClick={replaceEverything} disabled={!matches.length}>
            {t('find.replaceAll')}
          </Button>
        </>
      )}

      <div className="flex-1" />
      <Button variant="ghost" size="icon" className="size-8" onClick={close} title={t('common.close')}>
        <X className="size-4" />
      </Button>
    </div>
  )
}
