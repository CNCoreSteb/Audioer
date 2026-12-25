import type { Segment, Task } from '@shared/types'

export type ExportFormat = 'srt' | 'srt-bilingual' | 'vtt' | 'txt' | 'txt-timed' | 'json'

export interface ExportOptions {
  /** Wrap cues longer than this into two lines (CJK characters count as 1, Latin as 0.5). 0 disables. */
  maxLineWidth: number
}

const CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ]/

export function isCjk(text: string): boolean {
  return CJK.test(text)
}

/** Visual width: CJK / full-width = 1, everything else = 0.5. */
export function textWidth(text: string): number {
  let w = 0
  // U+3000–U+303F 是全角空白与中文标点（、。「」『』【】等），不在 CJK 表意文字范围内
  for (const ch of text) w += CJK.test(ch) || /[！-｠\u3000-\u303f]/.test(ch) ? 1 : 0.5
  return w
}

/** ch 之后可以换行：全角标点、空白，以及后面不是西文的半角标点（3.5、1,000、12:30 中间不能断） */
function canBreakAfter(ch: string, next: string): boolean {
  return /[，。！？、；：\s]/.test(ch) || (/[,.!?;:]/.test(ch) && (/\s/.test(next) || CJK.test(next)))
}

/**
 * Split a cue into at most two balanced lines.
 * Prefers breaking after punctuation / whitespace near the middle; CJK can break anywhere.
 */
export function wrapCue(text: string, maxLineWidth: number): string {
  const clean = text.replace(/\s*\n\s*/g, ' ').trim()
  if (maxLineWidth <= 0 || textWidth(clean) <= maxLineWidth) return clean

  const chars = [...clean]
  const total = textWidth(clean)
  let best = -1
  let bestScore = Infinity
  let acc = 0
  for (let i = 0; i < chars.length - 1; i++) {
    acc += textWidth(chars[i])
    const ch = chars[i]
    const next = chars[i + 1]
    const atPunct = canBreakAfter(ch, next)
    const cjkBoundary = CJK.test(ch) || CJK.test(next)
    if (!atPunct && !cjkBoundary) continue // never split inside a Latin word
    const balance = Math.abs(total / 2 - acc)
    const score = balance - (atPunct ? 3 : 0)
    if (score < bestScore) {
      bestScore = score
      best = i
    }
  }
  if (best < 0) return clean
  const first = chars.slice(0, best + 1).join('').trimEnd()
  const second = chars.slice(best + 1).join('').trimStart()
  return second ? `${first}\n${second}` : first
}

function pad(n: number, len = 2): string {
  return String(n).padStart(len, '0')
}

/** 3725.5 -> "01:02:05,500" (SRT) or "01:02:05.500" (VTT) */
export function timestamp(seconds: number, sep: ',' | '.'): string {
  const ms = Math.max(0, Math.round(seconds * 1000))
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  return `${pad(h)}:${pad(m)}:${pad(s)}${sep}${pad(ms % 1000, 3)}`
}

function cues(segments: Segment[]): Segment[] {
  return segments.filter((s) => s.text.trim().length > 0).sort((a, b) => a.start - b.start)
}

export function toSrt(segments: Segment[], opts: ExportOptions): string {
  return cues(segments)
    .map(
      (s, i) =>
        `${i + 1}\n${timestamp(s.start, ',')} --> ${timestamp(s.end, ',')}\n${wrapCue(s.text, opts.maxLineWidth)}\n`
    )
    .join('\n')
}

/** Original on the first line(s), translation below; cues without a translation keep only the original. */
export function toBilingualSrt(segments: Segment[], opts: ExportOptions): string {
  return cues(segments)
    .map((s, i) => {
      const body = [wrapCue(s.text, opts.maxLineWidth), s.translation?.trim()].filter(Boolean).join('\n')
      return `${i + 1}\n${timestamp(s.start, ',')} --> ${timestamp(s.end, ',')}\n${body}\n`
    })
    .join('\n')
}

/** WebVTT cue 正文按 XML 规则转义；必须先转 &，否则后面的实体会被二次转义 */
function escapeVtt(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 折行按未转义的原文计算宽度；转义在折行后逐行进行，实体不会被从中间折断 */
function wrapVttCue(text: string, maxLineWidth: number): string {
  return wrapCue(text, maxLineWidth).split('\n').map(escapeVtt).join('\n')
}

export function toVtt(segments: Segment[], opts: ExportOptions): string {
  const body = cues(segments)
    .map((s) => `${timestamp(s.start, '.')} --> ${timestamp(s.end, '.')}\n${wrapVttCue(s.text, opts.maxLineWidth)}\n`)
    .join('\n')
  return `WEBVTT\n\n${body}`
}

/** Plain text: CJK segments are joined without spaces, Latin with spaces; paragraph on long pauses. */
export function toPlainText(segments: Segment[], paragraphGap = 2.5): string {
  let out = ''
  let prev: Segment | null = null
  for (const s of cues(segments)) {
    const text = s.text.trim()
    if (prev) {
      if (s.start - prev.end >= paragraphGap) out += '\n\n'
      else if (!(isCjk(prev.text.slice(-1)) || isCjk(text[0]))) out += ' '
    }
    out += text
    prev = s
  }
  return out + '\n'
}

export function toTimedText(segments: Segment[]): string {
  return cues(segments)
    .map((s) => `[${timestamp(s.start, '.').slice(0, 8)}] ${s.text.trim()}`)
    .join('\n')
    .concat('\n')
}

export function toJson(task: Task): string {
  return JSON.stringify(
    {
      file: task.fileName,
      language: task.detectedLanguage ?? task.options.language,
      model: task.resolvedModelId ?? task.options.modelId,
      segments: cues(task.segments)
    },
    null,
    2
  )
}

export const EXPORT_META: Record<ExportFormat, { ext: string; filterName: string }> = {
  srt: { ext: 'srt', filterName: 'SubRip' },
  'srt-bilingual': { ext: 'srt', filterName: 'SubRip' },
  vtt: { ext: 'vtt', filterName: 'WebVTT' },
  txt: { ext: 'txt', filterName: 'Text' },
  'txt-timed': { ext: 'txt', filterName: 'Text' },
  json: { ext: 'json', filterName: 'JSON' }
}

export function renderExport(task: Task, format: ExportFormat, opts: ExportOptions): string {
  switch (format) {
    case 'srt':
      return toSrt(task.segments, opts)
    case 'srt-bilingual':
      return toBilingualSrt(task.segments, opts)
    case 'vtt':
      return toVtt(task.segments, opts)
    case 'txt':
      return toPlainText(task.segments)
    case 'txt-timed':
      return toTimedText(task.segments)
    case 'json':
      return toJson(task)
  }
}
