import { useMemo } from 'react'
import { create } from 'zustand'
import type { ModelInfo } from '@shared/types'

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

/** 语音识别模型（排除翻译大模型）：转写 / 实时转写的模型选择只用这一类 */
export function useAsrModels(): ModelInfo[] {
  const models = useModels((s) => s.models)
  return useMemo(() => models.filter((m) => m.kind !== 'llm'), [models])
}
