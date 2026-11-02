import { create } from 'zustand'
import type { ModelInfo } from '@shared/types'

interface ModelsState {
  models: ModelInfo[]
  loaded: boolean
  setAll: (models: ModelInfo[]) => void
  upsert: (model: ModelInfo) => void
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
    }))
}))
