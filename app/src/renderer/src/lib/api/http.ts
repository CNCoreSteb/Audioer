import type { ApiEvent, CustomModelInfo, CustomModelOptions, CustomModelSource, LlmServerConfig, LlmState, ModelInfo, RemoteServiceOptions, Segment, Task, TranscriptionOptions } from '@shared/types'
import type { LiveConfig, LiveEvent, LiveTranslationSettings, TranslatorConfig } from '@shared/realtime'
import type { MediaKind } from '@shared/media'
import { resolveSources } from '@shared/download'
import { useSettings } from '@/store/settings'
import type { AudioerApi, ImportLiveInput, LiveSession, ManualEntry, NewTaskInput, TranslateTaskInput } from './types'

/** /v1/health 的返回内容（设置页展示用） */
export interface BackendHealth {
  status: string
  version: string
  device: string
  gpu?: { name: string; vramFreeMB: number; vramTotalMB: number }
  loadedModels: string[]
  engines: Record<string, string>
}

/** 访问令牌的传递方式，与后端 net.py 一致：HTTP 用请求头，WebSocket 不能自定义请求头，改用子协议 */
const TOKEN_HEADER = 'X-Audioer-Token'
const authHeaders = (token?: string): Record<string, string> => (token ? { [TOKEN_HEADER]: token } : {})
const wsProtocols = (token?: string): string[] => (token ? ['audioer', token] : [])

/** 后端接口错误。消息保持简短（会直接显示在界面上）；请求信息写入堆栈，异常详情里可以看到。 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly request?: { method: string; path: string; status?: number }
  ) {
    super(message)
    this.name = 'ApiError'
    if (request && this.stack) {
      const [first, ...rest] = this.stack.split('\n')
      const status = request.status !== undefined ? ` → HTTP ${request.status}` : ''
      this.stack = [first, `    请求：${request.method} ${request.path}${status}`, ...rest].join('\n')
    }
  }
}

/**
 * 真实后端（FastAPI）实现。REST 负责增删改查，/v1/events WebSocket 推送任务与下载进度，
 * /v1/realtime WebSocket 承载实时转写会话。
 */
export class HttpApi implements AudioerApi {
  readonly mode = 'http' as const
  private listeners = new Set<(e: ApiEvent) => void>()
  private reconnectListeners = new Set<() => void>()
  private reconnectDelay = 1000
  private eventsConnected = false
  private closed = false

  constructor(
    readonly baseUrl: string,
    public health: BackendHealth,
    /** 主进程给出的访问令牌；浏览器调试（手动启动的后端放行该页面）时没有 */
    public token?: string
  ) {
    this.connectEvents()
  }

  private get wsBase(): string {
    return this.baseUrl.replace(/^http/, 'ws')
  }

  // ------------------------------------------------------------ 事件推送

  private events: WebSocket | null = null

  dispose(): void {
    this.closed = true
    this.events?.close()
  }

  private connectEvents(): void {
    if (this.closed) return
    const ws = new WebSocket(`${this.wsBase}/v1/events`, wsProtocols(this.token))
    this.events = ws
    ws.onopen = () => {
      this.reconnectDelay = 1000
      // 服务端不会补发断线期间的事件：重连成功后由上层重新拉取列表；第一次连上时本来就同步
      if (this.eventsConnected) for (const l of this.reconnectListeners) l()
      this.eventsConnected = true
    }
    ws.onmessage = (msg) => {
      const event = JSON.parse(msg.data as string) as ApiEvent
      for (const l of this.listeners) l(event)
    }
    ws.onclose = () => {
      // 后端重启时自动重连（指数退避，最长 10 秒）
      setTimeout(() => this.connectEvents(), this.reconnectDelay)
      this.reconnectDelay = Math.min(10_000, this.reconnectDelay * 2)
    }
  }

  subscribe(listener: (event: ApiEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onReconnected(listener: () => void): () => void {
    this.reconnectListeners.add(listener)
    return () => this.reconnectListeners.delete(listener)
  }

  // ------------------------------------------------------------ REST

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        headers: { ...authHeaders(this.token), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    } catch {
      throw new ApiError('无法连接后端服务', { method, path })
    }
    if (!res.ok) {
      // FastAPI 的错误格式为 {detail: string | 校验错误数组}；后端未处理的异常也会带上类型与消息
      let detail = `后端返回 ${res.status} ${res.statusText}`.trim()
      try {
        const data = (await res.json()) as { detail?: unknown }
        if (data.detail !== undefined) detail = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail)
      } catch {
        /* 非 JSON 响应，使用状态码描述 */
      }
      throw new ApiError(detail, { method, path, status: res.status })
    }
    if (res.status === 204 || res.status === 202) return undefined as T
    return (await res.json()) as T
  }

  async listMediaFormats(): Promise<Array<{ ext: string; kind: MediaKind }>> {
    const res = await this.request<{ formats: Array<{ ext: string; kind: MediaKind }> }>('GET', '/v1/media/formats')
    return res.formats
  }

  listModels(): Promise<ModelInfo[]> {
    return this.request('GET', '/v1/models')
  }

  /**
   * 按全局下载源解析：模型源、翻译模型顺带安装推理程序时用的 GitHub 代理，
   * 以及模型依赖的运行组件（如 Qwen3-ASR）尚未安装时用的 PyPI 索引
   */
  private downloadQuery(): URLSearchParams {
    const { download, downloadThreads } = useSettings.getState()
    const src = resolveSources(download)
    const query = new URLSearchParams({ source: src.model, threads: String(downloadThreads), pypi: src.pypi })
    if (src.githubProxy) query.set('github_proxy', src.githubProxy)
    return query
  }

  async downloadModel(id: string): Promise<void> {
    await this.request('POST', `/v1/models/${encodeURIComponent(id)}/download?${this.downloadQuery()}`)
  }

  inspectCustomModel(source: CustomModelSource): Promise<CustomModelInfo> {
    return this.request('POST', `/v1/models/custom/inspect?source=${this.downloadQuery().get('source')}`, source)
  }

  addCustomModel(source: CustomModelSource, options: CustomModelOptions): Promise<ModelInfo> {
    return this.request('POST', `/v1/models/custom?${this.downloadQuery()}`, { ...source, ...options })
  }

  testRemoteService(service: { baseUrl: string; model: string; apiKey?: string }): Promise<{ timestamps: boolean }> {
    return this.request('POST', '/v1/models/remote/test', service)
  }

  addRemoteService(service: RemoteServiceOptions): Promise<ModelInfo> {
    return this.request('POST', '/v1/models/remote', service)
  }

  async cancelDownload(id: string): Promise<void> {
    await this.request('POST', `/v1/models/${encodeURIComponent(id)}/cancel`)
  }

  async deleteModel(id: string): Promise<void> {
    await this.request('DELETE', `/v1/models/${encodeURIComponent(id)}`)
  }

  listTasks(): Promise<Task[]> {
    return this.request('GET', '/v1/tasks')
  }

  createTasks(inputs: NewTaskInput[], options: TranscriptionOptions, translator?: TranslatorConfig): Promise<Task[]> {
    return this.request('POST', '/v1/tasks', { inputs, options, translator })
  }

  async cancelTask(id: string): Promise<void> {
    await this.request('POST', `/v1/tasks/${id}/cancel`)
  }

  async retryTask(id: string, options?: TranscriptionOptions, translator?: TranslatorConfig): Promise<void> {
    await this.request('POST', `/v1/tasks/${id}/retry`, options || translator ? { options, translator } : undefined)
  }

  async renameTask(id: string, fileName: string): Promise<void> {
    await this.request('PATCH', `/v1/tasks/${id}`, { fileName })
  }

  async removeTask(id: string): Promise<void> {
    await this.request('DELETE', `/v1/tasks/${id}`)
  }

  async saveSegments(id: string, segments: Segment[]): Promise<void> {
    await this.request('PUT', `/v1/tasks/${id}/segments`, segments)
  }

  async translateTask(id: string, input: TranslateTaskInput): Promise<void> {
    await this.request('POST', `/v1/tasks/${id}/translate`, input)
  }

  async cancelTranslation(id: string): Promise<void> {
    await this.request('POST', `/v1/tasks/${id}/translate/cancel`)
  }

  importLiveSession(input: ImportLiveInput): Promise<Task> {
    return this.request('POST', '/v1/tasks/import', input)
  }

  async manualInfo(modelId: string): Promise<ManualEntry[]> {
    const res = await this.request<{ entries: ManualEntry[] }>('GET', `/v1/models/${encodeURIComponent(modelId)}/manual`)
    return res.entries
  }

  verifyModel(modelId: string): Promise<ModelInfo> {
    return this.request('POST', `/v1/models/${encodeURIComponent(modelId)}/verify`)
  }

  importModel(modelId: string, entryId: string, path: string): Promise<ModelInfo> {
    return this.request('POST', `/v1/models/${encodeURIComponent(modelId)}/import`, { entryId, path })
  }

  // ------------------------------------------------------------ 内置推理服务

  importGguf(path: string): Promise<ModelInfo> {
    return this.request('POST', '/v1/models/import-gguf', { path })
  }

  getLlmState(): Promise<LlmState> {
    return this.request('GET', '/v1/llm')
  }

  async installLlmRuntime(): Promise<void> {
    const proxy = resolveSources(useSettings.getState().download).githubProxy
    await this.request('POST', `/v1/llm/runtime/install${proxy ? `?github_proxy=${encodeURIComponent(proxy)}` : ''}`)
  }

  async cancelLlmRuntime(): Promise<void> {
    await this.request('POST', '/v1/llm/runtime/cancel')
  }

  async removeLlmRuntime(): Promise<void> {
    await this.request('DELETE', '/v1/llm/runtime')
  }

  async startLlmServer(modelId: string): Promise<void> {
    await this.request('POST', '/v1/llm/server/start', { modelId })
  }

  async stopLlmServer(): Promise<void> {
    await this.request('POST', '/v1/llm/server/stop')
  }

  updateLlmConfig(patch: Partial<LlmServerConfig>): Promise<LlmState> {
    return this.request('PUT', '/v1/llm/server/config', patch)
  }

  async syncSecrets(): Promise<void> {
    // 由主进程读取加密存储的密钥并直接发给后端，渲染进程拿不到明文
    await window.audioer?.pushSecretsToBackend(this.baseUrl)
  }

  // ------------------------------------------------------------ 实时会话

  startLive(config: LiveConfig, onEvent: (e: LiveEvent) => void): Promise<LiveSession> {
    return WsLiveSession.open(`${this.wsBase}/v1/realtime`, wsProtocols(this.token), config, onEvent)
  }
}

/** 停止实时转写后，超过这么久没有收到新的结果就不再等待（还有结果陆续到达时一直等到全部完成） */
const STOP_TIMEOUT = 20_000

/** 一次实时会话对应一条 WebSocket 连接。 */
class WsLiveSession implements LiveSession {
  private ended: Promise<void>
  private resolveEnded!: () => void
  /** 已经有了结论：后端已发完 ended，或已通知过断线 / 超时；此后连接关闭不再通知。
   *  只请求了停止还不算：这时断开说明最后几句没有识别出来，界面要据此保留录音 */
  private finishing = false
  /** 最近一次收到消息的时刻 */
  private lastMessage = 0

  private constructor(
    private readonly ws: WebSocket,
    private readonly onEvent: (e: LiveEvent) => void
  ) {
    this.ended = new Promise((r) => (this.resolveEnded = r))
  }

  static open(url: string, protocols: string[], config: LiveConfig, onEvent: (e: LiveEvent) => void): Promise<WsLiveSession> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, protocols)
      ws.binaryType = 'arraybuffer'
      const session = new WsLiveSession(ws, onEvent)
      let ready = false

      ws.onopen = () => ws.send(JSON.stringify({ type: 'start', config }))
      ws.onmessage = (msg) => {
        session.lastMessage = Date.now()
        const event = JSON.parse(msg.data as string) as LiveEvent
        if (!ready) {
          // 模型加载完成前的错误（如没有可用模型）直接让 start 失败
          if (event.type === 'ready') {
            ready = true
            resolve(session)
          } else if (event.type === 'error') {
            reject(new ApiError(event.message))
            ws.close()
          }
          return
        }
        if (event.type === 'ended') {
          session.finishing = true
          session.resolveEnded()
        }
        onEvent(event)
      }
      ws.onerror = () => {
        if (!ready) reject(new ApiError('无法连接实时转写服务'))
      }
      ws.onclose = () => {
        if (!ready) reject(new ApiError('实时转写连接已关闭'))
        else {
          session.resolveEnded()
          // 后端退出或连接中断：通知界面结束会话，否则会一直显示“正在转写”，而说的话都没有被识别
          if (!session.finishing) {
            session.finishing = true
            onEvent({ type: 'error', message: '与后端的连接已断开，转写已停止，已有内容仍可保存' })
            onEvent({ type: 'ended' })
          }
        }
      }
    })
  }

  sendAudio(pcm: Int16Array): void {
    // 采集端的 Int16Array 总是基于普通 ArrayBuffer（来自 AudioWorklet 的转移）
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(pcm as Int16Array<ArrayBuffer>)
  }

  updateTranslation(settings: LiveTranslationSettings): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'update-translation', ...settings }))
  }

  async stop(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'stop' }))
    // 等后端把剩余的定稿与翻译发完（外部服务较慢时可能积压了几句）；一直没有新的结果则直接断开
    this.lastMessage = Date.now()
    const timedOut = await Promise.race([
      this.ended.then(() => false),
      new Promise<boolean>((resolve) => {
        const check = (): void => {
          const rest = this.lastMessage + STOP_TIMEOUT - Date.now()
          if (rest <= 0) resolve(true)
          else setTimeout(check, rest)
        }
        check()
      })
    ])
    if (timedOut) {
      this.finishing = true
      this.onEvent({ type: 'error', message: `超过 ${STOP_TIMEOUT / 1000} 秒没有新的识别结果，最后几句可能没有识别出来` })
    }
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close()
  }
}

/** 探测后端是否在线；在线返回健康信息。 */
export async function probeBackend(baseUrl: string, timeoutMs = 1500, token?: string): Promise<BackendHealth | null> {
  try {
    const res = await fetch(`${baseUrl}/v1/health`, { signal: AbortSignal.timeout(timeoutMs), headers: authHeaders(token) })
    return res.ok ? ((await res.json()) as BackendHealth) : null
  } catch {
    return null
  }
}
