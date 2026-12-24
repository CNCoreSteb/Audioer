import { useMemo } from 'react'
import { create } from 'zustand'
import type { ModelInfo } from '@shared/types'
import { useSettings } from './settings'

interface ModelsState {
  models: ModelInfo[]
  loaded: boolean
  setAll: (models: ModelInfo[]) => void
  upsert: (model: ModelInfo) => void
  /** 导入的模型被移除（精选模型删除后仍留在列表中，走 upsert） */
  remove: (id: string) => void
}

export const useModels = create<ModelsState>()((set) => ({
  models: [],
  loaded: false,
  setAll: (models) => set({ models, loaded: true }),
  upsert: (model) =>
    set((s) => ({
      models: s.models.some((m) => m.id === model.id)
        ? s.models.map((m) => (m.id === model.id ? model : m))
        : [...s.models, model]
    })),
  remove: (id) => set((s) => ({ models: s.models.filter((m) => m.id !== id) }))
}))

/** 用户自己添加的模型被移除：正在选用它的设置恢复为自动选择，否则下次转写会因找不到模型而失败 */
export function forgetModel(id: string): void {
  useModels.getState().remove(id)
  const { defaults, live, setDefaults, setLive } = useSettings.getState()
  if (defaults.modelId === id) setDefaults({ modelId: 'auto' })
  if (live.modelId === id) setLive({ modelId: 'auto' })
}

/**
 * 换了数据目录后，用户自己添加的模型可能不在新目录中：正在选用它们的设置恢复为自动选择。
 * 须在载入后端的完整列表之后调用。
 */
export function forgetMissingModels(): void {
  const known = new Set(useModels.getState().models.map((m) => m.id))
  const { defaults, live } = useSettings.getState()
  for (const id of new Set([defaults.modelId, live.modelId])) {
    if (id.startsWith('custom-') && !known.has(id)) forgetModel(id)
  }
}

/** 语音识别模型（排除翻译大模型）：转写 / 实时转写的模型选择只用这一类 */
export function useAsrModels(): ModelInfo[] {
  const models = useModels((s) => s.models)
  return useMemo(() => models.filter((m) => m.kind !== 'llm'), [models])
}
