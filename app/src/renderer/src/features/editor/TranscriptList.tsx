import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual'
import { LocateFixed } from 'lucide-react'
import type { Segment, Task } from '@shared/types'
import { Button } from '@/components/ui/button'
import { isCjk } from '@/lib/subtitle'
import {
  deleteSegment,
  findActiveIndex,
  findMatches,
  mergeWithNext,
  splitSegment,
  updateText,
  updateTranslation,
  type Match
} from '@/lib/segments'
import { usePlayer } from '@/store/player'
import { useSettings } from '@/store/settings'
import { hasTranslations, isEditable, useTasks } from '@/store/tasks'
import { useUi } from '@/store/ui'
import { SegmentRow, type RowActions } from './SegmentRow'

const EMPTY: Match[] = []

/** 合并两段文字时的连接符：两侧都不是中日文时加空格 */
function joinerFor(a: string | undefined, b: string | undefined): string {
  return a && b && !isCjk(a.slice(-1)) && !isCjk(b.slice(0, 1)) ? ' ' : ''
}

export function TranscriptList({ task }: { task: Task }): React.JSX.Element {
  const { t } = useTranslation()
  const segments = task.segments
  // 翻译进行中只读（译文逐句写入）；转写进行中自动滚到最新一段
  const editable = isEditable(task)
  const running = task.status !== 'done'
  const showTranslationSlot = hasTranslations(task)
  const scrollRef = useRef<HTMLDivElement>(null)

  const editingId = useUi((s) => s.editingId)
  const editingField = useUi((s) => s.editingField)
  const setEditingId = useUi((s) => s.setEditingId)
  const find = useUi((s) => s.find)
  const followSuspended = useUi((s) => s.followSuspended)
  const setFollowSuspended = useUi((s) => s.setFollowSuspended)
  const followPlayback = useSettings((s) => s.followPlayback)
  const editSegments = useTasks((s) => s.editSegments)

  const activeIndex = usePlayer((s) => findActiveIndex(segments, s.currentTime))
  const playing = usePlayer((s) => s.playing)

  // Find & replace
  const matches = useMemo(
    () => (find.open ? findMatches(segments, find.query, find.caseSensitive) : EMPTY),
    [segments, find.open, find.query, find.caseSensitive]
  )
  const matchesBySegment = useMemo(() => {
    const map = new Map<string, Match[]>()
    for (const m of matches) {
      const list = map.get(m.segmentId)
      if (list) list.push(m)
      else map.set(m.segmentId, [m])
    }
    return map
  }, [matches])
  const currentMatch = matches.length ? matches[Math.min(find.current, matches.length - 1)] : null

  // 正在编辑的行滚出可见范围时仍保留在页面中：卸载会丢掉还没提交的输入
  const editingIndex = useMemo(() => (editingId ? segments.findIndex((s) => s.id === editingId) : -1), [segments, editingId])
  const rangeExtractor = useCallback(
    (range: Range) => {
      const rows = defaultRangeExtractor(range)
      if (editingIndex < 0 || editingIndex >= range.count || rows.includes(editingIndex)) return rows
      return [...rows, editingIndex].sort((a, b) => a - b)
    },
    [editingIndex]
  )
  const virtualizer = useVirtualizer({
    count: segments.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 52,
    overscan: 8,
    rangeExtractor,
    getItemKey: (i) => segments[i].id
  })

  // Follow playback
  useEffect(() => {
    if (!followPlayback || followSuspended || editingId || activeIndex < 0) return
    virtualizer.scrollToIndex(activeIndex, { align: 'auto' })
  }, [activeIndex, followPlayback, followSuspended, editingId, virtualizer])

  // While transcribing, stick to the newest segment
  useEffect(() => {
    if (running && segments.length) virtualizer.scrollToIndex(segments.length - 1, { align: 'end' })
  }, [running, segments.length, virtualizer])

  // Jump to the current search match
  useEffect(() => {
    if (!currentMatch) return
    const idx = segments.findIndex((s) => s.id === currentMatch.segmentId)
    if (idx >= 0) virtualizer.scrollToIndex(idx, { align: 'center' })
  }, [currentMatch, segments, virtualizer])

  // Leaving edit mode when the task changes
  useEffect(() => () => setEditingId(null), [task.id, setEditingId])

  const segmentsRef = useRef(segments)
  segmentsRef.current = segments

  const actions = useMemo<RowActions>(() => {
    const neighbour = (s: Segment, dir: 1 | -1): Segment | undefined => {
      const list = segmentsRef.current
      return list[list.findIndex((x) => x.id === s.id) + dir]
    }
    return {
      onSeek: (s) => {
        usePlayer.getState().seek(s.start)
        setFollowSuspended(false)
      },
      onPlay: (s) => usePlayer.getState().playRange(s.start, s.end),
      onStartEdit: (s, field) => {
        setEditingId(s.id, field)
        const player = usePlayer.getState()
        if (!player.playing) player.seek(s.start)
      },
      onCommit: (s, text, next, field) => {
        if (field === 'translation') {
          // 译文可以清空（删除译文）
          if (text !== (s.translation ?? '')) editSegments(task.id, (segs) => updateTranslation(segs, s.id, text))
        } else if (text && text !== s.text) {
          editSegments(task.id, (segs) => updateText(segs, s.id, text))
        }
        // Tab 跳到上 / 下一句的同一字段
        const target = next === 'next' ? neighbour(s, 1) : next === 'prev' ? neighbour(s, -1) : undefined
        setEditingId(target?.id ?? null, field)
      },
      onCancelEdit: () => setEditingId(null),
      onSplit: (s, text, caret) => {
        editSegments(task.id, (segs) => splitSegment(updateText(segs, s.id, text), s.id, caret))
        setEditingId(null)
      },
      onMerge: (s) => {
        const next = neighbour(s, 1)
        const joiner = joinerFor(s.text, next?.text)
        const translationJoiner = joinerFor(s.translation, next?.translation)
        editSegments(task.id, (segs) => mergeWithNext(segs, s.id, joiner, translationJoiner))
      },
      onDelete: (s) => editSegments(task.id, (segs) => deleteSegment(segs, s.id))
    }
  }, [task.id, editSegments, setEditingId, setFollowSuspended])

  const onUserScroll = useCallback(() => {
    if (playing && followPlayback && !followSuspended) setFollowSuspended(true)
  }, [playing, followPlayback, followSuspended, setFollowSuspended])

  if (segments.length === 0) {
    return (
      <div className="text-muted-foreground flex flex-1 items-center justify-center text-sm">
        {task.status === 'done' ? t('editor.empty') : null}
      </div>
    )
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scrollRef} className="h-full overflow-y-auto px-4 py-3" onWheel={onUserScroll}>
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((item) => {
            const s = segments[item.index]
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                className="absolute top-0 left-0 w-full pb-0.5"
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <SegmentRow
                  segment={s}
                  index={item.index}
                  active={item.index === activeIndex}
                  editing={editingId === s.id}
                  editingField={editingField}
                  editable={editable}
                  isLast={item.index === segments.length - 1}
                  lang={task.detectedLanguage}
                  translationLang={task.translation?.target}
                  showTranslationSlot={showTranslationSlot}
                  matches={matchesBySegment.get(s.id) ?? EMPTY}
                  currentMatch={currentMatch?.segmentId === s.id ? currentMatch : null}
                  actions={actions}
                />
              </div>
            )
          })}
        </div>
      </div>

      {followSuspended && playing && (
        <Button
          size="sm"
          variant="secondary"
          className="animate-in fade-in slide-in-from-bottom-2 absolute bottom-3 left-1/2 -translate-x-1/2 gap-1.5 rounded-full shadow-md"
          onClick={() => {
            setFollowSuspended(false)
            if (activeIndex >= 0) virtualizer.scrollToIndex(activeIndex, { align: 'center' })
          }}
        >
          <LocateFixed className="size-3.5" />
          {t('editor.follow')}
        </Button>
      )}
    </div>
  )
}
