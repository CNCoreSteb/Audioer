import { isElectron } from '@/lib/platform'
import { useSettings } from '@/store/settings'
import { HttpApi, probeBackend } from './http'
import { MockApi } from './mock'
import { OfflineApi } from './offline'
import type { AudioerApi } from './types'

export type { AudioerApi, ImportLiveInput, LiveSession, ManualEntry, NewTaskInput } from './types'
export type { BackendHealth } from './http'
export { HttpApi } from './http'

/**
 * 当前使用的后端实现可在运行时切换：
 * - 桌面版：先用 OfflineApi，主进程报告托管后端就绪后切换为 HttpApi（见 store/backend.ts）
 * - 浏览器调试（pnpm dev:web）：探测设置中的地址，在线用 HttpApi，否则用 MockApi 演示
 * 业务代码一律通过下面的 `api` 代理调用，始终指向当前实现。
 */
let impl: AudioerApi = window.audioer?.demo ? new MockApi() : isElectron ? new OfflineApi() : await browserApi()
const listeners = new Set<() => void>()

async function browserApi(): Promise<AudioerApi> {
  const baseUrl = useSettings.getState().backendUrl.replace(/\/+$/, '')
  const health = await probeBackend(baseUrl)
  return health ? new HttpApi(baseUrl, health) : new MockApi()
}

export const api: AudioerApi = new Proxy({} as AudioerApi, {
  get(_target, prop) {
    const value = Reflect.get(impl, prop)
    return typeof value === 'function' ? value.bind(impl) : value
  }
})

export function currentApi(): AudioerApi {
  return impl
}

/** 实现切换时通知（用于重新订阅事件、刷新列表）。 */
export function onApiChange(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

function setImpl(next: AudioerApi): void {
  const prev = impl
  impl = next
  prev.dispose?.()
  for (const cb of listeners) cb()
}

/** 连接到指定地址的后端（token 为主进程给出的访问令牌）；同一地址已连接时只刷新健康信息与令牌。 */
export async function connectBackend(baseUrl: string, token?: string): Promise<boolean> {
  const health = await probeBackend(baseUrl, 3000, token)
  if (!health) return false
  if (impl instanceof HttpApi && impl.baseUrl === baseUrl) {
    impl.health = health
    if (impl.token !== token) {
      // 令牌每次启动后端时更换：后端刚重启过，内存中的 API Key 要重新下发
      impl.token = token
      void impl.syncSecrets().catch(() => {})
    }
    return true
  }
  const next = new HttpApi(baseUrl, health, token)
  setImpl(next)
  void next.syncSecrets().catch(() => {})
  return true
}

export function goOffline(): void {
  if (!(impl instanceof OfflineApi)) setImpl(new OfflineApi())
}
