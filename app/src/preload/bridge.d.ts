import type { OverlayState } from '../shared/realtime'
import type { BackendState } from '../shared/backend'
import type { DownloadMode, DownloadSources, SourceCategory, SourceSpeed } from '../shared/download'
import type { ErrorReport } from '../shared/errors'
import type { UpdateError, UpdateSnapshot } from '../shared/update'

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
  /** 把主窗口显示到前面（最小化时恢复），用于需要用户回答的询问 */
  showWindow(): Promise<void>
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
  /** 关闭主窗口前调用 cb（保存内容、询问用户），返回 false 取消关闭；返回取消注册的函数 */
  onBeforeClose(cb: () => Promise<boolean>): () => void
  /** 以 AUDIOER_DEMO=1 启动：不运行后端，使用演示数据 */
  demo: boolean
  /** 托管后端（由主进程启动 / 重启 / 结束） */
  backend: {
    getState(): Promise<BackendState>
    onState(cb: (state: BackendState) => void): () => void
    getLogs(): Promise<string[]>
    restart(): Promise<void>
    /**
     * 打包版：按全局下载源设置安装 Python 运行环境（首次运行，约 5 GB），或增量更新需要更新的运行环境（应用升级改了依赖），
     * 完成后自动启动后端；full 为 true 时不做增量更新，整体重新安装到数据目录
     */
    installRuntime(sources: DownloadSources, full?: boolean): Promise<void>
    cancelInstall(): Promise<void>
    /** 测试直连与当前国内镜像的速度（约 10–20 秒），返回结果与推荐的模式 */
    measureMirrors(sources: DownloadSources): Promise<{ results: Record<DownloadMode, SourceSpeed>; recommended: DownloadMode }>
    getDataDir(): Promise<{ current: string; default: string; custom: boolean }>
    /** null 表示恢复默认；会重启后端。inside-app：所选目录在程序目录内，升级时会被删除，不能使用 */
    setDataDir(dir: string | null): Promise<{ ok: true } | { ok: false; reason: 'inside-app' }>
  }
  /** 下载源测速（设置页）：id 为 'direct'（官方源）或镜像 id，自定义 GitHub 代理时传前缀 */
  downloads: {
    probe(category: SourceCategory, id: string, githubCustom?: string): Promise<SourceSpeed>
  }
  /** 应用更新（主进程 updater.ts）：检查新版本、下载并校验安装程序、运行安装程序 */
  update: {
    get(): Promise<UpdateSnapshot>
    onState(cb: (snapshot: UpdateSnapshot) => void): () => void
    /** 手动检查（结果也会经 onState 推送） */
    check(): Promise<UpdateSnapshot>
    setAutoCheck(enabled: boolean): Promise<UpdateSnapshot>
    /** 下载安装程序（仅安装版）；githubProxy 为按下载源设置解析出的 GitHub 代理前缀，null 为直连 */
    download(githubProxy: string | null): Promise<UpdateSnapshot>
    cancelDownload(): Promise<void>
    /** 结束后端并以管理员权限运行安装程序，成功启动后应用退出 */
    install(): Promise<{ ok: boolean; error?: UpdateError }>
    /** 已提示过上次更新的结果 */
    ackNotice(): Promise<void>
    /** 在浏览器中打开 Release 页面（只允许本项目的地址，否则打开发布列表） */
    openPage(url?: string): Promise<void>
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
