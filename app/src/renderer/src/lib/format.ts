/** 75.4 -> "01:15.4"; 3725 -> "1:02:05.0" */
export function formatTime(seconds: number, opts: { fraction?: boolean } = {}): string {
  const { fraction = true } = opts
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0
  const tenths = Math.floor(seconds * 10 + 1e-6)
  const h = Math.floor(tenths / 36000)
  const m = Math.floor((tenths % 36000) / 600)
  const s = Math.floor((tenths % 600) / 10)
  const f = tenths % 10
  const mm = String(m).padStart(2, '0')
  const base = `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`
  return fraction ? `${base}.${f}` : base
}

/** Human readable duration: 3725 -> "1h 2m", 75 -> "1m 15s" */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s'
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.round(seconds % 60)
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m ${s}s`
  return `${s}s`
}

export function formatSize(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`
}

export function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

export function stripExtension(name: string): string {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(0, i) : name
}

const WINDOWS_RESERVED_STEM = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * 转成 Windows 可接受的文件名（输入不含目录）。保存对话框不接受禁用字符、结尾空格 / 句点
 * 与 CON 等保留设备名；截断按 UTF-16 码元计算，并退掉末尾落单的高代理，避免切断emoji等字符。
 */
export function sanitizeFileName(name: string, maxLength = 180): string {
  let clean = name.replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f]/g, '_')
  if (clean.length > maxLength) {
    clean = clean.slice(0, maxLength)
    if (/[\uD800-\uDBFF]$/.test(clean)) clean = clean.slice(0, -1)
  }
  clean = clean.replace(/[. ]+$/u, '')
  if (!clean) return 'untitled'
  // Windows 按第一个句点之前的主名判断保留设备名，因此 CON.txt 同样不可用
  if (WINDOWS_RESERVED_STEM.test(clean.split('.', 1)[0])) clean = `_${clean}`
  return clean
}

export function uid(prefix = ''): string {
  return prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)
}
