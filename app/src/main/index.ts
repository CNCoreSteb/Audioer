import { app, BrowserWindow, dialog, ipcMain, nativeTheme, net, protocol, shell } from 'electron'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { mediaExtensions } from '../shared/media'
import { handleMediaRequest, MEDIA_SCHEME } from './media-protocol'
import { BackendManager } from './backend'
import { installMainErrorHandlers, sendErrorToRenderer, watchWindow } from './errors'
import { makeReport } from '../shared/errors'
import { describeRuntimeSources, keepRuntimeDir, measureMirrors, RuntimeInstaller } from './runtime'
import { probeSource } from './source-probe'
import { DEFAULT_MIRRORS, normalizeProxyPrefix, probeTarget, resolveSources, type DownloadSources, type SourceCategory } from '../shared/download'
import { RELEASES_PAGE, UPDATE_FEED, type UpdateMode } from '../shared/update'
import { launchInstallerElevated, Updater } from './updater'
import { dataDir, defaultDataDir, getConfig, isUnsafeDataDir, saveConfig } from './config'
import { CloseGuard } from './close-guard'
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
/** 关闭主窗口前让界面保存未写入的内容（每个主窗口一个，见 close-guard.ts） */
let closeGuard: CloseGuard | null = null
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
  const win = mainWindow
  const guard = new CloseGuard({
    ask: () => {
      if (win.webContents.isCrashed() || win.webContents.isLoadingMainFrame()) return false
      win.webContents.send('app:before-close')
      return true
    },
    close: () => {
      if (!win.isDestroyed()) win.close()
    }
  })
  closeGuard = guard
  win.on('close', (e) => {
    if (!guard.onClose()) e.preventDefault()
  })
  // Windows 注销 / 关机时不会触发应用的退出事件：在这里正常结束后端，正在处理的任务下次启动时继续
  win.on('session-end', () => backend.stopSync())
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

/** 把主窗口显示到前面 */
function showMainWindow(): void {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function registerIpc(): void {
  ipcMain.handle('window:show', showMainWindow)
  // 悬浮字幕窗使用同一份 preload：只接受主窗口的应答
  ipcMain.on('app:close-ack', (e) => {
    if (e.sender === mainWindow?.webContents) closeGuard?.ack()
  })
  ipcMain.on('app:close-result', (e, ok: unknown) => {
    if (e.sender === mainWindow?.webContents) closeGuard?.result(ok === true)
  })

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
      // JSON 不能带 BOM：多数解析器（JSON.parse、Python json.load）会报错
      const bom = /\.json$/i.test(result.filePath) ? '' : '\ufeff'
      await writeFile(result.filePath, bom + args.content, 'utf8')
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
  ipcMain.handle('backend:install-runtime', (_e, sources: DownloadSources, full?: boolean) => backend.installRuntime(sources, full === true))
  ipcMain.handle('backend:cancel-install', () => backend.cancelInstall())
  ipcMain.handle('backend:measure-mirrors', (_e, sources: DownloadSources) => measureMirrors(sources))
  // 设置页逐个镜像测速；id 为 'direct'（官方源）或镜像 id，自定义 GitHub 代理无效时直接返回不可用
  ipcMain.handle('downloads:probe', (_e, category: SourceCategory, id: string, githubCustom?: string) => {
    const target = probeTarget(category, id, githubCustom)
    return target ? probeSource(target) : { ok: false, error: 'invalid' }
  })
  ipcMain.handle('backend:get-data-dir', () => ({ current: dataDir(), default: defaultDataDir(), custom: !!getConfig().dataDir }))
  // dir 为 null 表示恢复默认；修改后重启后端生效（已有模型不会自动迁移，运行环境留在原处继续使用）
  ipcMain.handle('backend:set-data-dir', async (_e, dir: string | null) => {
    if (dir && isUnsafeDataDir(dir)) return { ok: false, reason: 'inside-app' }
    if (dir) mkdirSync(dir, { recursive: true })
    if (app.isPackaged) keepRuntimeDir()
    saveConfig({ dataDir: dir || undefined })
    if (backend.getState().managed) await backend.restart()
    return { ok: true }
  })
}

/**
 * 当前程序的更新方式：打包版 exe 旁有卸载程序（Uninstall Audioer.exe）即安装版，否则为便携版；未打包为开发环境。
 * AUDIOER_UPDATE_MODE（仅开发环境）可指定 installer / portable，供端到端测试走对应的界面与下载流程。
 */
function updateMode(): UpdateMode {
  if (!app.isPackaged) {
    const forced = process.env['AUDIOER_UPDATE_MODE']
    return forced === 'installer' || forced === 'portable' ? forced : 'dev'
  }
  return existsSync(join(dirname(process.execPath), 'Uninstall Audioer.exe')) ? 'installer' : 'portable'
}

/** 应用更新（检查 / 下载 / 安装，见 updater.ts）；状态变化推送给主窗口 */
function registerUpdateIpc(): void {
  const userData = app.getPath('userData')
  const updater = new Updater({
    current: app.getVersion(),
    mode: updateMode(),
    // AUDIOER_UPDATE_FEED：检查新版本的接口地址（端到端测试指向本地模拟服务）
    feedUrl: process.env['AUDIOER_UPDATE_FEED'] || UPDATE_FEED,
    // Chromium 网络栈：与浏览器一致地使用系统代理与证书；不读写 HTTP 缓存，每次都取最新信息
    fetch: (url, init) => net.fetch(url, { ...init, cache: 'no-store' }),
    downloadDir: join(userData, 'updates'),
    pendingFile: join(userData, 'update-pending.json'),
    autoCheck: getConfig().autoCheckUpdates !== false,
    saveAutoCheck: (enabled) => saveConfig({ autoCheckUpdates: enabled }),
    launchInstaller: launchInstallerElevated,
    // 安装程序会替换程序文件：先结束后端（附带的 Python 与 llama-server 会占用文件）
    beforeInstall: async () => {
      // 更新应用会结束正在进行的安装（已下载的几 GB 作废），安装程序还可能与它同时改动 runtime 目录
      if (backend.getState().status === 'installing') {
        throw new Error('正在安装运行环境，请等它完成（或先取消）后再更新应用')
      }
      // 旧版本允许把数据目录设在程序目录内：升级会删除它，必须先移走
      if (isUnsafeDataDir(dataDir())) {
        throw new Error(`数据目录 ${dataDir()} 位于程序目录内，更新时会被删除。请先把它移到别处，并在“设置 → 后端”中更改数据目录`)
      }
      closeOverlay()
      await backend.stop()
    },
    afterInstallCancelled: async () => {
      // 只恢复被 beforeInstall 结束的后端；等待或正在安装运行环境时没有后端需要恢复
      if (!demoMode && backend.getState().status === 'stopped') await backend.start()
    },
    quit: () => {
      closeGuard?.allow() // 界面在开始安装前已经收尾过
      app.quit()
    }
  })
  updater.onChange((snapshot) => mainWindow?.webContents.send('update:state', snapshot))
  ipcMain.handle('update:get', () => updater.snapshot())
  ipcMain.handle('update:check', () => updater.check({ manual: true }))
  ipcMain.handle('update:set-auto-check', (_e, enabled: unknown) => updater.setAutoCheck(enabled === true))
  // 渲染进程传入按下载源设置解析出的 GitHub 代理前缀（null 为直连），这里再校验一次
  ipcMain.handle('update:download', (_e, proxy: unknown) =>
    updater.download(typeof proxy === 'string' ? normalizeProxyPrefix(proxy) : null)
  )
  ipcMain.handle('update:cancel-download', () => updater.cancelDownload())
  ipcMain.handle('update:install', () => updater.install())
  ipcMain.handle('update:ack-notice', () => updater.ackNotice())
  // 只打开本项目的 Release 页面
  ipcMain.handle('update:open-page', (_e, url: unknown) =>
    shell.openExternal(typeof url === 'string' && url.startsWith(`${RELEASES_PAGE}/`) ? url : RELEASES_PAGE)
  )
  updater.startAutoCheck()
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
} else if (!app.requestSingleInstanceLock()) {
  // 同一用户数据目录只运行一个：两个实例会互相结束对方的后端，并同时改写任务记录与设置。
  // 已在运行的实例收到 second-instance 后把窗口显示到前面
  console.log('[audioer] 已有一个 Audioer 正在运行，本次启动退出')
  app.quit()
} else {
  app.on('second-instance', showMainWindow)
  app
    .whenReady()
    .then(() => {
      // 启动步骤逐个兜底：任何一步抛出都不能阻止创建主窗口，否则应用只剩进程、没有窗口，用户以为没有打开
      // （更新后重新打开时曾因此出错）。错误先缓存，主窗口加载完成后弹出提示（见 errors.ts）
      const step = (name: string, fn: () => void): void => {
        try {
          fn()
        } catch (err) {
          sendErrorToRenderer(makeReport('main', err, `启动步骤 ${name} 失败，相关功能可能不可用`))
        }
      }
      step('registerMediaProtocol', () => protocol.handle(MEDIA_SCHEME, handleMediaRequest))
      step('registerIpc', registerIpc)
      step('registerOverlayIpc', () => registerOverlayIpc(() => mainWindow))
      step('registerRecordingIpc', registerRecordingIpc)
      step('registerSecretsIpc', registerSecretsIpc)
      step('registerSystemAudioCapture', registerSystemAudioCapture)
      step('registerBackendIpc', registerBackendIpc)
      step('registerUpdateIpc', registerUpdateIpc)
      createWindow()
      if (!demoMode) void backend.start()

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow()
      })
    })
    .catch((err: unknown) => {
      const report = makeReport('main', err)
      if (mainWindow) return sendErrorToRenderer(report)
      // 连主窗口都没能创建：没有界面可以提示，用原生对话框说明后退出，不留下没有窗口的进程
      console.error(report.detail)
      dialog.showErrorBox('Audioer', `启动失败：\n\n${report.detail}`)
      app.exit(1)
    })
}

// 退出时结束托管的后端（含其下载子进程）。不用 before-quit：它早于窗口关闭，此时界面还要用后端保存内容，
// 用户也可能取消关闭
app.on('will-quit', () => backend.stopSync())

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
