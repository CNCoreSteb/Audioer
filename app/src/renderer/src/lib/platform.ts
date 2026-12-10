/**
 * Thin wrapper over the Electron preload bridge with browser fallbacks,
 * so the renderer can also run in a plain browser (`pnpm dev:web`) for fast UI work.
 */
import { mediaExtensions, mediaKindOf } from '@shared/media'
import { uid } from './format'

export interface PickedFile {
  /** Absolute path in Electron; a synthetic `browser://` id in the browser */
  path: string
  name: string
  kind: 'audio' | 'video'
}

const bridge = typeof window !== 'undefined' ? window.audioer : undefined
export const isElectron = !!bridge

/** Browser mode: synthetic path -> object URL */
const browserFiles = new Map<string, string>()

function registerBrowserFile(file: File): string {
  const path = `browser://${uid()}/${file.name}`
  browserFiles.set(path, URL.createObjectURL(file))
  return path
}

export function fileToPicked(file: File): PickedFile | null {
  const kind = mediaKindOf(file.name)
  if (!kind) return null
  const path = bridge ? bridge.getPathForFile(file) : registerBrowserFile(file)
  if (!path) return null
  return { path, name: file.name, kind }
}

export async function pickMediaFiles(): Promise<PickedFile[]> {
  if (bridge) {
    const paths = await bridge.openMediaFiles({ audio: mediaExtensions('audio'), video: mediaExtensions('video') })
    return paths.flatMap((path) => {
      const kind = mediaKindOf(path)
      const name = path.split(/[\\/]/).pop() ?? path
      return kind ? [{ path, name, kind }] : []
    })
  }
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.accept = mediaExtensions().map((e) => '.' + e).join(',')
    input.onchange = () => resolve([...(input.files ?? [])].flatMap((f) => fileToPicked(f) ?? []))
    input.oncancel = () => resolve([])
    input.click()
  })
}

export function mediaUrl(path: string): string | null {
  if (!path) return null
  if (path.startsWith('browser://')) return browserFiles.get(path) ?? null
  if (bridge) return `media://local/${encodeURIComponent(path)}`
  return null
}

/** Read duration from metadata only (does not download/decode the whole file). */
export function probeDuration(url: string, timeoutMs = 8000): Promise<number | undefined> {
  return new Promise((resolve) => {
    const el = document.createElement('video')
    el.preload = 'metadata'
    const done = (v?: number): void => {
      clearTimeout(timer)
      el.removeAttribute('src')
      el.load()
      resolve(v)
    }
    const timer = setTimeout(() => done(undefined), timeoutMs)
    el.onloadedmetadata = () => done(Number.isFinite(el.duration) ? el.duration : undefined)
    el.onerror = () => done(undefined)
    el.src = url
  })
}

export async function saveTextFile(
  defaultName: string,
  content: string,
  filter: { name: string; extensions: string[] }
): Promise<string | null> {
  if (bridge) return bridge.saveTextFile({ defaultPath: defaultName, content, filters: [filter] })
  const blob = new Blob(['﻿' + content], { type: 'text/plain;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = defaultName
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  return defaultName
}

export function showItemInFolder(path: string): void {
  if (bridge && !path.startsWith('browser://')) void bridge.showItemInFolder(path)
}

export const canShowInFolder = (path: string): boolean => isElectron && !path.startsWith('browser://')

export function setWindowTheme(theme: 'light' | 'dark'): void {
  void bridge?.setWindowTheme(theme)
}

export const platform = bridge?.platform ?? 'browser'
