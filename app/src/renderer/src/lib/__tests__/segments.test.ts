import { describe, expect, it } from 'vitest'
import type { Segment } from '@shared/types'
import {
  findActiveIndex,
  findIndexAtOrBefore,
  findMatches,
  mergeWithNext,
  replaceAll,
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
})
