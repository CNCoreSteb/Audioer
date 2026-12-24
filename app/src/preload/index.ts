import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { OverlayState } from '../shared/realtime'
import type { BackendState } from '../shared/backend'
import type { ErrorReport } from '../shared/errors'
import type { UpdateSnapshot } from '../shared/update'
import type { AudioerBridge } from './bridge'

function listen<T>(channel: string, cb: (value: T) => void): () => void {
  const handler = (_e: Electron.IpcRendererEvent, value: T): void => cb(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

// 关闭窗口前的收尾（见 src/main/close-guard.ts）：先应答表示界面仍有响应，处理完再回报结果
let beforeClose: (() => Promise<boolean>) | null = null
let closing = false
ipcRenderer.on('app:before-close', async () => {
  ipcRenderer.send('app:close-ack')
  if (closing) return // 正在等用户选择
  closing = true
  let ok = true
  try {
    if (beforeClose) ok = await beforeClose()
  } catch {
    /* 收尾出错时不阻止关闭 */
  }
  closing = false
  ipcRenderer.send('app:close-result', ok)
})

const bridge: AudioerBridge = {
  platform: process.platform,
  openMediaFiles: (formats) => ipcRenderer.invoke('dialog:open-media', formats),
  saveTextFile: (args) => ipcRenderer.invoke('dialog:save-text', args),
  showItemInFolder: (path) => ipcRenderer.invoke('shell:show-item', path),
  setWindowTheme: (theme) => ipcRenderer.invoke('window:set-theme', theme),
  showWindow: () => ipcRenderer.invoke('window:show'),
  // File.path was removed from Electron; this is the supported way to get a dropped file's path.
  getPathForFile: (file) => webUtils.getPathForFile(file),
  saveRecording: (name, data) => ipcRenderer.invoke('recording:save', { name, data }),
  secrets: {
    set: (key, value) => ipcRenderer.invoke('secrets:set', key, value),
    has: (key) => ipcRenderer.invoke('secrets:has', key)
  },
  pushSecretsToBackend: (baseUrl) => ipcRenderer.invoke('secrets:push-to-backend', baseUrl),
  openDirectory: (title) => ipcRenderer.invoke('dialog:open-directory', title),
  openGgufFile: (title) => ipcRenderer.invoke('dialog:open-gguf', title),
  openDir: (path) => ipcRenderer.invoke('shell:open-dir', path),
  onBeforeClose: (cb) => {
    beforeClose = cb
    return () => {
      if (beforeClose === cb) beforeClose = null
    }
  },
  // 同步读取，渲染进程初始化时就要决定用哪种后端实现
  demo: ipcRenderer.sendSync('app:is-demo-sync') === true,
  backend: {
    getState: () => ipcRenderer.invoke('backend:get-state'),
    onState: (cb) => listen<BackendState>('backend:state', cb),
    getLogs: () => ipcRenderer.invoke('backend:get-logs'),
    restart: () => ipcRenderer.invoke('backend:restart'),
    installRuntime: (sources, full) => ipcRenderer.invoke('backend:install-runtime', sources, full),
    cancelInstall: () => ipcRenderer.invoke('backend:cancel-install'),
    measureMirrors: (sources) => ipcRenderer.invoke('backend:measure-mirrors', sources),
    getDataDir: () => ipcRenderer.invoke('backend:get-data-dir'),
    setDataDir: (dir) => ipcRenderer.invoke('backend:set-data-dir', dir)
  },
  downloads: {
    probe: (category, id, githubCustom) => ipcRenderer.invoke('downloads:probe', category, id, githubCustom)
  },
  update: {
    get: () => ipcRenderer.invoke('update:get'),
    onState: (cb) => listen<UpdateSnapshot>('update:state', cb),
    check: () => ipcRenderer.invoke('update:check'),
    setAutoCheck: (enabled) => ipcRenderer.invoke('update:set-auto-check', enabled),
    download: (githubProxy) => ipcRenderer.invoke('update:download', githubProxy),
    cancelDownload: () => ipcRenderer.invoke('update:cancel-download'),
    install: () => ipcRenderer.invoke('update:install'),
    ackNotice: () => ipcRenderer.invoke('update:ack-notice'),
    openPage: (url) => ipcRenderer.invoke('update:open-page', url)
  },
  reportError: (report) => ipcRenderer.send('error:report', report),
  onError: (cb) => listen<ErrorReport>('error:show', cb),
  overlay: {
    setOpen: (open) => ipcRenderer.invoke('overlay:set-open', open),
    isOpen: () => ipcRenderer.invoke('overlay:is-open'),
    onVisibility: (cb) => listen<boolean>('overlay:visibility', cb),
    pushState: (state) => ipcRenderer.send('overlay:state', state),
    onState: (cb) => listen<OverlayState>('overlay:state', cb),
    setIgnoreMouse: (ignore) => ipcRenderer.send('overlay:set-ignore-mouse', ignore)
  }
}

contextBridge.exposeInMainWorld('audioer', bridge)
