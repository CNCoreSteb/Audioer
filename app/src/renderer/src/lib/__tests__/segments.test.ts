import { describe, expect, it } from 'vitest'
import type { Segment } from '@shared/types'
import {
  findActiveIndex,
  findIndexAtOrBefore,
  findMatches,
  mergeWithNext,
  nextMatchAfterReplacement,
  replaceAll,
  replaceInSegment,
  retime,
  splitSegment,
  updateText,
  updateTranslation
} from '../segments'

const segs = (): Segment[] => [
  { id: 'a', start: 0, end: 2, text: 'Hello world' },
  {
    id: 'b',
    start: 3,
    end: 5,
    text: '大家好',
    words: [
      { start: 3, end: 3.5, text: '大' },
      { start: 3.5, end: 4, text: '家' },
      { start: 4, end: 5, text: '好' }
    ]
  },
  { id: 'c', start: 6, end: 8, text: 'hello again' }
]

describe('lookup', () => {
  it('findActiveIndex returns the containing segment or -1 in gaps', () => {
    expect(findActiveIndex(segs(), 1)).toBe(0)
    expect(findActiveIndex(segs(), 2.5)).toBe(-1)
    expect(findActiveIndex(segs(), 4.99)).toBe(1)
    expect(findActiveIndex(segs(), 9)).toBe(-1)
  })
  it('findIndexAtOrBefore handles gaps', () => {
    expect(findIndexAtOrBefore(segs(), 2.5)).toBe(0)
    expect(findIndexAtOrBefore(segs(), -1)).toBe(-1)
    expect(findIndexAtOrBefore(segs(), 100)).toBe(2)
  })
})

describe('splitSegment', () => {
  it('splits on a word boundary using word timings', () => {
    const out = splitSegment(segs(), 'b', 2)
    expect(out).toHaveLength(4)
    expect(out[1]).toMatchObject({ id: 'b', start: 3, end: 4, text: '大家' })
    expect(out[2]).toMatchObject({ start: 4, end: 5, text: '好' })
    expect(out[2].words).toHaveLength(1)
  })
  it('interpolates by characters without word timings and trims whitespace', () => {
    const out = splitSegment(segs(), 'a', 5)
    expect(out[0]).toMatchObject({ text: 'Hello', start: 0 })
    expect(out[1]).toMatchObject({ text: 'world', end: 2 })
    expect(out[0].end).toBeCloseTo(2 * (5 / 11))
  })
  it('is a no-op at the edges', () => {
    const s = segs()
    expect(splitSegment(s, 'a', 0)).toBe(s)
    expect(splitSegment(s, 'a', 11)).toBe(s)
  })
})

describe('edits', () => {
  it('updateText drops word timings that no longer match', () => {
    const out = updateText(segs(), 'b', '大家好！')
    expect(out[1].words).toBeUndefined()
    expect(updateText(segs(), 'b', '大家好')[1].words).toHaveLength(3)
  })
  it('mergeWithNext joins text and spans both ranges', () => {
    const out = mergeWithNext(segs(), 'a', ' ')
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ start: 0, end: 5, text: 'Hello world 大家好' })
  })
  it('retime clamps against neighbours and scales words', () => {
    const out = retime(segs(), 'b', 1, 7)
    expect(out[1].start).toBe(2)
    expect(out[1].end).toBe(6)
    expect(out[1].words![0].start).toBe(2)
    expect(out[1].words![2].end).toBe(6)
  })
})

describe('translations', () => {
  const translated = (): Segment[] =>
    segs().map((s, i) => (i < 2 ? { ...s, translation: ['你好世界', 'Hi all'][i] } : s))

  it('updateTranslation sets, trims and clears; unchanged returns the same array', () => {
    const base = translated()
    expect(updateTranslation(base, 'a', '  你好，世界\n ')[0].translation).toBe('你好，世界')
    expect(updateTranslation(base, 'a', '   ')[0].translation).toBeUndefined()
    expect(updateTranslation(base, 'c', '再见')[2].translation).toBe('再见')
    expect(updateTranslation(base, 'a', '你好世界')).toBe(base)
    expect(updateTranslation(base, 'missing', 'x')).toBe(base)
  })
  it('splitSegment keeps the translation on the first half only', () => {
    const out = splitSegment(translated(), 'b', 2)
    expect(out[1].translation).toBe('Hi all')
    expect(out[2].translation).toBeUndefined()
  })
  it('mergeWithNext joins both translations', () => {
    expect(mergeWithNext(translated(), 'a', ' ', '')[0].translation).toBe('你好世界Hi all')
    expect(mergeWithNext(translated(), 'b', '', ' ')[1].translation).toBe('Hi all')
    expect(mergeWithNext(segs(), 'a', ' ')[0].translation).toBeUndefined()
  })
})

describe('find & replace', () => {
  it('finds case-insensitively by default and escapes regex chars', () => {
    expect(findMatches(segs(), 'hello', false)).toHaveLength(2)
    expect(findMatches(segs(), 'hello', true)).toHaveLength(1)
    expect(findMatches([{ id: 'x', start: 0, end: 1, text: 'a.b a.b' }], '.', false)).toHaveLength(2)
  })
  it('replaceAll counts replacements', () => {
    const { segments, count } = replaceAll(segs(), 'hello', 'Hi', false)
    expect(count).toBe(2)
    expect(segments[0].text).toBe('Hi world')
    expect(segments[2].text).toBe('Hi again')
  })

  const locateAfterReplace = (
    segments: Segment[],
    query: string,
    replacement: string,
    current: number,
    caseSensitive = false
  ): { segments: Segment[]; current: number } => {
    const matches = findMatches(segments, query, caseSensitive)
    const updated = replaceInSegment(segments, matches[current], replacement)
    const next = findMatches(updated, query, caseSensitive)
    return { segments: updated, current: nextMatchAfterReplacement(updated, next, matches[current], replacement) }
  }

  it('moves past a replacement that still matches the query', () => {
    const input: Segment[] = [{ id: 'a', start: 0, end: 1, text: 'iphone one iphone two' }]
    const out = locateAfterReplace(input, 'iphone', 'iPhone', 0)
    expect(out.current).toBe(1) // 第一处变成 iPhone 后仍匹配（不区分大小写），不能停在原处
  })

  it('moves across segments and wraps to the first match after the end', () => {
    const input: Segment[] = [
      { id: 'a', start: 0, end: 1, text: 'foo' },
      { id: 'b', start: 2, end: 3, text: 'xx foo' }
    ]
    expect(locateAfterReplace(input, 'foo', 'bar', 0).current).toBe(0) // 第一处不再匹配后列表前移，后一段成为第 0 个
    expect(locateAfterReplace(input, 'foo', 'bar', 1).current).toBe(0)
  })

  it('never feeds foo back into foobar on repeated replace clicks', () => {
    let state: { segments: Segment[]; current: number } = {
      segments: [{ id: 'a', start: 0, end: 1, text: 'foo and foo' }],
      current: 0
    }
    state = locateAfterReplace(state.segments, 'foo', 'foobar', state.current)
    expect(state.current).toBe(1)
    state = locateAfterReplace(state.segments, 'foo', 'foobar', state.current)
    expect(state.segments[0].text).toBe('foobar and foobar')
    expect(state.current).toBe(-1) // 两处 replacement 里的 foo 都不能再作为目标，否则 bar 会越加越多
  })
})

describe('word timings across merge and split', () => {
  const w = (text: string, start: number): { text: string; start: number; end: number } => ({ text, start, end: start + 0.5 })
  const spell = (s: { words?: { text: string }[] }): string | undefined => s.words?.map((x) => x.text).join('')
  const english = (): Segment[] => [
    { id: 'a', start: 0, end: 2, text: 'The first.', words: [w('The', 0), w(' first.', 1)] },
    { id: 'b', start: 2, end: 4, text: 'Second one.', words: [w('Second', 2), w(' one.', 3)] }
  ]

  it('keeps words spelling the text when merging with a joiner', () => {
    const [m] = mergeWithNext(english(), 'a', ' ')
    expect(m.text).toBe('The first. Second one.')
    expect(spell(m)).toBe(m.text)
  })

  it('splits a merged segment back at the space without losing word timings', () => {
    const merged = mergeWithNext(english(), 'a', ' ')
    for (const at of ['The first.'.length, 'The first. '.length]) {
      const [a, b] = splitSegment(merged, 'a', at)
      expect([a.text, b.text]).toEqual(['The first.', 'Second one.'])
      expect([spell(a), spell(b)]).toEqual([a.text, b.text])
      expect(a.end).toBe(1.5)
    }
  })

  it('handles words with trailing spaces and still interpolates inside a word', () => {
    const seg: Segment[] = [{ id: 'a', start: 0, end: 2, text: 'one two', words: [w('one ', 0), w('two', 1)] }]
    const [a, b] = splitSegment(seg, 'a', 3)
    expect([spell(a), spell(b)]).toEqual(['one', 'two'])
    expect(splitSegment(seg, 'a', 5).map(spell)).toEqual([undefined, undefined])
  })
})
