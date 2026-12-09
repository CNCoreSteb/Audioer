import type { OverlayState } from '../shared/realtime'
import type { BackendState, MirrorSpeed, RuntimeMirror } from '../shared/backend'
import type { ErrorReport } from '../shared/errors'

export type { BackendState }

/** API exposed by the preload script as `window.audioer`. Absent when running in a plain browser. */
export interface AudioerBridge {
  platform: string
  /** formats：文件对话框中按音频 / 视频过滤的扩展名（含后端声明的格式） */
  openMediaFiles(formats?: { audio: string[]; video: string[] }): Promise<string[]>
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
  /** 选择文件夹；取消返回 null */
  openDirectory(title?: string): Promise<string | null>
  /** 选择 .gguf 模型文件；取消返回 null */
  openGgufFile(title?: string): Promise<string | null>
  /** 在资源管理器中打开目录（仅限已存在的目录） */
  openDir(path: string): Promise<void>
  /** 以 AUDIOER_DEMO=1 启动：不运行后端，使用演示数据 */
  demo: boolean
  /** 托管后端（由主进程启动 / 重启 / 结束） */
  backend: {
    getState(): Promise<BackendState>
    onState(cb: (state: BackendState) => void): () => void
    getLogs(): Promise<string[]>
    restart(): Promise<void>
    /** 打包版首次运行：安装 Python 运行环境（约 5 GB），完成后自动启动后端 */
    installRuntime(mirror: RuntimeMirror): Promise<void>
    cancelInstall(): Promise<void>
    /** 测试各下载源的速度（约 10–20 秒），返回结果与推荐的源 */
    measureMirrors(): Promise<{ results: MirrorSpeed[]; recommended: RuntimeMirror }>
    getDataDir(): Promise<{ current: string; default: string; custom: boolean }>
    /** null 表示恢复默认；会重启后端 */
    setDataDir(dir: string | null): Promise<BackendState>
  }
  /** 把异常交给主进程，由主窗口统一提示（悬浮字幕窗使用） */
  reportError(report: ErrorReport): void
  /** 主窗口：接收主进程 / 其它窗口上报的异常 */
  onError(cb: (report: ErrorReport) => void): () => void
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
