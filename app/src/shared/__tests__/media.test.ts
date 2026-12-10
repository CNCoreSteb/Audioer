import { describe, expect, it, vi } from 'vitest'
import {
  canPlayInApp,
  extensionOf,
  mediaExtensions,
  mediaFormatOf,
  mediaKindOf,
  onMediaFormatsChange,
  registerMediaFormats
} from '../media'

describe('media format registry', () => {
  it('detects kind by extension, case-insensitively, from paths or names', () => {
    expect(extensionOf('C:\\a.b\\Clip.MP4')).toBe('mp4')
    expect(extensionOf('/x/.hidden')).toBe('')
    expect(extensionOf('noext')).toBe('')
    expect(mediaKindOf('D:/录音/会议.WAV')).toBe('audio')
    expect(mediaKindOf('movie.mkv')).toBe('video')
    expect(mediaKindOf('notes.txt')).toBeNull()
  })

  it('knows which formats the built-in player can play', () => {
    expect(canPlayInApp('a.mp4')).toBe(true)
    expect(canPlayInApp('a.avi')).toBe(false)
    expect(canPlayInApp('a.unknown')).toBe(false)
    expect(mediaFormatOf('a.mp3')?.mime).toBe('audio/mpeg')
  })

  it('merges formats declared by the backend without overriding built-ins', () => {
    const listener = vi.fn()
    const off = onMediaFormatsChange(listener)
    expect(registerMediaFormats([{ ext: '.AMR', kind: 'audio' }, { ext: 'mp4', kind: 'audio' }])).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(mediaKindOf('voice.amr')).toBe('audio')
    expect(canPlayInApp('voice.amr')).toBe(false) // 新格式默认不能在应用内播放
    expect(mediaKindOf('a.mp4')).toBe('video') // 内置格式保持原样
    expect(mediaExtensions('audio')).toContain('amr')
    expect(mediaExtensions('video')).not.toContain('amr')
    // 重复注册不再触发变化
    expect(registerMediaFormats([{ ext: 'amr', kind: 'audio' }])).toBe(false)
    expect(listener).toHaveBeenCalledTimes(1)
    off()
  })
})
