import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveConfig, LiveEvent } from '@shared/realtime'

/** 假 WebSocket：记录地址与子协议，由测试触发消息与断开 */
class FakeSocket {
  static readonly OPEN = 1
  static all: FakeSocket[] = []
  readyState = 1
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((m: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(
    readonly url: string,
    readonly protocols?: string[]
  ) {
    FakeSocket.all.push(this)
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.readyState = 3
    this.onclose?.()
  }
  emit(e: LiveEvent | { type: 'ready' }): void {
    this.onmessage?.({ data: JSON.stringify(e) })
  }
}
vi.stubGlobal('WebSocket', FakeSocket)
const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('[]'))
vi.stubGlobal('fetch', fetchMock)

const { HttpApi, probeBackend } = await import('../http')
const health = { status: 'ok', version: '', device: '', loadedModels: [], engines: {} }
const BASE = 'http://127.0.0.1:8765'

beforeEach(() => {
  FakeSocket.all = []
  fetchMock.mockClear()
})

describe('access token', () => {
  it('is sent as a header for REST and as a subprotocol for WebSocket, never in the url', async () => {
    const api = new HttpApi(BASE, health, 'abc123')
    await api.listTasks()
    await probeBackend(BASE, 1000, 'abc123')
    for (const [url, init] of fetchMock.mock.calls) {
      expect(init?.headers).toMatchObject({ 'X-Audioer-Token': 'abc123' })
      expect(url).not.toContain('abc123')
    }
    void api.startLive({} as LiveConfig, () => {}).catch(() => {})
    expect(FakeSocket.all.map((s) => s.protocols)).toEqual([
      ['audioer', 'abc123'],
      ['audioer', 'abc123']
    ])
    expect(FakeSocket.all.every((s) => !s.url.includes('abc123'))).toBe(true)
  })

  it('is omitted when there is none', async () => {
    const api = new HttpApi(BASE, health)
    await api.listTasks()
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({})
    expect(FakeSocket.all[0].protocols).toEqual([])
  })
})

describe('events connection', () => {
  it('notifies after a reconnect, but not on the first successful connection', async () => {
    vi.useFakeTimers()
    const api = new HttpApi(BASE, health)
    try {
      const listener = vi.fn()
      const off = api.onReconnected(listener)
      FakeSocket.all[0].onopen?.()
      expect(listener).not.toHaveBeenCalled()

      FakeSocket.all[0].close()
      await vi.advanceTimersByTimeAsync(1000)
      expect(FakeSocket.all).toHaveLength(2)
      FakeSocket.all[1].onopen?.()
      expect(listener).toHaveBeenCalledOnce()

      off()
      FakeSocket.all[1].close()
      await vi.advanceTimersByTimeAsync(1000)
      FakeSocket.all[2].onopen?.()
      expect(listener).toHaveBeenCalledOnce()
    } finally {
      api.dispose()
      vi.useRealTimers()
    }
  })
})

describe('live session connection', () => {
  async function open(): Promise<{ ws: FakeSocket; events: LiveEvent[]; session: { stop(): Promise<void> } }> {
    const api = new HttpApi(BASE, health)
    const events: LiveEvent[] = []
    const starting = api.startLive({} as LiveConfig, (e) => events.push(e))
    const ws = FakeSocket.all[1]
    ws.emit({ type: 'ready' })
    return { ws, events, session: await starting }
  }

  it('reports a lost connection as error + ended', async () => {
    const { ws, events, session } = await open()
    ws.close()
    expect(events.map((e) => e.type)).toEqual(['error', 'ended'])
    await session.stop() // 不再等待后端的 ended
  })

  it('keeps waiting after stop while results still arrive, and gives up after 20 quiet seconds', async () => {
    vi.useFakeTimers()
    try {
      const { ws, events, session } = await open()
      let stopped = false
      const stopping = session.stop().then(() => (stopped = true))
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(15_000)
        ws.emit({ type: 'stats', latencyMs: 1 })
      }
      expect(stopped).toBe(false) // 已过 45 秒，但结果仍在陆续到达
      await vi.advanceTimersByTimeAsync(20_100)
      await stopping
      expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('20 秒') })
      expect(events.filter((e) => e.type === 'error')).toHaveLength(1) // 随后主动断开，不再当作断线
      expect(ws.readyState).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a connection lost after stop but before the remaining results arrived', async () => {
    const { ws, events, session } = await open()
    const stopping = session.stop()
    ws.close() // 后端在识别最后几句时退出
    await stopping
    expect(events.map((e) => e.type)).toEqual(['error', 'ended'])
  })

  it('does not report closing after a normal stop', async () => {
    const { ws, events, session } = await open()
    const stopping = session.stop()
    ws.emit({ type: 'ended' })
    await stopping
    expect(ws.readyState).toBe(3)
    expect(events.map((e) => e.type)).toEqual(['ended'])
  })
})
