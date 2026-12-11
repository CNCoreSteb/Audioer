import { LIVE_SAMPLE_RATE, type LiveConfig, type LiveEvent, type LiveTranslationSettings, type TargetLanguage } from '@shared/realtime'
import { uid } from '../format'
import { rmsInt16 } from '../audio/pcm'
import type { LiveSession } from './types'

/** Same sentence in all three languages so the mock can "translate". */
const PHRASES: Record<TargetLanguage, string>[] = [
  { zh: '大家好，欢迎来到今天的会议。', en: 'Hi everyone, welcome to today’s meeting.', ja: '皆さん、本日の会議へようこそ。' },
  { zh: '我们先回顾一下上周的进展。', en: "Let's start by reviewing last week's progress.", ja: 'まず先週の進捗を振り返りましょう。' },
  { zh: '新版本的识别准确率提高了不少。', en: 'The new version is noticeably more accurate.', ja: '新しいバージョンは認識精度がかなり向上しました。' },
  { zh: '不过在嘈杂的环境里还有一些问题。', en: 'There are still some issues in noisy environments.', ja: 'ただ、騒がしい環境ではまだ課題があります。' },
  { zh: '下一步我们打算优化延迟。', en: 'Next, we plan to reduce the latency.', ja: '次は遅延の改善に取り組む予定です。' },
  { zh: '目标是在一秒以内出字幕。', en: 'The goal is subtitles in under one second.', ja: '目標は一秒以内に字幕を出すことです。' },
  { zh: '有什么问题欢迎随时提出来。', en: 'Feel free to ask questions at any time.', ja: '質問があればいつでもどうぞ。' },
  { zh: '好的，那我们今天就到这里。', en: "Alright, let's wrap up here for today.", ja: 'では、今日はここまでにしましょう。' }
]

/** RMS above which a chunk counts as speech (≈ −40 dBFS). */
const VOICE_RMS = 0.01
/** Characters revealed per second of speech, per language */
const CHARS_PER_SEC: Record<TargetLanguage, number> = { zh: 5, ja: 7, en: 16 }
const MAX_UTTERANCE_SEC = 9

/**
 * Pretends to be a streaming ASR + MT backend. Speech is detected from the real audio level, so the demo
 * reacts to what you play / say; the words themselves come from the phrase table.
 */
export class MockLiveSession implements LiveSession {
  private samples = 0
  private inSpeech = false
  private uttStart = 0
  private lastVoice = 0
  private phraseIdx = 0
  private lastPartial = ''
  private stopped = false
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private readonly lang: TargetLanguage
  /** 翻译设置：会话进行中可经 updateTranslation 更改 */
  private translation: LiveConfig['translation']

  constructor(
    private readonly config: LiveConfig,
    private readonly emit: (e: LiveEvent) => void
  ) {
    this.lang = config.language === 'auto' ? 'zh' : config.language
    this.translation = config.translation
    this.later(() => this.emit({ type: 'ready' }), 300)
  }

  private later(fn: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.timers.delete(t)
      if (!this.stopped) fn()
    }, ms)
    this.timers.add(t)
  }

  private get now(): number {
    return this.samples / LIVE_SAMPLE_RATE
  }

  private phrase(): string {
    return PHRASES[this.phraseIdx % PHRASES.length][this.lang]
  }

  sendAudio(pcm: Int16Array): void {
    if (this.stopped) return
    this.samples += pcm.length
    const t = this.now
    const voiced = rmsInt16(pcm) > VOICE_RMS

    if (voiced) {
      if (!this.inSpeech) {
        this.inSpeech = true
        this.uttStart = t
        this.lastPartial = ''
      }
      this.lastVoice = t
    }
    if (!this.inSpeech) return

    const text = this.phrase()
    const chars = [...text]
    const shown = Math.min(chars.length, Math.floor((t - this.uttStart) * CHARS_PER_SEC[this.lang]))
    const partial = chars.slice(0, shown).join('')
    if (partial && partial !== this.lastPartial) {
      this.lastPartial = partial
      this.emit({ type: 'partial', text: partial, start: this.uttStart })
    }

    const silent = t - this.lastVoice >= this.config.endpointMs / 1000
    if (silent || t - this.uttStart >= MAX_UTTERANCE_SEC) this.finalize(this.lastVoice > this.uttStart ? this.lastVoice : t)
  }

  private finalize(end: number): void {
    this.inSpeech = false
    if (!this.lastPartial) return
    // Real ASR would re-decode the whole utterance; mimic that by completing the sentence
    const phrase = PHRASES[this.phraseIdx % PHRASES.length]
    const id = uid('l')
    this.emit({
      type: 'final',
      segment: { id, start: this.uttStart, end: Math.max(end, this.uttStart + 0.3), text: phrase[this.lang], language: this.lang }
    })
    this.emit({ type: 'stats', latencyMs: 280 + Math.round(Math.random() * 250) })
    const { enabled, target } = this.translation
    if (enabled && target !== this.lang) {
      this.later(() => this.emit({ type: 'translation', id, text: phrase[target] }), 250 + Math.random() * 350)
    }
    this.phraseIdx++
    this.lastPartial = ''
  }

  updateTranslation(settings: LiveTranslationSettings): void {
    this.translation = settings.translation
  }

  async stop(): Promise<void> {
    if (this.inSpeech) this.finalize(this.now)
    // Let a pending translation land before ending, like a real backend flushing its queue
    await new Promise((r) => setTimeout(r, 650))
    this.stopped = true
    this.timers.forEach(clearTimeout)
    this.emit({ type: 'ended' })
  }
}
