import { describe, expect, it } from 'vitest'
import { parseGlossary } from '../glossary'

describe('parseGlossary', () => {
  it('parses one term per line with several separators', () => {
    const { entries, invalid } = parseGlossary('千问 = Qwen\nAudioer=>Audioer\n悬浮字幕 → overlay captions\nGPU\t显卡')
    expect(entries).toEqual([
      { source: '千问', target: 'Qwen' },
      { source: 'Audioer', target: 'Audioer' },
      { source: '悬浮字幕', target: 'overlay captions' },
      { source: 'GPU', target: '显卡' }
    ])
    expect(invalid).toEqual([])
  })

  it('uses the earliest separator so targets may contain "="', () => {
    expect(parseGlossary('a = b = c').entries).toEqual([{ source: 'a', target: 'b = c' }])
    expect(parseGlossary('x => y=z').entries).toEqual([{ source: 'x', target: 'y=z' }])
  })

  it('skips blank lines and comments, reports malformed lines', () => {
    const { entries, invalid } = parseGlossary('# 注释\n\n只有原文\n= 没有原文\n有原文 =\nok = 好')
    expect(entries).toEqual([{ source: 'ok', target: '好' }])
    expect(invalid).toEqual([3, 4, 5])
  })

  it('keeps the last definition of a repeated source', () => {
    expect(parseGlossary('A = 1\nB = 2\nA = 3').entries).toEqual([
      { source: 'B', target: '2' },
      { source: 'A', target: '3' }
    ])
  })
})
