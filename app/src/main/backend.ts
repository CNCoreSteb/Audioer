import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { app } from 'electron'
import type { BackendState } from '../shared/backend'
import { resolveSources, type DownloadSources } from '../shared/download'
import { backendDir, dataDir, getConfig } from './config'
import { backendCommand, describeRuntimeSources, findRuntime, installedRuntimeDir, RuntimeInstaller } from './runtime'

export type { BackendState }

/**
 * 托管 Python 后端：应用启动时用 uv 拉起，退出时连同子进程一起结束。
 *
 * - 端口上已有其他人启动的后端（例如开发时手动 `uv run audioer-backend`）：直接复用，状态为 external
 * - 端口上是本应用上次没能正常结束的后端（health.instance 相同）：先结束它再重新启动
 * - 开发时用 `uv run` 启动（首次会自动同步依赖）；打包版用附带的 Python 启动，
 *   运行环境未安装时进入 setup 状态，由界面引导用户选择下载源后调用 installRuntime()
 */

interface Health {
  status: string
  pid?: number
  instance?: string
  dataDir?: string
}

const LOG_LIMIT = 400
const HEALTH_INTERVAL = 500

async function probe(url: string, timeoutMs = 1200): Promise<Health | null> {
  try {
    const res = await fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok ? ((await res.json()) as Health) : null
  } catch {
    return null
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 结束整个进程树（uv -> 启动器 -> python -> 下载子进程）。 */
function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      process.kill(-pid, 'SIGTERM') // 子进程以 detached 启动，自成进程组
    }
  } catch {
    /* 进程已经不存在 */
  }
}

export class BackendManager {
  private child: ChildProcess | null = null
  private log: string[] = []
  private stopping = false
  private listeners = new Set<(s: BackendState) => void>()
  private state: BackendState
  private installer = new RuntimeInstaller()

  constructor() {
    this.state = { status: 'stopped', url: this.url, managed: true, dataDir: dataDir() }
  }

  get url(): string {
    return `http://127.0.0.1:${getConfig().port}`
  }

  getState(): BackendState {
    return this.state
  }

  getLogs(): string[] {
    return this.log
  }

  onState(cb: (s: BackendState) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  private set(patch: Partial<BackendState>): void {
    this.state = { ...this.state, ...patch }
    if (patch.status && patch.status !== 'error') delete this.state.error
    for (const cb of this.listeners) cb(this.state)
  }

  private appendLog(text: string): void {
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) this.log.push(line)
    }
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT)
  }

  async start(): Promise<void> {
    if (this.child || this.state.status === 'starting' || this.state.status === 'installing') return
    this.stopping = false
    this.set({ status: 'starting', url: this.url, managed: true, dataDir: dataDir() })

    const existing = await probe(this.url)
    if (existing) {
      if (existing.instance && existing.instance === getConfig().instance && existing.pid) {
        this.appendLog(`[audioer] 发现上次遗留的后端进程（pid ${existing.pid}），正在结束…`)
        killTree(existing.pid)
        for (let i = 0; i < 20 && (await probe(this.url, 500)); i++) await sleep(250)
      } else {
        this.appendLog(`[audioer] 端口上已有后端在运行，直接使用：${this.url}`)
        this.set({ status: 'external', managed: false, dataDir: existing.dataDir ?? '' })
        return
      }
    }

    const data = dataDir()
    try {
      mkdirSync(data, { recursive: true })
    } catch (err) {
      this.set({ status: 'error', error: `无法创建数据目录 ${data}：${(err as Error).message}` })
      return
    }

    // 打包版：用附带的 Python + 已安装的运行环境启动；开发时用 uv run 启动仓库中的 backend/
    let command: string
    let args: string[]
    let cwd: string
    let extraEnv: Record<string, string> = {}
    if (app.isPackaged) {
      const runtime = findRuntime()
      if (!runtime) {
        this.set({ status: 'setup', install: { stage: 1, downloadedMB: 0, startedAt: 0, target: installedRuntimeDir() } })
        return
      }
      const cmd = backendCommand(runtime)
      command = cmd.command
      args = cmd.args
      cwd = data
      extraEnv = cmd.env
    } else {
      const dir = backendDir()
      if (!dir) {
        this.set({ status: 'error', error: '找不到后端程序目录（backend/）' })
        return
      }
      command = process.env['AUDIOER_UV'] || 'uv'
      args = ['run', '--project', dir, '--extra', 'qwen', 'audioer-backend']
      cwd = dir
    }

    this.appendLog(`[audioer] 启动后端：${command} ${args.join(' ')}（数据目录 ${data}）`)
    const child = spawn(command, args, {
      cwd,
      env: {
        ...process.env,
        ...extraEnv,
        AUDIOER_DATA_DIR: data,
        AUDIOER_PORT: String(getConfig().port),
        AUDIOER_INSTANCE: getConfig().instance,
        // Windows 控制台默认 GBK；统一用 UTF-8 输出，日志才能正确显示中文
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1'
      },
      windowsHide: true,
      detached: process.platform !== 'win32'
    })
    this.child = child
    child.stdout?.on('data', (d: Buffer) => this.appendLog(d.toString('utf8')))
    child.stderr?.on('data', (d: Buffer) => this.appendLog(d.toString('utf8')))
    child.on('error', (err: NodeJS.ErrnoException) => {
      this.child = null
      this.set({
        status: 'error',
        error:
          err.code === 'ENOENT'
            ? '未找到 uv，请先安装 uv（https://docs.astral.sh/uv/）后重启后端'
            : `无法启动后端：${err.message}`
      })
    })
    child.on('exit', (code) => {
      this.child = null
      if (this.stopping) {
        this.set({ status: 'stopped' })
      } else {
        const last = this.log.slice(-3).join(' / ')
        this.set({ status: 'error', error: `后端意外退出（退出码 ${code ?? '?'}）${last ? `：${last}` : ''}` })
      }
    })

    // 等待健康检查通过（首次同步依赖可能较慢，不设上限，进程退出则结束等待）
    while (this.child === child) {
      const health = await probe(this.url)
      if (health && health.instance === getConfig().instance) {
        this.set({ status: 'running', dataDir: health.dataDir ?? data })
        return
      }
      await sleep(HEALTH_INTERVAL)
    }
  }

  /** 打包版首次运行：安装 Python 运行环境，成功后自动启动后端。 */
  async installRuntime(settings: DownloadSources): Promise<void> {
    if (this.state.status !== 'setup') return
    const target = installedRuntimeDir()
    const startedAt = Date.now()
    this.set({ status: 'installing', install: { stage: 1, downloadedMB: 0, startedAt, target } })
    const sources = resolveSources(settings)
    const mode = settings.mode === 'direct' ? '直连官方源' : '国内镜像'
    this.appendLog(`[audioer] 开始安装运行环境（下载源：${mode}，${describeRuntimeSources(sources)}）`)
    try {
      await this.installer.install(
        sources,
        (line) => this.appendLog(line),
        (p) => this.set({ install: { ...p, startedAt, target } }),
        target
      )
    } catch (err) {
      const message = (err as Error).message
      const detail = this.log.slice(-2).join(' / ')
      this.set({
        status: 'setup',
        install: { stage: 1, downloadedMB: 0, startedAt: 0, target, error: `${message}${detail ? `：${detail}` : ''}` }
      })
      return
    }
    this.set({ status: 'stopped', install: undefined })
    await this.start()
  }

  cancelInstall(): void {
    this.installer.cancel()
  }

  async stop(): Promise<void> {
    const child = this.child
    if (!child?.pid) {
      if (this.state.status !== 'external') this.set({ status: 'stopped' })
      return
    }
    this.stopping = true
    const exited = new Promise<void>((r) => child.once('exit', () => r()))
    killTree(child.pid)
    await Promise.race([exited, sleep(5000)])
    this.child = null
    this.set({ status: 'stopped' })
  }

  async restart(): Promise<void> {
    await this.stop()
    await this.start()
  }

  /** 应用退出时同步结束后端（before-quit 中不能可靠地等待异步操作）。 */
  stopSync(): void {
    if (this.child?.pid) {
      this.stopping = true
      killTree(this.child.pid)
      this.child = null
    }
  }
}
