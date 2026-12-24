import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * 主进程持久化配置（userData/audioer-config.json）。
 * 数据目录必须在启动后端之前确定，所以放在主进程而不是渲染进程的 localStorage 中。
 */
interface AppConfig {
  /** 自定义数据目录；为空表示使用默认（运行目录下的 data/） */
  dataDir?: string
  /** 运行环境的位置：更改数据目录时记下原来的位置继续使用，不必重新下载（约 3 GB）；为空表示 <数据目录>/runtime */
  runtimeDir?: string
  /** 后端端口 */
  port: number
  /** 本应用启动的后端实例标识，用于识别上次未正常退出时遗留的后端进程 */
  instance: string
  /** 自动检查更新（默认开启；测试配置中关闭，见 scripts/test-profile.mjs） */
  autoCheckUpdates?: boolean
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
 * 默认数据目录：运行目录下的 data/（便携版为解压目录，安装版为安装目录，开发时为仓库根目录）。
 * 安装版为全机安装（默认在 Program Files 下），安装程序给 data\ 开放普通用户的写权限，
 * 卸载与升级时保留 data\（见 resources/installer.nsh）。不使用 %LOCALAPPDATA%。
 */
export function defaultDataDir(): string {
  return join(runDir(), 'data')
}

export function dataDir(): string {
  return getConfig().dataDir || defaultDataDir()
}

/** child 是否为 parent 本身或位于其中（Windows 上不区分大小写） */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * 不能用作数据目录的位置：打包版的程序目录内、默认的 data\ 之外。
 * 安装版升级与卸载时会清空安装目录，只保留 data\（见 resources/installer.nsh），放在别处的模型与任务记录会被删除。
 */
export function isUnsafeDataDir(dir: string): boolean {
  return app.isPackaged && isInside(runDir(), dir) && !isInside(defaultDataDir(), dir)
}

/** 开发时的后端项目目录（仓库中的 backend/），用 uv run 启动；打包版见 runtime.ts。 */
export function backendDir(): string | null {
  const dir = resolve(app.getAppPath(), '..', 'backend')
  return existsSync(join(dir, 'pyproject.toml')) ? dir : null
}
