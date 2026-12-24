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

  it('does not report closing after a normal stop', async () => {
    const { ws, events, session } = await open()
    const stopping = session.stop()
    ws.emit({ type: 'ended' })
    await stopping
    expect(ws.readyState).toBe(3)
    expect(events.map((e) => e.type)).toEqual(['ended'])
  })
})
