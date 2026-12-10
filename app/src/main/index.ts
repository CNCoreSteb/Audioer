import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, shell } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { mediaExtensions } from '../shared/media'
import { handleMediaRequest, MEDIA_SCHEME } from './media-protocol'
import { BackendManager } from './backend'
import { installMainErrorHandlers, watchWindow } from './errors'
import { describeRuntimeSources, measureMirrors, RuntimeInstaller } from './runtime'
import { probeSource } from './source-probe'
import { DEFAULT_MIRRORS, probeTarget, resolveSources, type DownloadSources, type SourceCategory } from '../shared/download'
import { dataDir, defaultDataDir, getConfig, saveConfig } from './config'
import { closeOverlay, registerOverlayIpc } from './overlay'
import { registerRecordingIpc, registerSecretsIpc, registerSystemAudioCapture } from './system-services'

// Must run before app 'ready'. `stream` enables range requests so <video> can seek.
protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_SCHEME,
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true }
  }
])

const TITLEBAR_HEIGHT = 44

const titleBarColors = {
  light: { color: '#00000000', symbolColor: '#3f3f46' },
  dark: { color: '#00000000', symbolColor: '#d4d4d8' }
}

let mainWindow: BrowserWindow | null = null
const backend = new BackendManager()
// AUDIOER_DEMO=1：不启动后端，界面使用演示数据（UI 开发、无 GPU 环境、界面自动化测试）
const demoMode = process.env['AUDIOER_DEMO'] === '1'

// 全局异常兜底（命令行安装模式下异常走退出码与标准输出，不安装）
if (!process.argv.some((a) => a.startsWith('--install-runtime='))) installMainErrorHandlers(() => mainWindow)

function createWindow(): void {
  const dark = nativeTheme.shouldUseDarkColors
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: dark ? '#09090b' : '#ffffff',
    title: 'Audioer',
    // 打包版的窗口 / 任务栏图标默认取自 exe（electron-builder 已写入）；开发时 exe 是 electron.exe，需单独指定
    ...(app.isPackaged ? {} : { icon: join(__dirname, '../../resources/icon.ico') }),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      ...(dark ? titleBarColors.dark : titleBarColors.light),
      height: TITLEBAR_HEIGHT
    },
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())
  watchWindow(mainWindow)
  // The overlay is a child of the session, not of the window: close it with the main window
  mainWindow.on('closed', () => {
    mainWindow = null
    closeOverlay()
  })

  // Open external links in the default browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function registerIpc(): void {
  // 渲染进程传入当前可添加的格式（含后端格式处理器声明的格式）；不传或不合法时用内置格式
  ipcMain.handle('dialog:open-media', async (_e, formats?: { audio?: unknown; video?: unknown }) => {
    if (!mainWindow) return []
    const exts = (list: unknown, fallback: string[]): string[] => {
      const valid = Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string' && /^[a-z0-9]{1,16}$/.test(x)) : []
      return valid.length ? valid : fallback
    }
    const audio = exts(formats?.audio, mediaExtensions('audio'))
    const video = exts(formats?.video, mediaExtensions('video'))
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Media', extensions: [...audio, ...video] },
        { name: 'Audio', extensions: audio },
        { name: 'Video', extensions: video },
        { name: 'All files', extensions: ['*'] }
      ]
    })
    return result.canceled ? [] : result.filePaths
  })

  ipcMain.handle(
    'dialog:save-text',
    async (_e, args: { defaultPath: string; content: string; filters: Electron.FileFilter[] }) => {
      if (!mainWindow) return null
      const result = await dialog.showSaveDialog(mainWindow, {
        defaultPath: args.defaultPath,
        filters: args.filters
      })
      if (result.canceled || !result.filePath) return null
      // BOM keeps CJK subtitles readable in legacy Windows players / Notepad.
      await writeFile(result.filePath, '﻿' + args.content, 'utf8')
      return result.filePath
    }
  )

  ipcMain.handle('shell:show-item', (_e, path: string) => shell.showItemInFolder(path))

  // 只允许打开已存在的目录（模型目录、数据目录等）
  ipcMain.handle('shell:open-dir', async (_e, path: string) => {
    if (typeof path === 'string' && existsSync(path) && statSync(path).isDirectory()) await shell.openPath(path)
  })

  ipcMain.handle('dialog:open-directory', async (_e, title?: string) => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, { title, properties: ['openDirectory', 'createDirectory'] })
    return result.canceled ? null : result.filePaths[0]
  })

  // 选择要导入的 GGUF 翻译模型（只返回路径，由后端校验并原地引用）
  ipcMain.handle('dialog:open-gguf', async (_e, title?: string) => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      title: typeof title === 'string' ? title : undefined,
      properties: ['openFile'],
      filters: [{ name: 'GGUF', extensions: ['gguf'] }]
    })
    return result.canceled ? null : result.filePaths[0]
  })

  ipcMain.handle('window:set-theme', (_e, theme: 'light' | 'dark') => {
    if (!mainWindow || process.platform === 'darwin') return
    mainWindow.setTitleBarOverlay({ ...titleBarColors[theme], height: TITLEBAR_HEIGHT })
    mainWindow.setBackgroundColor(theme === 'dark' ? '#09090b' : '#ffffff')
  })
}

function registerBackendIpc(): void {
  backend.onState((state) => mainWindow?.webContents.send('backend:state', state))
  ipcMain.handle('backend:get-state', () => backend.getState())
  ipcMain.on('app:is-demo-sync', (e) => {
    e.returnValue = demoMode
  })
  ipcMain.handle('backend:get-logs', () => backend.getLogs())
  ipcMain.handle('backend:restart', () => backend.restart())
  // 下载源由渲染进程的全局设置传入，主进程只按登记的镜像解析（见 shared/download.ts）
  ipcMain.handle('backend:install-runtime', (_e, sources: DownloadSources) => backend.installRuntime(sources))
  ipcMain.handle('backend:cancel-install', () => backend.cancelInstall())
  ipcMain.handle('backend:measure-mirrors', (_e, sources: DownloadSources) => measureMirrors(sources))
  // 设置页逐个镜像测速；id 为 'direct'（官方源）或镜像 id，自定义 GitHub 代理无效时直接返回不可用
  ipcMain.handle('downloads:probe', (_e, category: SourceCategory, id: string, githubCustom?: string) => {
    const target = probeTarget(category, id, githubCustom)
    return target ? probeSource(target) : { ok: false, error: 'invalid' }
  })
  ipcMain.handle('backend:get-data-dir', () => ({ current: dataDir(), default: defaultDataDir(), custom: !!getConfig().dataDir }))
  // dir 为 null 表示恢复默认；修改后重启后端生效（已有模型不会自动迁移）
  ipcMain.handle('backend:set-data-dir', async (_e, dir: string | null) => {
    if (dir) mkdirSync(dir, { recursive: true })
    saveConfig({ dataDir: dir || undefined })
    if (backend.getState().managed) await backend.restart()
    return backend.getState()
  })
}

/**
 * 命令行安装模式（打包完整版时预装运行环境）：
 *   Audioer.exe --install-runtime=<目录> [--mirror=auto|official|china]（默认 auto：测速后选更快的源；
 *   official 为直连官方源，china 为默认的国内镜像组合，见 shared/download.ts 的 DEFAULT_MIRRORS）
 * 用与首次运行完全相同的安装逻辑把运行环境装到指定目录，然后退出（退出码 0 表示成功）。
 */
const installArg = process.argv.find((a) => a.startsWith('--install-runtime='))
if (installArg) {
  const target = installArg.slice('--install-runtime='.length)
  const mirrorArg = process.argv.find((a) => a.startsWith('--mirror='))?.slice('--mirror='.length) ?? 'auto'
  void app.whenReady().then(async () => {
    const log = (line: string): void => void process.stdout.write(line + '\n')
    try {
      const settings: DownloadSources = { mode: mirrorArg === 'official' ? 'direct' : 'mirror', ...DEFAULT_MIRRORS }
      if (mirrorArg !== 'official' && mirrorArg !== 'china') {
        const { results, recommended } = await measureMirrors(settings)
        for (const [mode, r] of Object.entries(results)) {
          log(`[audioer] 测速 ${mode}：${r.ok ? `${r.mbps?.toFixed(1)} MB/s，延迟 ${r.latencyMs} ms` : `不可用（${r.error}）`}`)
        }
        settings.mode = recommended
      }
      const sources = resolveSources(settings)
      log(`[audioer] 使用下载源：${settings.mode === 'direct' ? '直连官方源' : '国内镜像'}（${describeRuntimeSources(sources)}）`)
      await new RuntimeInstaller().install(sources, log, (p) => log(`[progress] stage=${p.stage} downloaded=${Math.round(p.downloadedMB)}MB`), target)
      app.exit(0)
    } catch (err) {
      log(`[audioer] 安装失败：${(err as Error).message}`)
      app.exit(1)
    }
  })
} else app.whenReady().then(() => {
  protocol.handle(MEDIA_SCHEME, handleMediaRequest)
  registerIpc()
  registerOverlayIpc(() => mainWindow)
  registerRecordingIpc()
  registerSecretsIpc()
  registerSystemAudioCapture()
  registerBackendIpc()
  createWindow()
  if (!demoMode) void backend.start()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// 退出时结束托管的后端（含其下载子进程）
app.on('before-quit', () => backend.stopSync())

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
