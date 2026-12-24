import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({ userData: '', isPackaged: true }))
vi.mock('electron', () => ({
  app: {
    getPath: () => electron.userData,
    getAppPath: () => electron.userData,
    get isPackaged() {
      return electron.isPackaged
    }
  }
}))

let dir: string
const execPath = process.execPath

beforeEach(() => {
  vi.resetModules()
  dir = mkdtempSync(join(tmpdir(), 'audioer-config-'))
  electron.userData = join(dir, 'user')
  electron.isPackaged = true
  mkdirSync(electron.userData)
  process.execPath = join(dir, 'app', 'Audioer.exe')
})

afterEach(() => {
  process.execPath = execPath
  rmSync(dir, { recursive: true, force: true })
})

describe('isUnsafeDataDir', () => {
  it('rejects folders the installer deletes on upgrade, except data', async () => {
    const { isUnsafeDataDir } = await import('../config')
    const app = join(dir, 'app')
    for (const p of [app, join(app, 'models'), join(app, 'runtime', 'x'), join(app, 'data2'), join(app, '..foo')]) {
      expect(isUnsafeDataDir(p), p).toBe(true)
    }
    for (const p of [join(app, 'data'), join(app, 'data', 'sub'), dir, join(dir, 'app2'), join(dir, 'other')]) {
      expect(isUnsafeDataDir(p), p).toBe(false)
    }
  })

  it.runIf(process.platform === 'win32')('ignores case and handles other drives', async () => {
    const { isUnsafeDataDir } = await import('../config')
    expect(isUnsafeDataDir(join(dir, 'APP', 'Models'))).toBe(true)
    expect(isUnsafeDataDir(join(dir, 'APP', 'DATA'))).toBe(false)
    expect(isUnsafeDataDir('Q:/audioer')).toBe(false)
  })

  it('allows any folder in development', async () => {
    electron.isPackaged = false
    const { isUnsafeDataDir } = await import('../config')
    expect(isUnsafeDataDir(join(dir, 'app'))).toBe(false)
  })
})

describe('installedRuntimeDir', () => {
  it('keeps using the existing runtime after the data directory changes', async () => {
    const { defaultDataDir, saveConfig } = await import('../config')
    const { installedRuntimeDir, keepRuntimeDir } = await import('../runtime')
    const original = join(defaultDataDir(), 'runtime')
    const moved = join(dir, 'elsewhere')

    keepRuntimeDir() // 还没有安装过运行环境：不记录
    saveConfig({ dataDir: moved })
    expect(installedRuntimeDir()).toBe(join(moved, 'runtime'))

    saveConfig({ dataDir: undefined })
    mkdirSync(original, { recursive: true })
    keepRuntimeDir()
    saveConfig({ dataDir: moved })
    expect(installedRuntimeDir()).toBe(original)

    rmSync(original, { recursive: true }) // 用户删除了旧的数据目录
    expect(installedRuntimeDir()).toBe(join(moved, 'runtime'))
  })
})
