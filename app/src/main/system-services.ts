import { app, desktopCapturer, ipcMain, safeStorage, session } from 'electron'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * System audio capture: the renderer calls getDisplayMedia({audio:true, video:true}); we answer with the
 * primary screen plus WASAPI loopback audio (Windows only) and the renderer discards the video track.
 */
export function registerSystemAudioCapture(): void {
  session.defaultSession.setDisplayMediaRequestHandler(
    (_request, callback) => {
      desktopCapturer
        .getSources({ types: ['screen'] })
        .then((sources) => {
          if (!sources[0]) return callback(null)
          callback({ video: sources[0], audio: process.platform === 'win32' ? 'loopback' : undefined })
        })
        .catch(() => callback(null))
    },
    { useSystemPicker: false }
  )
}

/** Live-session recordings are written to <userData>/recordings so they can be reopened in the editor. */
export function registerRecordingIpc(): void {
  ipcMain.handle('recording:save', async (_e, args: { name: string; data: Uint8Array }) => {
    const dir = join(app.getPath('userData'), 'recordings')
    await mkdir(dir, { recursive: true })
    const safeName = args.name.replace(/[\\/:*?"<>|]/g, '_')
    const path = join(dir, safeName)
    await writeFile(path, args.data)
    return path
  })
}

/**
 * API keys for cloud translation, encrypted with the OS keychain (DPAPI on Windows).
 * The renderer can set / clear / check keys but never read them back; the backend gets them from main.
 */
const secretsFile = (): string => join(app.getPath('userData'), 'secrets.json')

async function readSecrets(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(secretsFile(), 'utf8')) as Record<string, string>
  } catch {
    return {}
  }
}

export async function getSecret(key: string): Promise<string | null> {
  const enc = (await readSecrets())[key]
  if (!enc) return null
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'))
  } catch {
    return null
  }
}

export function registerSecretsIpc(): void {
  ipcMain.handle('secrets:set', async (_e, key: string, value: string | null) => {
    const all = await readSecrets()
    if (value) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption is not available')
      all[key] = safeStorage.encryptString(value).toString('base64')
    } else {
      delete all[key]
    }
    await writeFile(secretsFile(), JSON.stringify(all))
  })
  ipcMain.handle('secrets:has', async (_e, key: string) => !!(await readSecrets())[key])
}
