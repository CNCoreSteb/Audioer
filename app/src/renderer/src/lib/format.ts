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

export function uid(prefix = ''): string {
  return prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)
}
