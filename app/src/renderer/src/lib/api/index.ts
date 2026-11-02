import { useSettings } from '@/store/settings'
import { HttpApi, probeBackend } from './http'
import { MockApi } from './mock'
import type { AudioerApi } from './types'

export type { AudioerApi, ImportLiveInput, LiveSession, NewTaskInput } from './types'
export type { BackendHealth } from './http'

/**
 * 启动时探测设置中的后端地址：在线则使用真实后端，否则退回演示模式（MockApi）。
 * 更换地址或后端上线后，在设置页点“重新连接”即可（会重新加载窗口）。
 */
async function createApi(): Promise<AudioerApi> {
  const baseUrl = useSettings.getState().backendUrl.replace(/\/+$/, '')
  const health = await probeBackend(baseUrl)
  if (!health) return new MockApi()
  const api = new HttpApi(baseUrl, health)
  void api.syncSecrets()
  return api
}

export const api: AudioerApi = await createApi()
