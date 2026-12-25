import { describe, expect, it } from 'vitest'
import type { Segment } from '@shared/types'
import { textWidth, timestamp, toPlainText, toSrt, toVtt, wrapCue } from '../subtitle'

const seg = (start: number, end: number, text: string): Segment => ({ id: `${start}`, start, end, text })

describe('timestamp', () => {
  it('formats SRT and VTT separators', () => {
    expect(timestamp(3725.5, ',')).toBe('01:02:05,500')
    expect(timestamp(0.0004, '.')).toBe('00:00:00.000')
    expect(timestamp(59.9996, ',')).toBe('00:01:00,000')
  })
})

describe('textWidth', () => {
  it('counts CJK as 1 and Latin as 0.5', () => {
    expect(textWidth('中文')).toBe(2)
    expect(textWidth('ab')).toBe(1)
    expect(textWidth('日本語abc')).toBe(4.5)
  })
  it('counts full-width punctuation in U+3000..U+303F as 1', () => {
    expect(textWidth('　、。「」『』【】')).toBe(9)
  })
})

describe('wrapCue', () => {
  it('leaves short cues alone', () => {
    expect(wrapCue('大家好', 20)).toBe('大家好')
  })
  it('prefers breaking after CJK punctuation near the middle', () => {
    const out = wrapCue('今天我们来聊一聊，语音识别技术的最新进展和应用', 14)
    expect(out).toBe('今天我们来聊一聊，\n语音识别技术的最新进展和应用')
  })
  it('never splits inside a Latin word', () => {
    const out = wrapCue('The quick brown fox jumps over the lazy dog again', 12)
    const lines = out.split('\n')
    expect(lines).toHaveLength(2)
    for (const l of lines) expect(l).toMatch(/^\S.*\S$/)
    expect(lines.join(' ')).toBe('The quick brown fox jumps over the lazy dog again')
  })
  it('is disabled with 0', () => {
    expect(wrapCue('a'.repeat(200), 0)).toBe('a'.repeat(200))
  })
})

describe('exports', () => {
  const segments = [seg(1.2, 3.4, '你好。'), seg(0, 1, '开始'), seg(5, 6, '   ')]
  it('SRT sorts cues, numbers them and drops empty ones', () => {
    expect(toSrt(segments, { maxLineWidth: 0 })).toBe(
      '1\n00:00:00,000 --> 00:00:01,000\n开始\n\n2\n00:00:01,200 --> 00:00:03,400\n你好。\n'
    )
  })
  it('VTT has a header', () => {
    expect(toVtt(segments, { maxLineWidth: 0 }).startsWith('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n开始')).toBe(true)
  })
  it('VTT escapes cue text without touching timestamps; SRT stays unchanged', () => {
    const special = [seg(0, 1, 'A&B <tag> &lt;')]
    expect(toVtt(special, { maxLineWidth: 0 })).toBe(
      'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nA&amp;B &lt;tag&gt; &amp;lt;\n'
    )
    expect(toSrt(special, { maxLineWidth: 0 })).toContain('A&B <tag> &lt;')
  })
  it('VTT wrapping uses the unescaped width and never breaks an entity', () => {
    expect(toVtt([seg(0, 1, '<&>')], { maxLineWidth: 2 })).toBe(
      'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n&lt;&amp;&gt;\n'
    )
  })
  it('plain text joins CJK without spaces, Latin with spaces, and breaks paragraphs on long pauses', () => {
    expect(toPlainText([seg(0, 1, '开始'), seg(1.1, 2, '你好。')])).toBe('开始你好。\n')
    expect(toPlainText([seg(0, 1, 'Hello'), seg(1.1, 2, 'world.')])).toBe('Hello world.\n')
    expect(toPlainText([seg(0, 1, 'One.'), seg(5, 6, 'Two.')])).toBe('One.\n\nTwo.\n')
  })
})

describe('wrapCue: numbers', () => {
  it('never breaks inside decimals, thousands or times', () => {
    const texts = ['今年的营业收入同比增长了3.5个百分点左右', '一共花掉了大约1,000,000元人民币左右', '会议改到下午12:30在三楼会议室举行']
    for (const text of texts) {
      for (let width = 4; width < 20; width++) {
        const lines = wrapCue(text, width).split('\n')
        expect(lines.join('')).toBe(text)
        for (const n of ['3.5', '1,000,000', '12:30'].filter((x) => text.includes(x))) {
          expect(lines.some((l) => l.includes(n)), `${width}: ${lines.join(' | ')}`).toBe(true)
        }
      }
    }
  })
})
