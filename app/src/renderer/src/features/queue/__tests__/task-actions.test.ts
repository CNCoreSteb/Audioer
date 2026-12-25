import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '@shared/types'

const cancelTaskApi = vi.fn(async (_id: string) => {})
const saveSegments = vi.fn(async () => {})
vi.mock('@/lib/api', () => ({ api: { cancelTask: cancelTaskApi, saveSegments } }))

const toastSuccess = vi.fn()
const toastInfo = vi.fn()
const toastError = vi.fn()
vi.mock('sonner', () => ({ toast: { success: toastSuccess, info: toastInfo, error: toastError } }))

vi.mock('@/i18n', () => ({
  default: { t: (key: string, opts?: { name?: string }) => `${key}:${opts?.name ?? ''}` }
}))
vi.mock('@/store/settings', () => ({ useSettings: { getState: () => ({ skipDeleteConfirmDate: null }) } }))
vi.mock('@/store/ui', () => ({ useUi: { getState: () => ({ openTaskDialog: vi.fn() }) } }))

const { cancelTask } = await import('../task-actions')
const { useTasks } = await import('@/store/tasks')

const base = (): Task => ({
  id: 't1',
  filePath: 'a.wav',
  fileName: 'a.wav',
  media: { kind: 'audio', duration: 10 },
  status: 'transcribing',
  progress: 0.4,
  options: { modelId: 'auto', language: 'auto', task: 'transcribe', wordTimestamps: true, vad: true, prompt: '' },
  segments: [],
  createdAt: 0
})

describe('cancelTask result toast', () => {
  beforeEach(() => {
    useTasks.getState().reset()
    vi.clearAllMocks()
  })

  it('reports a cancelled retranscription with restored subtitles as cancelled', async () => {
    const running = base()
    useTasks.getState().upsert(running)
    await cancelTask(running)
    useTasks.getState().upsert({ ...running, status: 'done', restored: { reason: 'cancelled' } })
    expect(toastSuccess).toHaveBeenCalledWith('task.cancelledRestoredToast:a.wav')
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it('still reports a task that finished before cancellation took effect', async () => {
    const running = base()
    useTasks.getState().upsert(running)
    await cancelTask(running)
    useTasks.getState().upsert({ ...running, status: 'done' })
    expect(toastInfo).toHaveBeenCalledWith('task.finishedBeforeCancel:a.wav')
  })
})
