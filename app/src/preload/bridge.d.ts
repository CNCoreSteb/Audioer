import type { OverlayState } from '../shared/realtime'

/** API exposed by the preload script as `window.audioer`. Absent when running in a plain browser. */
export interface AudioerBridge {
  platform: string
  openMediaFiles(): Promise<string[]>
  saveTextFile(args: {
    defaultPath: string
    content: string
    filters: { name: string; extensions: string[] }[]
  }): Promise<string | null>
  showItemInFolder(path: string): Promise<void>
  setWindowTheme(theme: 'light' | 'dark'): Promise<void>
  getPathForFile(file: File): string
  /** Writes a live-session recording to the app data folder; returns its absolute path */
  saveRecording(name: string, data: Uint8Array): Promise<string>
  secrets: {
    /** Encrypts and stores a secret; `null` deletes it. Secrets cannot be read back by the renderer. */
    set(key: string, value: string | null): Promise<void>
    has(key: string): Promise<boolean>
  }
  /** 主进程把解密后的密钥直接发给本机后端（只允许回环地址） */
  pushSecretsToBackend(baseUrl: string): Promise<void>
  overlay: {
    setOpen(open: boolean): Promise<void>
    isOpen(): Promise<boolean>
    onVisibility(cb: (open: boolean) => void): () => void
    pushState(state: OverlayState): void
    onState(cb: (state: OverlayState) => void): () => void
    setIgnoreMouse(ignore: boolean): void
  }
}

declare global {
  interface Window {
    audioer?: AudioerBridge
  }
}
