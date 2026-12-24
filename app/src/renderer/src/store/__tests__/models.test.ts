import { beforeEach, describe, expect, it } from 'vitest'
import type { ModelInfo } from '@shared/types'
import { MODEL_CATALOG } from '@/lib/models'
import { forgetMissingModels, forgetModel, useModels } from '../models'
import { useSettings } from '../settings'

const own: ModelInfo = { ...MODEL_CATALOG[0], id: 'custom-1', status: 'installed', imported: true }

describe('forgetModel', () => {
  beforeEach(() => {
    useModels.getState().setAll([own])
    useSettings.getState().setDefaults({ modelId: 'auto' })
    useSettings.getState().setLive({ modelId: 'auto' })
  })

  it('resets settings that used the removed model', () => {
    useSettings.getState().setDefaults({ modelId: own.id })
    useSettings.getState().setLive({ modelId: own.id })
    forgetModel(own.id)
    expect(useModels.getState().models).toEqual([])
    expect(useSettings.getState().defaults.modelId).toBe('auto')
    expect(useSettings.getState().live.modelId).toBe('auto')
  })

  it('resets choices that are missing after switching the data folder', () => {
    useSettings.getState().setDefaults({ modelId: 'custom-gone' })
    useSettings.getState().setLive({ modelId: own.id })
    forgetMissingModels()
    expect(useSettings.getState().defaults.modelId).toBe('auto')
    expect(useSettings.getState().live.modelId).toBe(own.id)
  })

  it('leaves other choices alone', () => {
    useSettings.getState().setLive({ modelId: 'whisper-large-v3' })
    forgetModel(own.id)
    expect(useSettings.getState().live.modelId).toBe('whisper-large-v3')
  })
})
