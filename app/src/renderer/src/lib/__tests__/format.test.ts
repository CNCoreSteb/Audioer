import { describe, expect, it } from 'vitest'
import { sanitizeFileName } from '../format'

describe('sanitizeFileName', () => {
  it('replaces characters Windows rejects in file names', () => {
    expect(sanitizeFileName('a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j')
    expect(sanitizeFileName('a\0b\nc\x7fd')).toBe('a_b_c_d')
  })

  it('removes trailing spaces and periods', () => {
    expect(sanitizeFileName('name. .   ')).toBe('name')
    expect(sanitizeFileName('name .')).toBe('name')
  })

  it('avoids reserved device names, including names with extensions', () => {
    expect(sanitizeFileName('CON')).toBe('_CON')
    expect(sanitizeFileName('nul')).toBe('_nul')
    expect(sanitizeFileName('Com1')).toBe('_Com1')
    expect(sanitizeFileName('con.txt')).toBe('_con.txt')
    expect(sanitizeFileName('content')).toBe('content')
  })

  it('truncates long names without splitting a surrogate pair', () => {
    expect(sanitizeFileName('a'.repeat(200), 50)).toBe('a'.repeat(50))
    expect(sanitizeFileName(`${'a'.repeat(49)}😀`, 50)).toBe('a'.repeat(49))
  })

  it('falls back when nothing usable remains', () => {
    expect(sanitizeFileName('')).toBe('untitled')
    expect(sanitizeFileName('...')).toBe('untitled')
  })
})
