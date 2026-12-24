import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Merge, Play, Scissors, Trash2 } from 'lucide-react'
import type { Segment } from '@shared/types'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { formatTime } from '@/lib/format'
import type { Match } from '@/lib/segments'
import { cn } from '@/lib/utils'
import { usePlayer } from '@/store/player'
import type { EditingField } from '@/store/ui'

const LOW_CONFIDENCE = 0.6

export interface RowActions {
  onSeek: (s: Segment) => void
  onPlay: (s: Segment) => void
  /** field：编辑原文还是译文 */
  onStartEdit: (s: Segment, field: EditingField) => void
  onCommit: (s: Segment, text: string, next: 'none' | 'next' | 'prev', field: EditingField) => void
  onCancelEdit: () => void
  onSplit: (s: Segment, text: string, caret: number) => void
  onMerge: (s: Segment) => void
  onDelete: (s: Segment) => void
}

interface Props {
  segment: Segment
  index: number
  active: boolean
  editing: boolean
  /** 正在编辑时编辑的是原文还是译文 */
  editingField: EditingField
  editable: boolean
  isLast: boolean
  lang?: string
  /** 译文语言（选择中日文字形用） */
  translationLang?: string
  /** 任务有译文时，为缺少译文的句子提供“添加译文”入口 */
  showTranslationSlot: boolean
  matches: Match[]
  currentMatch: Match | null
  actions: RowActions
}

export const SegmentRow = memo(function SegmentRow(props: Props) {
  const { segment: s, active, editing, editable, isLast, lang, matches, currentMatch, actions } = props
  const { editingField, translationLang, showTranslationSlot } = props
  const { t } = useTranslation()
  const editingText = editing && editingField === 'text'
  const editingTranslation = editing && editingField === 'translation'

  return (
    <div
      className={cn(
        'group relative flex gap-3 rounded-lg border border-transparent px-3 py-2 transition-colors',
        active && !editing && 'bg-primary/[0.07] border-primary/15',
        editing && 'bg-card border-primary/40 shadow-sm',
        !active && !editing && 'hover:bg-accent/50'
      )}
    >
      {active && !editing && <div className="bg-primary absolute top-2 bottom-2 left-0 w-0.5 rounded-full" />}

      <button
        onClick={() => actions.onSeek(s)}
        className={cn(
          'mt-[3px] shrink-0 self-start font-mono text-xs tabular-nums transition-colors',
          active ? 'text-primary' : 'text-muted-foreground hover:text-foreground'
        )}
        title={`${formatTime(s.start)} → ${formatTime(s.end)}`}
      >
        {formatTime(s.start)}
      </button>

      <div className="min-w-0 flex-1">
        {editingText ? (
          <div lang={lang}>
            <SegmentEditor segment={s} actions={actions} field="text" />
          </div>
        ) : (
          <p
            lang={lang}
            className={cn('text-[15px] leading-relaxed break-words whitespace-pre-wrap', editable && 'cursor-text')}
            onClick={() => editable && !editing && actions.onStartEdit(s, 'text')}
          >
            {editable && (
              // 悬停工具条（绝对定位在右上角）的占位：长句第一行在它左侧换行，不会被盖住。
              // 始终占位而不是悬停时才占，避免鼠标移入时文字重排跳动；宽度对应 3 个 / 最后一行 2 个按钮
              <span aria-hidden className={cn('float-right h-6', isLast ? 'w-[58px]' : 'w-[84px]')} />
            )}
            {matches.length > 0 ? (
              <HighlightedText text={s.text} matches={matches} current={currentMatch} />
            ) : active && s.words?.length ? (
              <KaraokeText segment={s} />
            ) : s.words?.length ? (
              <WordsText segment={s} />
            ) : (
              s.text
            )}
          </p>
        )}
        {editingTranslation ? (
          <div lang={translationLang} className="mt-0.5">
            <SegmentEditor segment={s} actions={actions} field="translation" />
          </div>
        ) : s.translation ? (
          <p
            lang={translationLang}
            className={cn('text-primary/90 mt-0.5 text-sm leading-relaxed break-words', editable && !editing && 'cursor-text')}
            onClick={() => editable && !editing && actions.onStartEdit(s, 'translation')}
          >
            {s.translation}
          </p>
        ) : (
          showTranslationSlot &&
          editable &&
          !editing && (
            // 悬停时才显示，但始终占位，避免行高跳动
            <button
              className="text-muted-foreground hover:text-primary invisible mt-0.5 text-xs group-hover:visible"
              onClick={() => actions.onStartEdit(s, 'translation')}
            >
              + {t('task.addTranslation')}
            </button>
          )
        )}
      </div>

      {editable && !editing && (
        <div className="bg-background/90 absolute top-1.5 right-2 hidden items-center gap-0.5 rounded-md border p-0.5 shadow-sm backdrop-blur group-hover:flex">
          <RowButton label={t('editor.playSegment')} onClick={() => actions.onPlay(s)}>
            <Play />
          </RowButton>
          {!isLast && (
            <RowButton label={t('editor.merge')} onClick={() => actions.onMerge(s)}>
              <Merge />
            </RowButton>
          )}
          <RowButton label={t('editor.delete')} onClick={() => actions.onDelete(s)} destructive>
            <Trash2 />
          </RowButton>
        </div>
      )}
    </div>
  )
})

function RowButton(props: {
  label: string
  onClick: () => void
  destructive?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          onClick={props.onClick}
          className={cn(
            'text-muted-foreground grid size-6 place-items-center rounded transition-colors [&_svg]:size-3.5',
            props.destructive ? 'hover:bg-destructive/10 hover:text-destructive' : 'hover:bg-accent hover:text-foreground'
          )}
        >
          {props.children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{props.label}</TooltipContent>
    </Tooltip>
  )
}

/** Static words with low-confidence underline. */
function WordsText({ segment }: { segment: Segment }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <>
      {segment.words!.map((w, i) =>
        (w.probability ?? 1) < LOW_CONFIDENCE ? (
          <span
            key={i}
            title={t('editor.lowConfidence')}
            className="decoration-warning underline decoration-wavy decoration-1 underline-offset-4"
          >
            {w.text}
          </span>
        ) : (
          <span key={i}>{w.text}</span>
        )
      )}
    </>
  )
}

/** Active row: highlights the word under the playhead. Subscribes to currentTime only here. */
function KaraokeText({ segment }: { segment: Segment }): React.JSX.Element {
  const words = segment.words!
  const wordIdx = usePlayer((st) => {
    const t = st.currentTime
    for (let i = 0; i < words.length; i++) if (t < words[i].end) return t >= words[i].start ? i : i - 1
    return words.length - 1
  })
  return (
    <>
      {words.map((w, i) => (
        <span
          key={i}
          className={cn(
            'rounded-sm transition-colors duration-75',
            i < wordIdx && 'text-foreground',
            i === wordIdx && 'bg-highlight',
            i > wordIdx && 'text-foreground/70',
            (w.probability ?? 1) < LOW_CONFIDENCE &&
              'decoration-warning underline decoration-wavy decoration-1 underline-offset-4'
          )}
        >
          {w.text}
        </span>
      ))}
    </>
  )
}

function HighlightedText(props: { text: string; matches: Match[]; current: Match | null }): React.JSX.Element {
  const parts: React.ReactNode[] = []
  let pos = 0
  props.matches.forEach((m, i) => {
    if (m.index > pos) parts.push(props.text.slice(pos, m.index))
    const isCurrent = props.current?.segmentId === m.segmentId && props.current.index === m.index
    parts.push(
      <mark
        key={i}
        className={cn('rounded-sm text-inherit', isCurrent ? 'bg-primary/40 ring-primary ring-1' : 'bg-highlight')}
      >
        {props.text.slice(m.index, m.index + m.length)}
      </mark>
    )
    pos = m.index + m.length
  })
  parts.push(props.text.slice(pos))
  return <>{parts}</>
}

function SegmentEditor(props: { segment: Segment; actions: RowActions; field: EditingField }): React.JSX.Element {
  const { segment, actions, field } = props
  const { t } = useTranslation()
  const ref = useRef<HTMLTextAreaElement>(null)
  const isText = field === 'text'
  const [text, setText] = useState(isText ? segment.text : (segment.translation ?? ''))
  const done = useRef(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${el.scrollHeight}px`
  }, [text])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])

  const commit = (next: 'none' | 'next' | 'prev'): void => {
    if (done.current) return
    done.current = true
    actions.onCommit(segment, text.replace(/\n/g, ' ').trim(), next, field)
  }

  return (
    // data-segment-editor：换掉任务列表前据此提交正在输入的内容（lib/leave.ts 的 commitActiveEdit）
    <div data-segment-editor>
      <textarea
        ref={ref}
        value={text}
        rows={1}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => commit('none')}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault()
            // 译文不能按位置拆分（拆分只针对原文和时间轴）
            if (!isText) return
            done.current = true
            actions.onSplit(segment, text, ref.current?.selectionStart ?? text.length)
          } else if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            commit('none')
          } else if (e.key === 'Tab') {
            e.preventDefault()
            commit(e.shiftKey ? 'prev' : 'next')
          } else if (e.key === 'Escape') {
            e.preventDefault()
            done.current = true
            actions.onCancelEdit()
          }
        }}
        placeholder={isText ? undefined : t('task.translationPlaceholder')}
        className={cn(
          'w-full resize-none overflow-hidden bg-transparent leading-relaxed outline-none',
          isText ? 'text-[15px]' : 'text-primary/90 text-sm'
        )}
      />
      <div className="text-muted-foreground mt-1 flex items-center gap-3 text-[11px]">
        <span>{t('editor.editHint')}</span>
        {isText && (
          <button
            className="hover:text-foreground flex items-center gap-1"
            onMouseDown={(e) => {
              // mousedown so the textarea keeps its caret position (blur would commit first)
              e.preventDefault()
              done.current = true
              actions.onSplit(segment, text, ref.current?.selectionStart ?? text.length)
            }}
          >
            <Scissors className="size-3" />
            {t('editor.split')} <kbd className="font-mono">Ctrl+Enter</kbd>
          </button>
        )}
      </div>
    </div>
  )
}
