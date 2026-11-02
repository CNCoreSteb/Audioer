import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, shell } from 'electron'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { MEDIA_EXTENSIONS } from '../shared/types'
import { handleMediaRequest, MEDIA_SCHEME } from './media-protocol'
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
  ipcMain.handle('dialog:open-media', async () => {
    if (!mainWindow) return []
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Media', extensions: [...MEDIA_EXTENSIONS.audio, ...MEDIA_EXTENSIONS.video] },
        { name: 'Audio', extensions: [...MEDIA_EXTENSIONS.audio] },
        { name: 'Video', extensions: [...MEDIA_EXTENSIONS.video] },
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

  ipcMain.handle('window:set-theme', (_e, theme: 'light' | 'dark') => {
    if (!mainWindow || process.platform === 'darwin') return
    mainWindow.setTitleBarOverlay({ ...titleBarColors[theme], height: TITLEBAR_HEIGHT })
    mainWindow.setBackgroundColor(theme === 'dark' ? '#09090b' : '#ffffff')
  })
}

app.whenReady().then(() => {
  protocol.handle(MEDIA_SCHEME, handleMediaRequest)
  registerIpc()
  registerOverlayIpc(() => mainWindow)
  registerRecordingIpc()
  registerSecretsIpc()
  registerSystemAudioCapture()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
