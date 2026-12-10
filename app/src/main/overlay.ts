import { app, BrowserWindow, ipcMain, screen } from 'electron'
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import type { OverlayState } from '../shared/realtime'

/**
 * Floating subtitle window: frameless, transparent, always on top, optionally click-through.
 * The main window owns the live session and pushes OverlayState here through the main process.
 */

let overlay: BrowserWindow | null = null
let lastState: OverlayState | null = null
let getMainWindow: () => BrowserWindow | null = () => null

const boundsFile = (): string => join(app.getPath('userData'), 'overlay-bounds.json')

function loadBounds(): Electron.Rectangle {
  try {
    const b = JSON.parse(readFileSync(boundsFile(), 'utf8')) as Electron.Rectangle
    // Only reuse if still visible on a connected display
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea
      return b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y
    })
    if (visible) return b
  } catch {
    /* first run */
  }
  const area = screen.getPrimaryDisplay().workArea
  const width = Math.min(960, Math.round(area.width * 0.6))
  const height = 170
  return { x: Math.round(area.x + (area.width - width) / 2), y: area.y + area.height - height - 48, width, height }
}

function saveBounds(): void {
  if (!overlay) return
  try {
    writeFileSync(boundsFile(), JSON.stringify(overlay.getBounds()))
  } catch {
    /* non-fatal */
  }
}

function notifyVisibility(): void {
  getMainWindow()?.webContents.send('overlay:visibility', !!overlay)
}

export function openOverlay(): void {
  if (overlay) {
    overlay.showInactive()
    return
  }
  overlay = new BrowserWindow({
    ...loadBounds(),
    minWidth: 320,
    minHeight: 80,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    title: 'Audioer Subtitles',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true
    }
  })
  // 'screen-saver' keeps it above full-screen video players and presentations
  overlay.setAlwaysOnTop(true, 'screen-saver')
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    void overlay.loadURL(`${process.env['ELECTRON_RENDERER_URL']}#/overlay`)
  } else {
    void overlay.loadFile(join(__dirname, '../renderer/index.html'), { hash: '/overlay' })
  }
  overlay.once('ready-to-show', () => overlay?.showInactive())
  overlay.webContents.on('did-finish-load', () => {
    if (lastState) overlay?.webContents.send('overlay:state', lastState)
  })
  // Keep our title (the shared index.html would rename it to 'Audioer')
  overlay.on('page-title-updated', (e) => e.preventDefault())
  overlay.on('moved', saveBounds)
  overlay.on('resized', saveBounds)
  overlay.on('closed', () => {
    overlay = null
    notifyVisibility()
  })
  notifyVisibility()
}

export function closeOverlay(): void {
  overlay?.close()
}

export function registerOverlayIpc(mainWindow: () => BrowserWindow | null): void {
  getMainWindow = mainWindow
  ipcMain.handle('overlay:set-open', (_e, open: boolean) => {
    if (open) openOverlay()
    else closeOverlay()
  })
  ipcMain.handle('overlay:is-open', () => !!overlay)
  ipcMain.on('overlay:state', (_e, state: OverlayState) => {
    lastState = state
    overlay?.webContents.send('overlay:state', state)
  })
  ipcMain.on('overlay:set-ignore-mouse', (e, ignore: boolean) => {
    // forward:true keeps mousemove flowing so the overlay can detect hover over its controls
    BrowserWindow.fromWebContents(e.sender)?.setIgnoreMouseEvents(ignore, { forward: true })
  })
}
