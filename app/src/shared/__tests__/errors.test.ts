import { describe, expect, it } from 'vitest'
import { describeError, isIgnorableError, makeReport } from '../errors'

describe('describeError', () => {
  it('uses name, message and stack of Error objects', () => {
    const err = new TypeError('x is undefined')
    const d = describeError(err)
    expect(d.message).toBe('TypeError: x is undefined')
    expect(d.detail).toContain('TypeError: x is undefined')
    expect(d.detail).toContain('errors.test.ts') // 堆栈
  })
  it('includes the cause chain', () => {
    const err = new Error('outer', { cause: new Error('inner') })
    expect(describeError(err).detail).toContain('Caused by: Error: inner')
  })
  it('handles strings, objects and extra info', () => {
    expect(describeError('plain').message).toBe('plain')
    expect(describeError({ code: 42 }).message).toBe('{"code":42}')
    expect(describeError('boom', '组件栈：App').detail).toBe('boom\n\n组件栈：App')
  })
  it('keeps the summary to one line', () => {
    expect(describeError('line1\nline2').message).toBe('line1')
  })
})

describe('isIgnorableError', () => {
  it('ignores known browser noise and aborts', () => {
    expect(isIgnorableError('ResizeObserver loop completed with undelivered notifications.')).toBe(true)
    expect(isIgnorableError('AbortError: The user aborted a request.')).toBe(true)
    expect(isIgnorableError('TypeError: Failed to fetch')).toBe(false)
  })
})

describe('makeReport', () => {
  it('creates unique ids with source and time', () => {
    const a = makeReport('main', new Error('a'))
    const b = makeReport('main', new Error('a'))
    expect(a.id).not.toBe(b.id)
    expect(a.source).toBe('main')
    expect(Math.abs(a.time - Date.now())).toBeLessThan(1000)
  })
})
