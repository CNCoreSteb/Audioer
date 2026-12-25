import type { ApiEvent, CustomModelInfo, CustomModelOptions, CustomModelSource, LanguageCode, LlmServerConfig, LlmState, ModelInfo, RemoteServiceOptions, Segment, Task, TranscriptionOptions, Word } from '@shared/types'
import { MODEL_CATALOG, recommendedModel, supportsTranslate } from '../models'
import { uid } from '../format'
import type { LiveConfig, LiveEvent, TranslatorConfig } from '@shared/realtime'
import type { AudioerApi, ImportLiveInput, LiveSession, ManualEntry, NewTaskInput, TranslateTaskInput } from './types'
import { MockLiveSession } from './mock-live'

type Lang = Exclude<LanguageCode, 'auto'>

const SAMPLES: Record<Lang, string[]> = {
  zh: [
    '大家好，欢迎收听本期节目。',
    '今天我们来聊一聊语音识别技术的最新进展。',
    '过去几年里，端到端模型的准确率提升非常明显。',
    '特别是在中文和方言的场景下，',
    '新一代模型已经可以处理带口音的普通话了。',
    '不过在嘈杂环境中，识别效果还是会下降。',
    '所以我们通常会先做语音活动检测，',
    '把长音频切成比较短的片段再送进模型。',
    '这样既能节省显存，也能得到更准确的时间戳。',
    '接下来我们看一个具体的例子。',
    '这段录音大约有一个小时，',
    '在一张消费级显卡上只需要两分钟左右就能转写完成。'
  ],
  en: [
    'Hi everyone, and welcome back to the show.',
    "Today we're talking about the state of speech recognition.",
    'Over the last few years, end-to-end models have improved dramatically.',
    'Word error rates on clean speech are now below five percent,',
    'and even noisy recordings are surprisingly usable.',
    'The trick is to split long audio with voice activity detection',
    'before sending each chunk to the model.',
    'That keeps memory usage low and timestamps accurate.',
    "Let's walk through a concrete example.",
    'This recording is roughly one hour long,',
    'and it transcribes in about two minutes on a consumer GPU.'
  ],
  ja: [
    '皆さん、こんにちは。今日もよろしくお願いします。',
    '今回は音声認識の最新動向についてお話しします。',
    'ここ数年で、エンドツーエンドモデルの精度は大きく向上しました。',
    '特に日本語の話し言葉にも強くなっています。',
    'ただし、雑音が多い環境では精度が落ちることがあります。',
    'そこで、まず音声区間検出で長い音声を短く区切り、',
    'それぞれをモデルに入力するのが一般的です。',
    'こうすることでメモリを節約でき、タイムスタンプも正確になります。',
    'では、具体的な例を見てみましょう。',
    'この録音は約一時間ありますが、',
    '一般的なGPUなら二分ほどで書き起こしが終わります。'
  ]
}

function guessLanguage(fileName: string): Lang {
  if (/[぀-ヿ]/.test(fileName)) return 'ja'
  if (/[一-鿿]/.test(fileName)) return 'zh'
  // `_` counts as a word char, so \b would miss "interview_en.wav"
  if (/(^|[^a-z])(ja|jp|japanese)([^a-z]|$)/i.test(fileName)) return 'ja'
  if (/(^|[^a-z])(en|eng|english)([^a-z]|$)/i.test(fileName)) return 'en'
  return 'zh'
}

function makeWords(text: string, start: number, end: number, lang: Lang): Word[] {
  const tokens = lang === 'en' ? text.split(/(?<=\s)/) : [...text]
  const weights = tokens.map((t) => (/[\p{P}\s]/u.test(t.trim() || ' ') ? 0.3 : Math.max(1, t.trim().length)))
  const total = weights.reduce((a, b) => a + b, 0)
  let t = start
  return tokens.map((tok, i) => {
    const d = ((end - start) * weights[i]) / total
    const w: Word = {
      start: t,
      end: t + d,
      text: tok,
      probability: Math.random() < 0.03 ? 0.3 + Math.random() * 0.3 : 0.85 + Math.random() * 0.15
    }
    t += d
    return w
  })
}

/** Builds a plausible transcript covering `duration` seconds. */
function fakeSegments(duration: number, lang: Lang): Segment[] {
  const lines = SAMPLES[lang]
  const segments: Segment[] = []
  let t = 0.4 + Math.random()
  let i = 0
  while (t < duration - 1) {
    const text = lines[i % lines.length]
    const len = Math.min(duration - t, 1.8 + text.length * (lang === 'en' ? 0.055 : 0.17) + Math.random())
    if (len < 0.6) break
    const words = makeWords(text, t, t + len, lang)
    const confidence = words.reduce((a, w) => a + (w.probability ?? 1), 0) / words.length
    segments.push({ id: uid('s'), start: t, end: t + len, text, words, confidence })
    t += len + 0.15 + Math.random() * (Math.random() < 0.15 ? 2.5 : 0.6)
    i++
  }
  return segments
}

/** 演示用“翻译”：三种语言的示例句大致一一对应，找不到（如编辑过）时加上目标语言标记 */
function fakeTranslate(text: string, source: Lang, target: Lang): string {
  if (source === target) return text
  const i = SAMPLES[source].indexOf(text)
  return i >= 0 ? SAMPLES[target][i % SAMPLES[target].length] : `[${target.toUpperCase()}] ${text}`
}

const clone = <T>(v: T): T => structuredClone(v)

/** 重新转写期间留存的原有结果；只在 MockApi 内部保存，不经接口或事件发出 */
type ResultSnapshot = Pick<
  Task,
  'segments' | 'translation' | 'detectedLanguage' | 'resolvedModelId' | 'finishedAt' | 'options' | 'translator'
>

export class MockApi implements AudioerApi {
  readonly mode = 'mock' as const
  private listeners = new Set<(e: ApiEvent) => void>()
  private tasks = new Map<string, Task>()
  private snapshots = new Map<string, ResultSnapshot>()
  private timers = new Map<string, ReturnType<typeof setInterval>>()
  /** 进行中的模拟翻译 */
  private translationTimers = new Map<string, ReturnType<typeof setInterval>>()
  private models: ModelInfo[] = MODEL_CATALOG.map((m) => ({
    ...m,
    status: m.id === 'qwen3-asr-1.7b' || m.id === 'whisper-large-v3-turbo' ? 'installed' : 'available'
  }))

  subscribe(listener: (e: ApiEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(e: ApiEvent): void {
    for (const l of this.listeners) l(clone(e))
  }

  private emitTask(task: Task): void {
    this.emit({ type: 'task', task })
  }

  // ---------- models ----------

  async listModels(): Promise<ModelInfo[]> {
    return clone(this.models)
  }

  private updateModel(id: string, patch: Partial<ModelInfo>): void {
    const m = this.models.find((x) => x.id === id)
    if (!m) return
    Object.assign(m, patch)
    this.emit({ type: 'model', model: m })
  }

  async downloadModel(id: string): Promise<void> {
    const model = this.models.find((m) => m.id === id)
    if (!model || model.status !== 'available') return
    // 与后端一致：下载翻译模型时推理程序未安装则一并安装
    if (model.kind === 'llm' && (this.llm.runtime.status === 'missing' || this.llm.runtime.status === 'error')) {
      void this.installLlmRuntime()
    }
    this.updateModel(id, { status: 'downloading', downloadProgress: 0 })
    const timer = setInterval(() => {
      const p = Math.min(1, (model.downloadProgress ?? 0) + 0.02 + Math.random() * 0.03)
      if (p >= 1) {
        clearInterval(timer)
        this.timers.delete('dl:' + id)
        this.updateModel(id, { status: 'installed', downloadProgress: undefined })
      } else {
        this.updateModel(id, { downloadProgress: p })
      }
    }, 150)
    this.timers.set('dl:' + id, timer)
  }

  async cancelDownload(id: string): Promise<void> {
    clearInterval(this.timers.get('dl:' + id))
    this.timers.delete('dl:' + id)
    this.updateModel(id, { status: 'available', downloadProgress: undefined })
  }

  async deleteModel(id: string): Promise<void> {
    if (this.llm.server.modelId === id) await this.stopLlmServer()
    const model = this.models.find((m) => m.id === id)
    if (model?.imported) {
      // 导入的模型只移除登记，从列表中消失
      this.models = this.models.filter((m) => m.id !== id)
      this.emit({ type: 'model-removed', id })
      return
    }
    this.updateModel(id, { status: 'available' })
  }

  // ---------- 内置推理服务（演示：模拟安装、加载与开放设置） ----------

  private llm: LlmState = {
    runtime: { status: 'missing', version: 'b13098', sizeMB: 360 },
    server: { status: 'stopped', config: { idleSeconds: 600, expose: false, port: 8766 } }
  }
  private llmKey = ''
  private llmTimers = new Map<string, ReturnType<typeof setTimeout>>()

  private emitLlm(): void {
    const { config } = this.llm.server
    this.llm.server.baseUrl = config.expose ? `http://127.0.0.1:${config.port}/v1` : undefined
    this.llm.server.apiKey = config.expose ? this.llmKey : undefined
    this.emit({ type: 'llm', state: this.llm })
  }

  async getLlmState(): Promise<LlmState> {
    return clone(this.llm)
  }

  async installLlmRuntime(): Promise<void> {
    if (this.llm.runtime.status === 'installing' || this.llm.runtime.status === 'installed') return
    this.llm.runtime = { ...this.llm.runtime, status: 'installing', progress: 0, error: undefined }
    this.emitLlm()
    const timer = setInterval(() => {
      const p = Math.min(1, (this.llm.runtime.progress ?? 0) + 0.08)
      if (p >= 1) {
        clearInterval(timer)
        this.llmTimers.delete('runtime')
        this.llm.runtime = { ...this.llm.runtime, status: 'installed', progress: undefined }
      } else {
        this.llm.runtime = { ...this.llm.runtime, progress: p }
      }
      this.emitLlm()
    }, 150)
    this.llmTimers.set('runtime', timer)
  }

  async cancelLlmRuntime(): Promise<void> {
    clearInterval(this.llmTimers.get('runtime'))
    this.llmTimers.delete('runtime')
    this.llm.runtime = { ...this.llm.runtime, status: 'missing', progress: undefined }
    this.emitLlm()
  }

  async removeLlmRuntime(): Promise<void> {
    if (this.llm.server.status === 'running' || this.llm.server.status === 'starting') {
      throw new Error('内置推理服务正在运行，请先停止')
    }
    this.llm.runtime = { ...this.llm.runtime, status: 'missing' }
    this.emitLlm()
  }

  async startLlmServer(modelId: string): Promise<void> {
    if (this.llm.runtime.status !== 'installed') throw new Error('内置推理程序未安装，请在“模型”页面安装')
    const model = this.models.find((m) => m.id === modelId && m.kind === 'llm')
    if (!model) throw new Error(`未知的翻译模型：${modelId}`)
    if (model.status !== 'installed') throw new Error(`尚未下载：${model.name}`)
    clearTimeout(this.llmTimers.get('server'))
    this.llm.server = { ...this.llm.server, status: 'starting', modelId, error: undefined }
    this.emitLlm()
    // 加载时间大致与模型大小成正比
    const timer = setTimeout(
      () => {
        this.llmTimers.delete('server')
        this.llm.server = { ...this.llm.server, status: 'running' }
        this.emitLlm()
      },
      Math.min(2500, 400 + model.sizeMB / 3)
    )
    this.llmTimers.set('server', timer)
  }

  async stopLlmServer(): Promise<void> {
    clearTimeout(this.llmTimers.get('server'))
    this.llmTimers.delete('server')
    this.llm.server = { ...this.llm.server, status: 'stopped', modelId: undefined, error: undefined }
    this.emitLlm()
  }

  async updateLlmConfig(patch: Partial<LlmServerConfig>): Promise<LlmState> {
    const config = { ...this.llm.server.config, ...patch }
    if (config.expose && !this.llmKey) this.llmKey = uid('demo-key-')
    this.llm.server = { ...this.llm.server, config }
    this.emitLlm()
    return clone(this.llm)
  }

  /** 演示：按名称猜测格式。含 hf / openai 的当作原版 Whisper，含 lora 的当作无法使用的模型 */
  async inspectCustomModel(source: CustomModelSource): Promise<CustomModelInfo> {
    const name = (source.path ?? source.repo).split(/[\\/]/).filter(Boolean).pop() ?? ''
    if (source.repo !== undefined && !/^(https:\/\/[^/]+\/)?[\w.-]+\/[\w.-]+/.test(source.repo.trim())) {
      throw new Error('请填写“作者/模型名”，或粘贴 Hugging Face、hf-mirror、魔搭的模型页面网址')
    }
    if (/lora/i.test(name)) throw new Error('这是 LoRA 适配器，不是完整的模型：请先与原模型合并，再添加合并后的模型')
    if (/qwen/i.test(name)) {
      return { format: 'qwen3-asr', engine: 'qwen3-asr', name, languages: ['zh', 'en', 'ja'], canTranslate: false, sizeMB: 1793 }
    }
    const format = /hf|openai/i.test(source.path ?? source.repo) ? 'whisper' : 'ct2'
    return { format, engine: 'faster-whisper', name, languages: ['zh', 'en', 'ja'], canTranslate: false, sizeMB: 1547 }
  }

  async addCustomModel(source: CustomModelSource, options: CustomModelOptions): Promise<ModelInfo> {
    const found = await this.inspectCustomModel(source)
    const existing = this.models.find((m) => m.imported && (source.path ? m.filePath === source.path : m.repo === source.repo))
    const ready = !!source.path && found.format !== 'whisper'
    const model: ModelInfo = {
      id: existing?.id ?? uid('custom-'),
      kind: 'asr',
      engine: found.engine,
      repo: source.repo ?? '',
      recommendedFor: [],
      sizeMB: found.sizeMB,
      vramMB: Math.round(found.sizeMB * 1.3 + 200),
      speed: 0,
      accuracy: 0,
      status: existing?.status ?? (ready ? 'installed' : 'available'),
      imported: true,
      filePath: source.path,
      ...options,
      name: options.name.trim() || found.name
    }
    this.models = existing ? this.models.map((m) => (m.id === model.id ? model : m)) : [...this.models, model]
    this.emit({ type: 'model', model })
    await this.downloadModel(model.id)
    return clone(this.models.find((m) => m.id === model.id)!)
  }

  /** 演示：地址含 bad 的当作连不上，模型名含 transcribe 的当作没有时间戳 */
  async testRemoteService(service: { baseUrl: string; model: string }): Promise<{ timestamps: boolean }> {
    if (!/^https?:\/\/./.test(service.baseUrl.trim())) {
      throw new Error('接口地址要以 http:// 或 https:// 开头，例如 http://127.0.0.1:8000/v1')
    }
    await new Promise((r) => setTimeout(r, 300))
    if (/bad/.test(service.baseUrl)) throw new Error(`无法连接语音识别服务（${service.baseUrl}）：连接被拒绝`)
    return { timestamps: !/transcribe/.test(service.model) }
  }

  async addRemoteService(service: RemoteServiceOptions): Promise<ModelInfo> {
    const baseUrl = service.baseUrl.trim().replace(/\/+$/, '')
    const existing = this.models.find((m) => m.remote?.baseUrl === baseUrl && m.remote?.model === service.model.trim())
    const model: ModelInfo = {
      id: existing?.id ?? uid('custom-'),
      kind: 'asr',
      name: service.name.trim() || service.model.trim(),
      engine: 'openai-api',
      repo: '',
      languages: service.languages,
      recommendedFor: [],
      sizeMB: 0,
      vramMB: 0,
      speed: 0,
      accuracy: 0,
      status: 'installed',
      imported: true,
      remote: { baseUrl, model: service.model.trim(), livePartials: service.livePartials }
    }
    this.models = existing ? this.models.map((m) => (m.id === model.id ? model : m)) : [...this.models, model]
    this.emit({ type: 'model', model })
    return clone(model)
  }

  async importGguf(path: string): Promise<ModelInfo> {
    if (!/\.gguf$/i.test(path)) throw new Error('只能导入 .gguf 文件')
    const existing = this.models.find((m) => m.imported && m.filePath === path)
    if (existing) return clone(existing)
    const file = path.split(/[\\/]/).pop() ?? path
    const stem = file.replace(/\.gguf$/i, '')
    // 文件名末尾的量化标记，如 Q4_K_M / IQ4_XS / F16
    const quantMatch = /[-_.]((?:I?Q\d[A-Z0-9_]*)|F16|BF16|F32)$/i.exec(stem)
    const model: ModelInfo = {
      id: uid('gguf-'),
      kind: 'llm',
      name: quantMatch ? stem.slice(0, quantMatch.index) : stem,
      engine: 'llama.cpp',
      repo: '',
      languages: ['zh', 'en', 'ja'],
      recommendedFor: [],
      sizeMB: 2048,
      vramMB: 2600,
      speed: 3,
      accuracy: 3,
      status: 'installed',
      profile: /index[-_ ]?translate/i.test(file) ? 'index-translate' : 'generic',
      quant: quantMatch?.[1].toUpperCase(),
      imported: true,
      filePath: path
    }
    this.models.push(model)
    this.emit({ type: 'model', model })
    return clone(model)
  }

  // ---------- tasks ----------

  async listTasks(): Promise<Task[]> {
    return [...this.tasks.values()].map(clone)
  }

  async createTasks(inputs: NewTaskInput[], options: TranscriptionOptions, translator?: TranslatorConfig): Promise<Task[]> {
    const created = inputs.map<Task>((input) => ({
      id: uid('t'),
      filePath: input.filePath,
      fileName: input.fileName,
      media: { kind: input.kind, duration: input.duration },
      status: 'queued',
      progress: 0,
      options: clone(options),
      translator: translator && clone(translator),
      segments: [],
      createdAt: Date.now()
    }))
    for (const t of created) {
      this.tasks.set(t.id, t)
      this.emitTask(t)
    }
    this.pump()
    return created.map(clone)
  }

  /** One task at a time, like a single-GPU backend. */
  private pump(): void {
    if ([...this.tasks.values()].some((t) => ['preparing', 'transcribing', 'aligning'].includes(t.status))) return
    const next = [...this.tasks.values()].find((t) => t.status === 'queued')
    if (next) this.run(next)
  }

  private run(task: Task): void {
    const lang: Lang = task.options.language === 'auto' ? guessLanguage(task.fileName) : task.options.language
    const model =
      task.options.modelId === 'auto'
        ? recommendedModel(lang, this.models)
        : this.models.find((m) => m.id === task.options.modelId)
    const duration = task.media.duration ?? 180
    const all = fakeSegments(duration, lang)
    const align = model?.engine === 'qwen3-asr' && task.options.wordTimestamps
    // Simulated wall time: ~40x realtime, clamped to 5–16 s so the demo stays snappy.
    const wall = Math.min(16, Math.max(5, duration / 40))
    const started = performance.now()

    Object.assign(task, {
      status: 'preparing',
      progress: 0,
      error: undefined,
      segments: [],
      resolvedModelId: model?.id,
      detectedLanguage: undefined,
      finishedAt: undefined
    } satisfies Partial<Task>)
    this.emitTask(task)

    const timer = setInterval(() => {
      const elapsed = (performance.now() - started) / 1000
      const p = Math.min(1, elapsed / wall)
      const asrEnd = align ? 0.88 : 1
      if (p < 0.06) {
        task.status = 'preparing'
      } else if (p < asrEnd) {
        task.status = 'transcribing'
        task.detectedLanguage = lang
        const covered = ((p - 0.06) / (asrEnd - 0.06)) * duration
        task.segments = all.filter((s) => s.end <= covered).map((s) => (align ? { ...s, words: undefined } : s))
      } else {
        task.status = 'aligning'
        task.segments = all
      }
      task.progress = p
      task.speed = duration / Math.max(1, wall)

      if (p >= 1) {
        clearInterval(timer)
        this.timers.delete(task.id)
        if (task.cancelRequested) {
          // 最后一块处理期间点了取消：与后端一致，按取消处理
          if (!this.restoreSnapshot(task, 'cancelled')) {
            Object.assign(task, { status: 'cancelled', segments: [], cancelRequested: undefined })
          }
        } else if (task.fileName.toLowerCase().includes('fail')) {
          const error = 'CUDA out of memory (simulated)'
          if (!this.restoreSnapshot(task, 'failed', error)) {
            Object.assign(task, { status: 'failed', error, segments: [] })
          }
        } else {
          this.snapshots.delete(task.id)
          Object.assign(task, { status: 'done', progress: 1, segments: all, finishedAt: Date.now() })
        }
        this.emitTask(task)
        this.autoTranslate(task)
        this.pump()
        return
      }
      this.emitTask(task)
    }, 250)
    this.timers.set(task.id, timer)
  }

  async cancelTask(id: string): Promise<void> {
    const task = this.tasks.get(id)
    if (!task || !['queued', 'preparing', 'transcribing', 'aligning'].includes(task.status)) return
    if (task.status === 'queued') return this.stopNow(task)
    // 处理中：先标记“正在取消”，约 1 秒后停下（模拟后端等当前推理块跑完）
    if (task.cancelRequested) return
    task.cancelRequested = true
    this.emitTask(task)
    setTimeout(() => {
      if (['preparing', 'transcribing', 'aligning'].includes(task.status)) this.stopNow(task)
    }, 1000)
  }

  /** 有快照时恢复重新转写前的结果；返回 false 表示没有内容可恢复，按普通失败 / 取消处理 */
  private restoreSnapshot(task: Task, reason: 'cancelled' | 'failed', error?: string): boolean {
    const snapshot = this.snapshots.get(task.id)
    if (!snapshot) return false
    const { options, translator } = task
    Object.assign(task, {
      ...clone(snapshot),
      // 失败时保留这次的设置：“重试”重做的是刚才失败的操作
      ...(reason === 'failed' && { options, translator }),
      status: 'done',
      progress: 1,
      speed: undefined,
      error: undefined,
      cancelRequested: undefined,
      restored: { reason, ...(error ? { error } : {}) }
    } satisfies Partial<Task>)
    this.snapshots.delete(task.id)
    return true
  }

  private stopNow(task: Task): void {
    clearInterval(this.timers.get(task.id))
    this.timers.delete(task.id)
    if (!this.restoreSnapshot(task, 'cancelled')) {
      Object.assign(task, { status: 'cancelled', segments: [], cancelRequested: undefined } satisfies Partial<Task>)
    }
    this.emitTask(task)
    this.pump()
  }

  async retryTask(id: string, options?: TranscriptionOptions, translator?: TranslatorConfig): Promise<void> {
    const task = this.tasks.get(id)
    if (!task) return
    if (['preparing', 'transcribing', 'aligning'].includes(task.status)) throw new Error('任务正在处理，请先取消再重新转写')
    const previous = { options: task.options, translator: task.translator }
    if (options) task.options = clone(options)
    if (translator) task.translator = clone(translator)
    if (task.status === 'queued') {
      // 已经在排队时只更新设置：重新转写前的快照不能在这里被空字幕覆盖
      this.emitTask(task)
      return
    }
    this.stopTranslation(id)
    if (task.segments.length) {
      // 重新转写一旦开始就会清空任务上的结果；译文可能经过人工修改，先完整留作快照
      const translation: Task['translation'] =
        task.translation?.status === 'running' ? { ...task.translation, status: 'cancelled' } : task.translation
      this.snapshots.set(
        id,
        clone({
          segments: task.segments,
          translation,
          detectedLanguage: task.detectedLanguage,
          resolvedModelId: task.resolvedModelId,
          finishedAt: task.finishedAt,
          ...previous
        })
      )
    } else {
      this.snapshots.delete(id)
    }
    Object.assign(task, {
      status: 'queued',
      progress: 0,
      error: undefined,
      cancelRequested: undefined,
      segments: [],
      translation: undefined,
      detectedLanguage: undefined,
      finishedAt: undefined,
      restored: undefined
    } satisfies Partial<Task>)
    this.emitTask(task)
    this.pump()
  }

  async renameTask(id: string, fileName: string): Promise<void> {
    const task = this.tasks.get(id)
    const name = fileName.trim()
    if (!task) return
    if (!name) throw new Error('名称不能为空')
    task.fileName = name
    this.emitTask(task)
  }

  async translateTask(id: string, { target }: TranslateTaskInput): Promise<void> {
    const task = this.tasks.get(id)
    if (!task || task.status !== 'done' || !task.segments.length) throw new Error('只有转写完成的任务可以翻译')
    if (task.translation?.status === 'running') throw new Error('该任务正在翻译')
    const source = task.detectedLanguage ?? 'zh'
    task.segments = task.segments.map((s) => ({ ...s, translation: undefined }))
    task.translation = { status: 'running', target, progress: 0 }
    task.restored = undefined
    this.emitTask(task)
    // 约 6 秒翻译完；文件名含 fail-translate 时在一半处模拟失败
    const total = task.segments.length
    const perTick = Math.max(1, Math.ceil(total / 24))
    const failAt = task.fileName.toLowerCase().includes('fail-translate') ? Math.floor(total / 2) : -1
    let i = 0
    const timer = setInterval(() => {
      for (let k = 0; k < perTick && i < total && i !== failAt; k++, i++) {
        const s = task.segments[i]
        task.segments[i] = { ...s, translation: fakeTranslate(s.text, source, target) }
      }
      if (i === failAt) {
        task.translation = { status: 'failed', target, progress: i / total, error: '无法连接翻译服务（模拟）' }
      } else {
        task.translation = { status: i >= total ? 'done' : 'running', target, progress: i / total }
      }
      if (task.translation.status !== 'running') this.stopTranslation(id)
      this.emitTask(task)
    }, 250)
    this.translationTimers.set(id, timer)
  }

  /** 与后端一致：转写完成后按 options.translateTo 自动翻译（原文已是目标语言、Whisper 已直接输出英文时跳过） */
  private autoTranslate(task: Task): void {
    const target = task.options.translateTo
    const model = this.models.find((m) => m.id === task.resolvedModelId)
    const directEnglish = task.options.task === 'translate' && supportsTranslate(model)
    // 恢复出来的内容不是本次成功转写的结果，失败 / 取消后不能又触发自动翻译
    if (task.status !== 'done' || task.restored || !target || directEnglish || target === task.detectedLanguage || !task.segments.length) return
    void this.translateTask(task.id, { target, translator: task.translator ?? { engine: 'builtin' } })
  }

  async cancelTranslation(id: string): Promise<void> {
    const task = this.tasks.get(id)
    if (!task?.translation || task.translation.status !== 'running') return
    this.stopTranslation(id)
    task.translation = { ...task.translation, status: 'cancelled' }
    this.emitTask(task)
  }

  private stopTranslation(id: string): void {
    clearInterval(this.translationTimers.get(id))
    this.translationTimers.delete(id)
  }

  async removeTask(id: string): Promise<void> {
    const task = this.tasks.get(id)
    if (task && ['queued', 'preparing', 'transcribing', 'aligning'].includes(task.status)) this.stopNow(task)
    this.stopTranslation(id)
    this.snapshots.delete(id)
    this.tasks.delete(id)
    this.emit({ type: 'task-removed', id })
    this.pump()
  }

  async saveSegments(id: string, segments: Segment[]): Promise<void> {
    const task = this.tasks.get(id)
    if (task?.translation?.status === 'running') throw new Error('正在翻译，请等翻译完成或取消翻译后再编辑')
    if (!task) return
    task.segments = clone(segments)
    task.restored = undefined // 与后端一致：不推送，以免覆盖界面上正在进行的编辑
  }

  async importLiveSession(input: ImportLiveInput): Promise<Task> {
    const languages = input.segments.map((s) => s.language).filter(Boolean)
    const task: Task = {
      id: uid('t'),
      filePath: input.filePath ?? '',
      fileName: input.fileName,
      media: { kind: 'audio', duration: input.duration },
      status: 'done',
      progress: 1,
      options: {
        modelId: 'auto',
        language: input.language ?? 'auto',
        task: 'transcribe',
        wordTimestamps: false,
        vad: true,
        prompt: ''
      },
      detectedLanguage: languages[0],
      segments: input.segments.map((s) => ({
        id: s.id,
        start: s.start,
        end: s.end,
        text: s.text,
        translation: s.translation
      })),
      createdAt: Date.now(),
      finishedAt: Date.now()
    }
    this.tasks.set(task.id, task)
    this.emitTask(task)
    return clone(task)
  }

  async syncSecrets(): Promise<void> {}

  /** 演示模式只用前端内置的格式 */
  async listMediaFormats(): Promise<[]> {
    return []
  }

  // 演示：手动下载只模拟“校验通过 / 导入成功”
  async manualInfo(modelId: string): Promise<ManualEntry[]> {
    const m = this.models.find((x) => x.id === modelId)
    if (!m) return []
    return [
      {
        id: m.id,
        name: m.name,
        repo: m.repo,
        pageUrl: `https://huggingface.co/${m.repo}/tree/main`,
        mirrorUrl: `https://hf-mirror.com/${m.repo}/tree/main`,
        // 演示：Qwen 与 Index-Translate 在魔搭上有同名仓库（真实后端以目录中的 modelscope_repo 为准）
        modelscopeUrl: /^(Qwen|IndexTeam)\//.test(m.repo) ? `https://www.modelscope.cn/models/${m.repo}/files` : null,
        dir: `data/models/${m.id}`,
        requiredFiles: ['config.json'],
        installed: m.status === 'installed',
        sizeMB: m.sizeMB
      }
    ]
  }

  async verifyModel(modelId: string): Promise<ModelInfo> {
    this.updateModel(modelId, { status: 'installed' })
    return clone(this.models.find((m) => m.id === modelId)!)
  }

  async importModel(modelId: string): Promise<ModelInfo> {
    return this.verifyModel(modelId)
  }

  async startLive(config: LiveConfig, onEvent: (e: LiveEvent) => void): Promise<LiveSession> {
    return new MockLiveSession(config, onEvent)
  }
}
