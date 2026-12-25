import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Segment, Task, TranscriptionOptions } from '@shared/types'
import type { NewTaskInput } from '../types'
import { MockApi } from '../mock'

const OPTIONS: TranscriptionOptions = {
  modelId: 'auto',
  language: 'zh',
  task: 'transcribe',
  wordTimestamps: false,
  vad: true,
  prompt: ''
}

const input = (fileName: string): NewTaskInput => ({ filePath: `D:\\media\\${fileName}`, fileName, kind: 'audio', duration: 20 })

async function one(api: MockApi, id: string): Promise<Task> {
  const task = (await api.listTasks()).find((t) => t.id === id)
  if (!task) throw new Error(`任务不存在：${id}`)
  return task
}

async function finishedTask(api: MockApi, fileName = 'meeting.wav'): Promise<Task> {
  const [created] = await api.createTasks([input(fileName)], { ...OPTIONS })
  await vi.advanceTimersByTimeAsync(5_250)
  const task = await one(api, created.id)
  expect(task.status).toBe('done')
  expect(task.segments.length).toBeGreaterThan(0)
  return task
}

/** 完成转写与翻译、手工改过一句，再重新转写并在途中取消 */
async function cancelledRestored(api: MockApi): Promise<{ task: Task; edited: Segment[] }> {
  const done = await finishedTask(api)
  await api.translateTask(done.id, { target: 'en', translator: { engine: 'builtin' } })
  await vi.advanceTimersByTimeAsync(2_000)
  const translated = await one(api, done.id)
  expect(translated.translation?.status).toBe('done')
  const edited = translated.segments.map((s, i) => (i === 0 ? { ...s, text: '手工修改的一句' } : s))
  await api.saveSegments(done.id, edited)

  await api.retryTask(done.id, { ...OPTIONS })
  await vi.advanceTimersByTimeAsync(500)
  await api.cancelTask(done.id)
  await vi.advanceTimersByTimeAsync(1_000)
  return { task: await one(api, done.id), edited }
}

describe('MockApi retranscribe snapshot', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('restores edited subtitles and translations after cancelling a retranscription', async () => {
    const api = new MockApi()
    const { task, edited } = await cancelledRestored(api)
    expect(task.status).toBe('done')
    expect(task.progress).toBe(1)
    expect(task.restored).toEqual({ reason: 'cancelled' })
    expect(task.segments.map((s) => s.text)).toEqual(edited.map((s) => s.text))
    expect(task.segments[0].translation).toBe(edited[0].translation)
    expect(task.translation?.status).toBe('done')
    expect(task.error).toBeUndefined()
  })

  it('restores the original subtitles after a failed retranscription', async () => {
    const api = new MockApi()
    const done = await finishedTask(api)
    const before = done.segments.map((s) => s.text)
    await api.renameTask(done.id, 'meeting-fail.wav')
    await api.retryTask(done.id, { ...OPTIONS, prompt: '新设置' })
    await vi.advanceTimersByTimeAsync(5_250)
    const task = await one(api, done.id)
    expect(task.status).toBe('done')
    expect(task.restored).toEqual({ reason: 'failed', error: 'CUDA out of memory (simulated)' })
    expect(task.options.prompt).toBe('新设置') // 重试时沿用刚才失败的设置
    expect(task.segments.map((s) => s.text)).toEqual(before)
  })

  it('restores the original subtitles when a queued retranscription is cancelled', async () => {
    const api = new MockApi()
    const done = await finishedTask(api)
    const before = done.segments.map((s) => s.text)
    await api.createTasks([input('blocker.wav')], { ...OPTIONS })
    await api.retryTask(done.id, { ...OPTIONS })
    expect((await one(api, done.id)).status).toBe('queued')
    await api.retryTask(done.id, { ...OPTIONS, prompt: '排队中改设置' })
    expect((await one(api, done.id)).status).toBe('queued')
    await api.cancelTask(done.id)
    const task = await one(api, done.id)
    expect(task.options.prompt).toBe('')
    expect(task.status).toBe('done')
    expect(task.restored).toEqual({ reason: 'cancelled' })
    expect(task.segments.map((s) => s.text)).toEqual(before)
  })

  it('restores the original subtitles when cancellation takes effect at the end of processing', async () => {
    const api = new MockApi()
    const done = await finishedTask(api)
    const before = done.segments.map((s) => s.text)
    await api.retryTask(done.id, { ...OPTIONS })
    await vi.advanceTimersByTimeAsync(4_500)
    await api.cancelTask(done.id)
    await vi.advanceTimersByTimeAsync(600) // 5 秒处先跑到终点，按“最后一块期间取消”处理
    const task = await one(api, done.id)
    expect(task.status).toBe('done')
    expect(task.restored).toEqual({ reason: 'cancelled' })
    expect(task.segments.map((s) => s.text)).toEqual(before)
  })

  it('does not start automatic translation for content restored after cancellation', async () => {
    const api = new MockApi()
    const done = await finishedTask(api)
    await api.retryTask(done.id, { ...OPTIONS, translateTo: 'en' })
    await vi.advanceTimersByTimeAsync(500)
    await api.cancelTask(done.id)
    await vi.advanceTimersByTimeAsync(1_500)
    const task = await one(api, done.id)
    expect(task.restored).toEqual({ reason: 'cancelled' })
    expect(task.translation).toBeUndefined()
  })

  it('restores a translation interrupted by retranscription as cancelled, never running', async () => {
    const api = new MockApi()
    const done = await finishedTask(api)
    const before = done.segments.map((s) => s.text)
    await api.translateTask(done.id, { target: 'en', translator: { engine: 'builtin' } })
    await api.retryTask(done.id, { ...OPTIONS })
    await vi.advanceTimersByTimeAsync(500)
    await api.cancelTask(done.id)
    await vi.advanceTimersByTimeAsync(1_000)
    const task = await one(api, done.id)
    expect(task.restored).toEqual({ reason: 'cancelled' })
    expect(task.translation?.status).toBe('cancelled')
    expect(task.segments.map((s) => s.text)).toEqual(before)
  })

  it('keeps the old failed / cancelled behaviour when there is nothing to restore', async () => {
    const api = new MockApi()
    const [created] = await api.createTasks([input('fail.wav')], { ...OPTIONS })
    await vi.advanceTimersByTimeAsync(5_250)
    expect((await one(api, created.id)).status).toBe('failed')
    await api.retryTask(created.id, { ...OPTIONS })
    await vi.advanceTimersByTimeAsync(5_250)
    const task = await one(api, created.id)
    expect(task.status).toBe('failed')
    expect(task.restored).toBeUndefined()
    expect(task.segments).toEqual([])

    const [cancelling] = await api.createTasks([input('cancel.wav')], { ...OPTIONS })
    await vi.advanceTimersByTimeAsync(500)
    await api.cancelTask(cancelling.id)
    await vi.advanceTimersByTimeAsync(1_000)
    const cancelled = await one(api, cancelling.id)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.restored).toBeUndefined()
    expect(cancelled.segments).toEqual([])
  })

  it('drops the snapshot after a successful retranscription', async () => {
    const api = new MockApi()
    const { task } = await cancelledRestored(api)
    await api.retryTask(task.id, { ...OPTIONS })
    await vi.advanceTimersByTimeAsync(5_250)
    const again = await one(api, task.id)
    expect(again.status).toBe('done')
    expect(again.restored).toBeUndefined()
    expect(again.segments[0].text).not.toBe('手工修改的一句')
  })

  it('clears restored when the subtitles are saved', async () => {
    const api = new MockApi()
    const { task } = await cancelledRestored(api)
    await api.saveSegments(task.id, task.segments)
    expect((await one(api, task.id)).restored).toBeUndefined()
  })

  it('clears restored when translation starts', async () => {
    const api = new MockApi()
    const { task } = await cancelledRestored(api)
    await api.translateTask(task.id, { target: 'en', translator: { engine: 'builtin' } })
    expect((await one(api, task.id)).restored).toBeUndefined()
    await api.cancelTranslation(task.id)
  })

  it('clears restored when another retranscription starts', async () => {
    const api = new MockApi()
    const { task } = await cancelledRestored(api)
    await api.retryTask(task.id, { ...OPTIONS })
    expect((await one(api, task.id)).restored).toBeUndefined()
    await api.cancelTask(task.id)
    await vi.advanceTimersByTimeAsync(1_000)
  })
})
