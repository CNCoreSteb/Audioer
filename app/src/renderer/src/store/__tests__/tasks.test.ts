import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '@shared/types'

// 任务 store 只用到 api.saveSegments；真实的 api 模块依赖浏览器环境
const saveSegments = vi.fn(async () => {})
vi.mock('@/lib/api', () => ({ api: { saveSegments } }))

const { flushSave, discardPendingSave, isEditable, useTasks } = await import('../tasks')

const base = (): Task => ({
  id: 't1',
  filePath: 'a.wav',
  fileName: 'a.wav',
  media: { kind: 'audio', duration: 10 },
  status: 'done',
  progress: 1,
  options: { modelId: 'auto', language: 'auto', task: 'transcribe', wordTimestamps: true, vad: true, prompt: '' },
  segments: [
    { id: 'a', start: 0, end: 1, text: 'one' },
    { id: 'b', start: 1, end: 2, text: 'two' }
  ],
  createdAt: 0
})

const rename = (text: string) => (segs: Task['segments']) => segs.map((s, i) => (i === 0 ? { ...s, text } : s))

describe('tasks store', () => {
  beforeEach(() => {
    useTasks.getState().reset()
    saveSegments.mockClear()
  })

  it('records undo history for edits of a finished task', () => {
    useTasks.getState().upsert(base())
    useTasks.getState().editSegments('t1', rename('ONE'))
    expect(useTasks.getState().tasks.t1.segments[0].text).toBe('ONE')
    useTasks.getState().undo('t1')
    expect(useTasks.getState().tasks.t1.segments[0].text).toBe('one')
  })

  it('locks editing while translating and drops stale undo history', () => {
    useTasks.getState().upsert(base())
    useTasks.getState().editSegments('t1', rename('ONE'))
    const translating: Task = {
      ...base(),
      segments: useTasks.getState().tasks.t1.segments,
      translation: { status: 'running', target: 'zh', progress: 0.2 }
    }
    useTasks.getState().upsert(translating)
    expect(isEditable(translating)).toBe(false)
    expect(useTasks.getState().history.t1).toBeUndefined()
    useTasks.getState().editSegments('t1', rename('changed'))
    expect(useTasks.getState().tasks.t1.segments[0].text).toBe('ONE')

    // 翻译完成后可以继续编辑，撤销不会回到翻译之前（否则译文会被冲掉）
    const translated: Task = {
      ...translating,
      translation: { status: 'done', target: 'zh', progress: 1 },
      segments: translating.segments.map((s) => ({ ...s, translation: '译' }))
    }
    useTasks.getState().upsert(translated)
    useTasks.getState().undo('t1')
    expect(useTasks.getState().tasks.t1.segments[0].translation).toBe('译')
  })

  it('drops undo history when the task is transcribed again', () => {
    useTasks.getState().upsert(base())
    useTasks.getState().editSegments('t1', rename('ONE'))
    useTasks.getState().upsert({ ...base(), status: 'queued', segments: [] })
    expect(useTasks.getState().history.t1).toBeUndefined()
  })

  it('flushSave sends a pending save immediately; discard drops it', async () => {
    useTasks.getState().upsert(base())
    useTasks.getState().editSegments('t1', rename('ONE'))
    await flushSave('t1')
    expect(saveSegments).toHaveBeenCalledTimes(1)
    expect(saveSegments.mock.calls[0]).toEqual(['t1', expect.arrayContaining([expect.objectContaining({ text: 'ONE' })])])
    await flushSave('t1') // 没有待保存的内容
    expect(saveSegments).toHaveBeenCalledTimes(1)

    useTasks.getState().editSegments('t1', rename('again'))
    discardPendingSave('t1')
    await flushSave('t1')
    expect(saveSegments).toHaveBeenCalledTimes(1)
  })
})
