import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '@shared/types'

// 任务 store 只用到 api.saveSegments；真实的 api 模块依赖浏览器环境
const saveSegments = vi.fn(async (_id: string, _segments: Task['segments']) => {})
vi.mock('@/lib/api', () => ({ api: { saveSegments } }))

const { discardAllPendingSaves, flushPendingSaves, flushSave, discardPendingSave, beginTaskSync, isEditable, useTasks } = await import('../tasks')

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

  it('stops showing the restored notice once the user edits', () => {
    useTasks.getState().upsert({ ...base(), restored: { reason: 'failed', error: 'x' } })
    useTasks.getState().editSegments('t1', rename('ONE'))
    expect(useTasks.getState().tasks.t1.restored).toBeUndefined()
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

  it('keeps the local cancel flag until the backend reports the task finished', () => {
    const running: Task = { ...base(), status: 'transcribing', progress: 0.3, segments: [] }
    useTasks.getState().upsert(running)
    useTasks.getState().patch('t1', { cancelRequested: true })
    // 点击取消后先到的一条旧进度推送不应让按钮闪回“取消”
    useTasks.getState().upsert({ ...running, progress: 0.35 })
    expect(useTasks.getState().tasks.t1.cancelRequested).toBe(true)
    expect(useTasks.getState().tasks.t1.progress).toBe(0.35)
    useTasks.getState().upsert({ ...running, status: 'cancelled' })
    expect(useTasks.getState().tasks.t1.cancelRequested).toBeUndefined()
    // 之后重新转写：不会带上旧的标记
    useTasks.getState().upsert({ ...running, status: 'queued' })
    expect(useTasks.getState().tasks.t1.cancelRequested).toBeUndefined()
  })

  it('loads the task list in order without losing updates pushed meanwhile', () => {
    const task = (id: string, progress = 1): Task => ({ ...base(), id, progress })
    const since = beginTaskSync()
    useTasks.getState().upsert(task('t2', 0.5)) // 列表返回之前先收到了推送
    useTasks.getState().load([task('t1'), task('t2', 0.1), task('t3')], since)
    expect(useTasks.getState().order).toEqual(['t3', 't2', 't1'])
    expect(useTasks.getState().tasks.t2.progress).toBe(0.5)
    expect(useTasks.getState().selectedId).toBe('t2')
  })

  it('resyncs stale tasks from the list and removes ones deleted while disconnected', () => {
    const task = (id: string, progress = 1): Task => ({ ...base(), id, progress })
    useTasks.getState().upsert(task('t1', 0.2))
    useTasks.getState().upsert(task('t2', 0.3))
    const since = beginTaskSync() // 断线前的推送不算“比列表新”
    useTasks.getState().load([task('t1', 0.8)], since)
    expect(useTasks.getState().tasks.t1.progress).toBe(0.8)
    expect(useTasks.getState().tasks.t2).toBeUndefined()
    expect(useTasks.getState().order).toEqual(['t1'])
  })

  it('keeps events that arrive while the list is being fetched', () => {
    const task = (id: string, progress = 1): Task => ({ ...base(), id, progress })
    useTasks.getState().upsert(task('t2', 0.1))
    const since = beginTaskSync()
    useTasks.getState().upsert(task('t2', 0.7)) // 列表请求已发出、返回前收到的新推送
    useTasks.getState().load([task('t2', 0.2)], since)
    expect(useTasks.getState().tasks.t2.progress).toBe(0.7)

    useTasks.getState().remove('t2') // 同一窗口内收到的删除事件也不能被旧列表加回来
    useTasks.getState().load([task('t2', 0.2)], since)
    expect(useTasks.getState().tasks.t2).toBeUndefined()
  })

  it('does not overwrite unsaved local subtitles when resyncing the task list', () => {
    useTasks.getState().upsert(base())
    const since = beginTaskSync()
    useTasks.getState().editSegments('t1', rename('ONE'))
    useTasks.getState().load([{ ...base(), fileName: 'server.wav' }], since)
    expect(useTasks.getState().tasks.t1.segments[0].text).toBe('ONE')
    expect(useTasks.getState().tasks.t1.fileName).toBe('server.wav')
    discardPendingSave('t1')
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

  it('serializes saves of one task and sends only the latest edit accumulated meanwhile', async () => {
    useTasks.getState().upsert(base())
    let finishFirst: () => void = () => {}
    saveSegments.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
    useTasks.getState().editSegments('t1', rename('OLD'))
    const first = flushSave('t1')
    expect(saveSegments).toHaveBeenCalledTimes(1)

    useTasks.getState().editSegments('t1', rename('MIDDLE'))
    useTasks.getState().editSegments('t1', rename('NEW'))
    const second = flushSave('t1')
    expect(saveSegments).toHaveBeenCalledTimes(1) // 第一次还没结束，不能同时发出第二次

    finishFirst()
    await first
    await second
    expect(saveSegments).toHaveBeenCalledTimes(2)
    expect(saveSegments.mock.calls[1][1][0].text).toBe('NEW') // MIDDLE 已被更新的整体快照取代
  })

  it('does not send or hang on edits discarded while an earlier save is running', async () => {
    useTasks.getState().upsert(base())
    let finishFirst: () => void = () => {}
    saveSegments.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
    useTasks.getState().editSegments('t1', rename('ONE'))
    const first = flushSave('t1')
    useTasks.getState().editSegments('t1', rename('TWO'))
    const second = flushSave('t1')
    discardPendingSave('t1') // 保存途中删除任务
    finishFirst()
    await first
    await second
    expect(saveSegments).toHaveBeenCalledTimes(1)
  })

  it('does not make different tasks wait for each other', async () => {
    useTasks.getState().upsert(base())
    useTasks.getState().upsert({ ...base(), id: 't2' })
    let finishFirst: () => void = () => {}
    saveSegments.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
    useTasks.getState().editSegments('t1', rename('ONE'))
    useTasks.getState().editSegments('t2', rename('TWO'))
    const first = flushSave('t1')
    const second = flushSave('t2')
    expect(saveSegments).toHaveBeenCalledTimes(2) // t1 还没结束，t2 已经发出
    await second
    finishFirst()
    await first
  })
})

describe('saving edits when the backend is unavailable', () => {
  const offline = new Error('无法连接后端服务')
  const rejected = Object.assign(new Error('任务不存在'), { request: { status: 404 } })
  const edit = (text: string): void => useTasks.getState().editSegments('t1', rename(text))
  const savedText = (): string | undefined => saveSegments.mock.lastCall?.[1][0].text

  beforeEach(() => {
    discardPendingSave('t1')
    useTasks.getState().reset()
    useTasks.getState().upsert(base())
    saveSegments.mockReset()
    saveSegments.mockResolvedValue(undefined)
  })

  it('keeps a failed save and sends it after reconnecting', async () => {
    saveSegments.mockRejectedValueOnce(offline)
    edit('ONE')
    await expect(flushSave('t1')).rejects.toThrow()
    useTasks.getState().reset() // 后端断开时列表会清空
    expect(await flushPendingSaves()).toBe(true)
    expect(savedText()).toBe('ONE')
    saveSegments.mockClear()
    expect(await flushPendingSaves()).toBe(true)
    expect(saveSegments).not.toHaveBeenCalled()
  })

  it('reports edits that still cannot be saved', async () => {
    saveSegments.mockRejectedValue(offline)
    edit('ONE')
    expect(await flushPendingSaves()).toBe(false)
  })

  it('does not retry what the backend rejected', async () => {
    saveSegments.mockRejectedValueOnce(rejected)
    edit('ONE')
    await expect(flushSave('t1')).rejects.toThrow()
    expect(await flushPendingSaves()).toBe(true)
    expect(saveSegments).toHaveBeenCalledOnce()
  })

  it('keeps edits when the access token expired, until the user gives them up', async () => {
    saveSegments.mockRejectedValue(Object.assign(new Error('令牌无效'), { request: { status: 403 } }))
    edit('ONE')
    expect(await flushPendingSaves()).toBe(false)
    discardAllPendingSaves()
    expect(await flushPendingSaves()).toBe(true)
  })

  it('never lets an old failed save overwrite a newer edit', async () => {
    let fail: (e: Error) => void = () => {}
    saveSegments.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
    edit('OLD')
    const old = flushSave('t1')
    edit('NEW')
    const newer = flushSave('t1')
    expect(saveSegments).toHaveBeenCalledOnce() // 新修改等旧请求结束后再发
    fail(offline)
    await expect(old).rejects.toThrow()
    await newer
    expect(saveSegments).toHaveBeenCalledTimes(2)
    expect(savedText()).toBe('NEW')
    expect(await flushPendingSaves()).toBe(true)
  })

  it('waits for a save in progress but not for a backend that hangs', async () => {
    let done: () => void = () => {}
    saveSegments.mockImplementationOnce(() => new Promise((resolve) => (done = resolve)))
    edit('ONE')
    void flushSave('t1')
    expect(await flushPendingSaves(20)).toBe(false)
    const all = flushPendingSaves()
    done()
    expect(await all).toBe(true)
  })
})
