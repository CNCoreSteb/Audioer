import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { BackendState } from '../shared/backend'
import { resolveSources, type DownloadSources } from '../shared/download'
import { backendDir, dataDir, getConfig } from './config'
import { backendCommand, describeRuntimeSources, inspectRuntime, installedRuntimeDir, RuntimeInstaller } from './runtime'
import type { RuntimeUpdate } from './runtime-update'

export type { BackendState }

/**
 * 托管 Python 后端：应用启动时用 uv 拉起，退出时连同子进程一起结束。
 *
 * - 端口上已有其他人启动的后端（例如开发时手动 `uv run audioer-backend`）：直接复用，状态为 external
 * - 端口上是本应用上次没能正常结束的后端（health.instance 相同）：先结束它再重新启动
 * - 开发时用 `uv run` 启动（首次会自动同步依赖）；打包版用附带的 Python 启动，
 *   运行环境未安装时进入 setup 状态，由界面引导用户选择下载源后调用 installRuntime()；
 *   应用升级改了依赖时同样进入 setup 状态（install.update），界面随即按当前下载源自动调用 installRuntime() 增量更新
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

/**
 * 删除后端的“正在处理的任务”记录（后端 tasks.py 的 RUNNING_FILE，文件名须一致）。
 * 后端启动时如果它还在，会认为上次处理该任务时崩溃了，不再自动重跑；由本应用主动结束后端时不是崩溃，
 * 须删除记录，被中断的任务下次启动才会照常继续。后端自己意外退出时不能调用。
 */
function clearRunningMarker(dir: string | undefined): void {
  if (!dir) return
  try {
    rmSync(join(dir, 'running-task.json'), { force: true })
  } catch {
    /* 删除失败时该任务需要用户手动重试 */
  }
}

/** 手动启动的后端把令牌写在数据目录的 .audioer-token 中（后端 net.py 的 TOKEN_FILE） */
function readTokenFile(dir: string | undefined): string | undefined {
  if (!dir) return undefined
  try {
    const token = readFileSync(join(dir, '.audioer-token'), 'utf8').trim()
    return /^[0-9a-f]{16,}$/.test(token) ? token : undefined
  } catch {
    return undefined
  }
}

export class BackendManager {
  private child: ChildProcess | null = null
  private log: string[] = []
  private stopping = false
  private listeners = new Set<(s: BackendState) => void>()
  private state: BackendState
  private installer = new RuntimeInstaller()
  /** 待增量更新的运行环境（setup 状态下有效） */
  private pendingUpdate: RuntimeUpdate | null = null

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
    this.set({ status: 'starting', url: this.url, managed: true, dataDir: dataDir(), token: undefined })

    const existing = await probe(this.url)
    if (existing) {
      if (existing.instance && existing.instance === getConfig().instance && existing.pid) {
        this.appendLog(`[audioer] 发现上次遗留的后端进程（pid ${existing.pid}），正在结束…`)
        killTree(existing.pid)
        for (let i = 0; i < 20 && (await probe(this.url, 500)); i++) await sleep(250)
        clearRunningMarker(existing.dataDir)
      } else {
        this.appendLog(`[audioer] 端口上已有后端在运行，直接使用：${this.url}`)
        this.set({ status: 'external', managed: false, dataDir: existing.dataDir ?? '', token: readTokenFile(existing.dataDir) })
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
      const { ready: runtime, update } = inspectRuntime()
      if (!runtime) {
        this.pendingUpdate = update
        if (update) {
          const what = [update.base && '基础依赖', ...update.outdatedComponents.map((id) => `运行组件 ${id}`)].filter(Boolean)
          this.appendLog(`[audioer] 运行环境需要更新（${what.join('、') || '上次更新未完成'}有变化）：${update.dir}`)
        }
        this.set({
          status: 'setup',
          install: { stage: 1, downloadedMB: 0, startedAt: 0, target: update?.dir ?? installedRuntimeDir(), update: update ? true : undefined }
        })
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
    // 每次启动随机生成，只经环境变量与 IPC 传递，不写入磁盘与日志
    const token = randomBytes(24).toString('hex')
    const child = spawn(command, args, {
      cwd,
      env: {
        ...process.env,
        ...extraEnv,
        AUDIOER_DATA_DIR: data,
        AUDIOER_PORT: String(getConfig().port),
        AUDIOER_INSTANCE: getConfig().instance,
        AUDIOER_TOKEN: token,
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
        this.set({ status: 'running', dataDir: health.dataDir ?? data, token })
        return
      }
      await sleep(HEALTH_INTERVAL)
    }
  }

  /**
   * 打包版：安装 Python 运行环境（首次运行），或增量更新已有的运行环境（应用升级改了依赖），成功后自动启动后端。
   * full 为 true 时不做增量更新，整体重新安装到数据目录（增量更新反复失败时由用户选择）。
   */
  async installRuntime(settings: DownloadSources, full = false): Promise<void> {
    if (this.state.status !== 'setup') return
    const update = full ? null : this.pendingUpdate
    const target = update?.dir ?? installedRuntimeDir()
    const flag = update ? true : undefined
    const startedAt = Date.now()
    this.set({ status: 'installing', install: { stage: update ? 2 : 1, downloadedMB: 0, startedAt, target, update: flag } })
    const sources = resolveSources(settings)
    const mode = settings.mode === 'direct' ? '直连官方源' : '国内镜像'
    this.appendLog(
      `[audioer] 开始${update ? '更新' : '安装'}运行环境（下载源：${mode}，${describeRuntimeSources(sources)}）`
    )
    const onLog = (line: string): void => this.appendLog(line)
    const onProgress = (p: { stage: 1 | 2 | 3; downloadedMB: number }): void =>
      this.set({ install: { ...p, startedAt, target, update: flag } })
    try {
      if (update) await this.installer.update(update, sources, onLog, onProgress)
      else await this.installer.install(sources, onLog, onProgress, target)
    } catch (err) {
      const message = (err as Error).message
      const detail = this.log.slice(-2).join(' / ')
      this.set({
        status: 'setup',
        install: { stage: 1, downloadedMB: 0, startedAt: 0, target, update: flag, error: `${message}${detail ? `：${detail}` : ''}` }
      })
      return
    }
    this.pendingUpdate = null
    this.set({ status: 'stopped', install: undefined })
    await this.start()
  }

  cancelInstall(): void {
    this.installer.cancel()
  }

  async stop(): Promise<void> {
    const child = this.child
    if (!child?.pid) {
      // 没有后端可结束。复用外部后端、等待或正在安装运行环境时保持原状态，否则安装界面会消失
      if (!['external', 'setup', 'installing'].includes(this.state.status)) this.set({ status: 'stopped' })
      return
    }
    this.stopping = true
    const exited = new Promise<void>((r) => child.once('exit', () => r()))
    killTree(child.pid)
    await Promise.race([exited, sleep(5000)])
    clearRunningMarker(this.state.dataDir)
    this.child = null
    this.set({ status: 'stopped' })
  }

  async restart(): Promise<void> {
    await this.stop()
    await this.start()
  }

  /** 应用退出时同步结束后端与正在进行的运行环境安装（will-quit 中不能可靠地等待异步操作）。 */
  stopSync(): void {
    // Windows 上子进程不随父进程结束：留下的 uv 会继续写运行环境，与下次启动后的安装互相破坏
    this.installer.cancel()
    if (this.child?.pid) {
      this.stopping = true
      killTree(this.child.pid)
      clearRunningMarker(this.state.dataDir)
      this.child = null
    }
  }
}
