import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Task } from '@shared/types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))
vi.mock('@/lib/api', () => ({ api: { retryTask: vi.fn(), cancelTranslation: vi.fn() } }))
vi.mock('@/lib/translator', () => ({ autoTranslator: vi.fn(() => undefined) }))
vi.mock('@/features/queue/task-actions', () => ({ cancelTask: vi.fn() }))
vi.mock('@/store/ui', () => ({
  useUi: (selector: (state: { openTaskDialog: () => void }) => unknown) => selector({ openTaskDialog: () => {} })
}))

const { StatusBanner } = await import('../StatusBanner')

const base = (): Task => ({
  id: 't1',
  filePath: 'a.wav',
  fileName: 'a.wav',
  media: { kind: 'audio', duration: 10 },
  status: 'done',
  progress: 1,
  options: { modelId: 'auto', language: 'auto', task: 'transcribe', wordTimestamps: true, vad: true, prompt: '' },
  segments: [{ id: 's1', start: 0, end: 1, text: '原文' }],
  createdAt: 0
})

const render = (task: Task): string => renderToStaticMarkup(createElement(StatusBanner, { task }))

describe('StatusBanner restored notice', () => {
  it('shows failure details and retry actions after a failed retranscription is restored', () => {
    const html = render({ ...base(), restored: { reason: 'failed', error: '模拟失败原因' } })
    expect(html).toContain('editor.restoredFailed')
    expect(html).toContain('模拟失败原因')
    expect(html).toContain('task.editSettings')
    expect(html).toContain('editor.retry')
    expect(html).toContain('common.close')
  })

  it('shows a dismissible notice after a cancelled retranscription is restored', () => {
    const html = render({ ...base(), restored: { reason: 'cancelled' } })
    expect(html).toContain('editor.restoredCancelled')
    expect(html).toContain('common.close')
    expect(html).not.toContain('editor.retry')
  })

  it('renders restored and translation notices together', () => {
    const html = render({
      ...base(),
      restored: { reason: 'cancelled' },
      translation: { status: 'cancelled', target: 'en', progress: 0.5 }
    })
    expect(html).toContain('editor.restoredCancelled')
    expect(html).toContain('task.translationCancelled')
  })
})
