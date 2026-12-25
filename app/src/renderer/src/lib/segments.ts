import type { Segment, Word } from '@shared/types'
import { uid } from './format'

/** Minimum segment length kept by split / retime operations (seconds). */
export const MIN_SEGMENT = 0.1

/** Index of the segment containing `t`, or -1. Segments must be sorted by start. */
export function findActiveIndex(segments: Segment[], t: number): number {
  let lo = 0
  let hi = segments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const s = segments[mid]
    if (t < s.start) hi = mid - 1
    else if (t >= s.end) lo = mid + 1
    else return mid
  }
  return -1
}

/** Index of the last segment starting at or before `t` (for prev/next navigation), or -1. */
export function findIndexAtOrBefore(segments: Segment[], t: number): number {
  let lo = 0
  let hi = segments.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (segments[mid].start <= t + 1e-3) {
      ans = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return ans
}

export function updateText(segments: Segment[], id: string, text: string): Segment[] {
  return segments.map((s) => {
    if (s.id !== id || s.text === text) return s
    // Word timings no longer match edited text; keep them only if the words still spell the text.
    const words = s.words && s.words.map((w) => w.text).join('') === text ? s.words : undefined
    return { ...s, text, words, confidence: words ? s.confidence : undefined }
  })
}

/** 修改译文；空白视为删除译文。没有变化时返回原数组。 */
export function updateTranslation(segments: Segment[], id: string, translation: string): Segment[] {
  const value = translation.replace(/\n/g, ' ').trim() || undefined
  const idx = segments.findIndex((s) => s.id === id)
  if (idx < 0 || segments[idx].translation === value) return segments
  const next = segments.slice()
  next[idx] = { ...segments[idx], translation: value }
  return next
}

/**
 * Split segment `id` at character offset `at` (UTF-16 index into text).
 * 译文无法按位置拆分，保留在前半段，后半段需要时再补。
 * Uses word timings when available, otherwise interpolates by character count.
 */
export function splitSegment(segments: Segment[], id: string, at: number): Segment[] {
  const idx = segments.findIndex((s) => s.id === id)
  if (idx < 0) return segments
  const s = segments[idx]
  const left = s.text.slice(0, at).trimEnd()
  const right = s.text.slice(at).trimStart()
  if (!left || !right) return segments

  let splitTime: number
  let leftWords: Word[] | undefined
  let rightWords: Word[] | undefined
  if (s.words?.length) {
    let pos = 0
    let k = 0
    while (k < s.words.length && pos + s.words[k].text.length <= at) {
      pos += s.words[k].text.length
      k++
    }
    let boundary = pos === at || k === s.words.length
    if (!boundary) {
      // 西文词的文字带空格：光标落在词间空白处也算词边界
      const word = s.words[k].text
      if (!word.slice(0, at - pos).trim()) boundary = true
      else if (!word.slice(at - pos).trim()) {
        k++
        boundary = true
      }
    }
    if (boundary) {
      // Split falls on a word boundary。两段文字的首尾空白已去掉，词也要一致，否则与文字对不上
      leftWords = s.words.slice(0, k).map((w, i) => (i === k - 1 ? { ...w, text: w.text.trimEnd() } : w))
      rightWords = s.words.slice(k).map((w, i) => (i === 0 ? { ...w, text: w.text.trimStart() } : w))
      splitTime = leftWords.length ? leftWords[leftWords.length - 1].end : s.start
    } else {
      // Inside a word: interpolate within it and drop word timings
      const w = s.words[k]
      splitTime = w.start + ((w.end - w.start) * (at - pos)) / Math.max(1, w.text.length)
    }
  } else {
    splitTime = s.start + ((s.end - s.start) * at) / Math.max(1, s.text.length)
  }
  splitTime = Math.min(Math.max(splitTime, s.start + MIN_SEGMENT), s.end - MIN_SEGMENT)

  const a: Segment = { ...s, end: splitTime, text: left, words: leftWords?.length ? leftWords : undefined }
  const b: Segment = {
    ...s,
    id: uid('s'),
    start: splitTime,
    text: right,
    words: rightWords?.length ? rightWords : undefined,
    translation: undefined
  }
  return [...segments.slice(0, idx), a, b, ...segments.slice(idx + 1)]
}

/** 与下一段合并。joiner / translationJoiner 分别用于连接原文与译文（中日文不加空格）。 */
export function mergeWithNext(segments: Segment[], id: string, joiner = '', translationJoiner = ' '): Segment[] {
  const idx = segments.findIndex((s) => s.id === id)
  if (idx < 0 || idx >= segments.length - 1) return segments
  const a = segments[idx]
  const b = segments[idx + 1]
  // 连接符并入后一段的第一个词：所有词连起来必须等于文字，编辑与再次拆分时据此判断词时间戳是否有效
  const words =
    a.words && b.words ? [...a.words, ...b.words.map((w, i) => (i === 0 ? { ...w, text: joiner + w.text } : w))] : undefined
  const merged: Segment = {
    ...a,
    end: b.end,
    text: a.text + joiner + b.text,
    words,
    translation: [a.translation, b.translation].filter(Boolean).join(translationJoiner) || undefined,
    confidence:
      a.confidence !== undefined && b.confidence !== undefined ? (a.confidence + b.confidence) / 2 : undefined
  }
  return [...segments.slice(0, idx), merged, ...segments.slice(idx + 2)]
}

export function deleteSegment(segments: Segment[], id: string): Segment[] {
  const next = segments.filter((s) => s.id !== id)
  return next.length === segments.length ? segments : next
}

/** Move a segment's boundaries, clamped so it never overlaps its neighbours. */
export function retime(segments: Segment[], id: string, start: number, end: number): Segment[] {
  const idx = segments.findIndex((s) => s.id === id)
  if (idx < 0) return segments
  const prevEnd = idx > 0 ? segments[idx - 1].end : 0
  const nextStart = idx < segments.length - 1 ? segments[idx + 1].start : Infinity
  const s0 = Math.max(prevEnd, Math.min(start, nextStart - MIN_SEGMENT))
  const e0 = Math.min(nextStart, Math.max(end, s0 + MIN_SEGMENT))
  const s = segments[idx]
  if (Math.abs(s0 - s.start) < 1e-4 && Math.abs(e0 - s.end) < 1e-4) return segments
  // Scale word timings into the new range
  const scale = (t: number): number => s0 + ((t - s.start) / Math.max(1e-6, s.end - s.start)) * (e0 - s0)
  const words = s.words?.map((w) => ({ ...w, start: scale(w.start), end: scale(w.end) }))
  return segments.map((x, i) => (i === idx ? { ...x, start: s0, end: e0, words } : x))
}

export interface Match {
  segmentId: string
  index: number
  length: number
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function findMatches(segments: Segment[], query: string, caseSensitive: boolean): Match[] {
  if (!query) return []
  const re = new RegExp(escapeRegExp(query), caseSensitive ? 'g' : 'gi')
  const out: Match[] = []
  for (const s of segments) {
    for (const m of s.text.matchAll(re)) out.push({ segmentId: s.id, index: m.index, length: m[0].length })
  }
  return out
}

export function replaceInSegment(segments: Segment[], match: Match, replacement: string): Segment[] {
  const s = segments.find((x) => x.id === match.segmentId)
  if (!s) return segments
  const text = s.text.slice(0, match.index) + replacement + s.text.slice(match.index + match.length)
  return updateText(segments, s.id, text)
}

/**
 * 替换一处后应选中的下一处匹配（segments、matches 都是替换之后的）；没有时为 -1。
 * 替换后的文字可能仍含有查询词（iphone → iPhone、foo → foobar），这样的匹配要跳过，否则连续替换会一直停在原处、
 * 越加越长。
 */
export function nextMatchAfterReplacement(segments: Segment[], matches: Match[], replaced: Match, replacement: string): number {
  const position = new Map(segments.map((s, i) => [s.id, i]))
  const from = position.get(replaced.segmentId) ?? 0
  const end = replaced.index + replacement.length
  const isAfter = (m: Match): boolean => {
    const at = position.get(m.segmentId) ?? 0
    return at > from || (at === from && m.index >= end)
  }
  const insideReplacement = (m: Match): boolean => {
    const text = segments[position.get(m.segmentId) ?? 0].text
    for (let at = text.indexOf(replacement); replacement && at >= 0; at = text.indexOf(replacement, at + 1)) {
      if (at <= m.index && m.index + m.length <= at + replacement.length) return true
    }
    return false
  }
  const next = matches.findIndex((m) => isAfter(m) && !insideReplacement(m))
  return next >= 0 ? next : matches.findIndex((m) => !insideReplacement(m))
}

export function replaceAll(
  segments: Segment[],
  query: string,
  replacement: string,
  caseSensitive: boolean
): { segments: Segment[]; count: number } {
  if (!query) return { segments, count: 0 }
  const re = new RegExp(escapeRegExp(query), caseSensitive ? 'g' : 'gi')
  let count = 0
  let next = segments
  for (const s of segments) {
    const n = s.text.match(re)?.length ?? 0
    if (n) {
      count += n
      next = updateText(next, s.id, s.text.replace(re, () => replacement))
    }
  }
  return { segments: next, count }
}
