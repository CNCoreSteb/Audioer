import { api } from './api'
import { remoteSecretKey } from './remote-asr'

/** 保存（null 为删除）外部语音识别服务的 API Key，并立即同步给后端 */
export async function saveRemoteKey(modelId: string, key: string | null): Promise<void> {
  await window.audioer?.secrets.set(remoteSecretKey(modelId), key)
  await api.syncSecrets()
}
