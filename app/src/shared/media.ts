/**
 * 前端的音视频格式注册表（主进程与渲染进程共用）：哪些文件可以添加为任务、属于音频还是视频、
 * 内置播放器能否直接播放。真正的解码由后端 `media` 包的格式处理器负责。
 *
 * 挂载新格式：后端注册新的 MediaHandler 后，`/v1/media/formats` 会声明其扩展名，
 * 渲染进程连上后端时经 `registerMediaFormats` 合并进来（未在此声明播放能力的格式视为不能在应用内播放）。
 * 也可以直接在 BUILTIN_FORMATS 中补充（例如需要文件对话框过滤器或应用内播放的格式）。
 */

export type MediaKind = 'audio' | 'video'

export interface MediaFormat {
  /** 小写扩展名，不含点 */
  ext: string
  kind: MediaKind
  /** 提供给 <audio>/<video> 的 MIME；没有时以 application/octet-stream 提供 */
  mime?: string
  /**
   * 内置播放器（Chromium）能否直接播放。不能播放的格式照样可以转写、编辑与导出，
   * 只是编辑器里没有画面 / 声音与波形。
   */
  playable: boolean
}

const BUILTIN_FORMATS: MediaFormat[] = [
  { ext: 'mp3', kind: 'audio', mime: 'audio/mpeg', playable: true },
  { ext: 'wav', kind: 'audio', mime: 'audio/wav', playable: true },
  { ext: 'm4a', kind: 'audio', mime: 'audio/mp4', playable: true },
  { ext: 'aac', kind: 'audio', mime: 'audio/aac', playable: true },
  { ext: 'flac', kind: 'audio', mime: 'audio/flac', playable: true },
  { ext: 'ogg', kind: 'audio', mime: 'audio/ogg', playable: true },
  { ext: 'opus', kind: 'audio', mime: 'audio/ogg', playable: true },
  { ext: 'wma', kind: 'audio', mime: 'audio/x-ms-wma', playable: false },
  { ext: 'mp4', kind: 'video', mime: 'video/mp4', playable: true },
  { ext: 'm4v', kind: 'video', mime: 'video/mp4', playable: true },
  { ext: 'mkv', kind: 'video', mime: 'video/x-matroska', playable: true },
  { ext: 'mov', kind: 'video', mime: 'video/quicktime', playable: true },
  { ext: 'webm', kind: 'video', mime: 'video/webm', playable: true },
  { ext: 'avi', kind: 'video', mime: 'video/x-msvideo', playable: false },
  { ext: 'flv', kind: 'video', mime: 'video/x-flv', playable: false },
  { ext: 'wmv', kind: 'video', mime: 'video/x-ms-wmv', playable: false },
  { ext: 'ts', kind: 'video', mime: 'video/mp2t', playable: false }
]

const registry = new Map<string, MediaFormat>(BUILTIN_FORMATS.map((f) => [f.ext, f]))
const listeners = new Set<() => void>()

/** 文件路径或文件名的小写扩展名 */
export function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * 合并新的格式声明（通常来自后端 /v1/media/formats）。已有的格式保留原有的播放能力等信息；
 * 新格式默认不能在应用内播放。返回是否有新增。
 */
export function registerMediaFormats(formats: Array<Pick<MediaFormat, 'ext' | 'kind'> & Partial<MediaFormat>>): boolean {
  let added = false
  for (const f of formats) {
    const ext = f.ext.toLowerCase().replace(/^\./, '')
    if (!ext || registry.has(ext)) continue
    registry.set(ext, { ext, kind: f.kind, mime: f.mime, playable: f.playable ?? false })
    added = true
  }
  if (added) listeners.forEach((l) => l())
  return added
}

/** 格式列表变化时通知（用于刷新文件选择过滤器等） */
export function onMediaFormatsChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function mediaFormatOf(path: string): MediaFormat | undefined {
  return registry.get(extensionOf(path))
}

/** 可添加为任务的文件返回 audio / video，否则返回 null */
export function mediaKindOf(path: string): MediaKind | null {
  return mediaFormatOf(path)?.kind ?? null
}

/** 已知格式的扩展名；不传 kind 时返回全部 */
export function mediaExtensions(kind?: MediaKind): string[] {
  return [...registry.values()].filter((f) => !kind || f.kind === kind).map((f) => f.ext)
}

/** 内置播放器能否直接播放（未知格式视为不能） */
export function canPlayInApp(path: string): boolean {
  return mediaFormatOf(path)?.playable ?? false
}
