import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * 主进程持久化配置（userData/audioer-config.json）。
 * 数据目录必须在启动后端之前确定，所以放在主进程而不是渲染进程的 localStorage 中。
 */
interface AppConfig {
  /** 自定义数据目录；为空表示使用默认（运行目录下的 data/） */
  dataDir?: string
  /** 后端端口 */
  port: number
  /** 本应用启动的后端实例标识，用于识别上次未正常退出时遗留的后端进程 */
  instance: string
}

const file = (): string => join(app.getPath('userData'), 'audioer-config.json')

let cache: AppConfig | null = null

export function getConfig(): AppConfig {
  if (cache) return cache
  let stored: Partial<AppConfig> = {}
  try {
    stored = JSON.parse(readFileSync(file(), 'utf8')) as Partial<AppConfig>
  } catch {
    /* 首次运行 */
  }
  cache = { port: 8765, instance: randomUUID(), ...stored }
  if (!stored.instance) saveConfig({})
  return cache
}

export function saveConfig(patch: Partial<AppConfig>): AppConfig {
  cache = { ...getConfig(), ...patch }
  writeFileSync(file(), JSON.stringify(cache, null, 2))
  return cache
}

/** 运行目录：打包后为 exe 所在目录，开发时为仓库根目录（app/ 的上一级）。 */
export function runDir(): string {
  return app.isPackaged ? dirname(process.execPath) : resolve(app.getAppPath(), '..')
}

/**
 * 是否为安装版（NSIS）。安装目录里会有卸载程序；卸载 / 升级会清空安装目录，
 * 所以安装版的默认数据目录不能放在运行目录下。
 */
export function isInstalled(): boolean {
  return app.isPackaged && existsSync(join(dirname(process.execPath), `Uninstall ${app.getName()}.exe`))
}

/** 默认数据目录：便携版 / 开发时为运行目录下的 data/；安装版为 %LOCALAPPDATA%\Audioer\data。 */
export function defaultDataDir(): string {
  if (isInstalled()) {
    const local = process.env['LOCALAPPDATA'] || app.getPath('appData')
    return join(local, 'Audioer', 'data')
  }
  return join(runDir(), 'data')
}

export function dataDir(): string {
  return getConfig().dataDir || defaultDataDir()
}

/** 开发时的后端项目目录（仓库中的 backend/），用 uv run 启动；打包版见 runtime.ts。 */
export function backendDir(): string | null {
  const dir = resolve(app.getAppPath(), '..', 'backend')
  return existsSync(join(dir, 'pyproject.toml')) ? dir : null
}
