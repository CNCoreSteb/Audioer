import type { ApiEvent, CustomModelInfo, LlmState, ModelInfo, Task } from '@shared/types'
import type { LiveSession } from './types'
import { MODEL_CATALOG } from '../models'
import { ApiError } from './http'
import type { AudioerApi, ManualEntry } from './types'

/**
 * 桌面版在托管后端就绪前使用：列表为空、操作统一报“后端尚未就绪”，避免把演示数据混入真实使用。
 */
export class OfflineApi implements AudioerApi {
  readonly mode = 'offline' as const

  async listModels(): Promise<ModelInfo[]> {
    return MODEL_CATALOG.map((m) => ({ ...m, status: 'available' as const }))
  }
  async listTasks(): Promise<Task[]> {
    return []
  }
  subscribe(_listener: (event: ApiEvent) => void): () => void {
    return () => {}
  }
  async syncSecrets(): Promise<void> {}
  async listMediaFormats(): Promise<[]> {
    return []
  }

  downloadModel(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  cancelDownload(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  deleteModel(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  createTasks(): Promise<Task[]> {
    return Promise.reject(this.wrap())
  }
  cancelTask(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  retryTask(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  renameTask(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  translateTask(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  cancelTranslation(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  removeTask(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  saveSegments(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  importLiveSession(): Promise<Task> {
    return Promise.reject(this.wrap())
  }
  startLive(): Promise<LiveSession> {
    return Promise.reject(this.wrap())
  }
  manualInfo(): Promise<ManualEntry[]> {
    return Promise.reject(this.wrap())
  }
  verifyModel(): Promise<ModelInfo> {
    return Promise.reject(this.wrap())
  }
  importModel(): Promise<ModelInfo> {
    return Promise.reject(this.wrap())
  }
  inspectCustomModel(): Promise<CustomModelInfo> {
    return Promise.reject(this.wrap())
  }
  addCustomModel(): Promise<ModelInfo> {
    return Promise.reject(this.wrap())
  }
  testRemoteService(): Promise<{ timestamps: boolean }> {
    return Promise.reject(this.wrap())
  }
  addRemoteService(): Promise<ModelInfo> {
    return Promise.reject(this.wrap())
  }
  importGguf(): Promise<ModelInfo> {
    return Promise.reject(this.wrap())
  }
  getLlmState(): Promise<LlmState> {
    return Promise.reject(this.wrap())
  }
  installLlmRuntime(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  cancelLlmRuntime(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  removeLlmRuntime(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  startLlmServer(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  stopLlmServer(): Promise<void> {
    return Promise.reject(this.wrap())
  }
  updateLlmConfig(): Promise<LlmState> {
    return Promise.reject(this.wrap())
  }

  private wrap(): Error {
    return new ApiError('后端尚未就绪，请稍候或在设置中查看后端状态')
  }
}
