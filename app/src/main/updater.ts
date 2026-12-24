import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import {
  compareVersions,
  isInstallable,
  parseChecksums,
  parseRelease,
  releaseOf,
  viaProxy,
  type ReleaseInfo,
  type UpdateError,
  type UpdateMode,
  type UpdateNotice,
  type UpdateSnapshot,
  type UpdateState
} from '../shared/update'

/**
 * 应用更新（主进程）：检查新版本、下载并校验安装程序、以管理员权限运行安装程序后退出。
 *
 * - 新版本信息来自 GitHub Release（shared/update.ts）；检查直连 GitHub API，
 *   安装程序与校验文件按下载源设置经 GitHub 加速代理下载，内容按 SHA256SUMS.txt 校验
 * - 安装程序下载到 userData\updates（只有当前用户可写：数据目录对所有用户开放写权限，
 *   放在那里会给其他本机用户在管理员确认前替换安装程序的机会；也不能用 %TEMP%，它在 %LOCALAPPDATA% 下）
 * - 安装：先结束后端（否则附带的 Python 占用程序文件），再以 `--updated /S --force-run` 静默运行安装程序
 *   （全机安装需要管理员确认；装完由安装程序重新打开应用），确认启动后退出应用。
 *   启动前记下目标版本，应用重新打开时据此提示“已更新”或“更新未完成”
 * 本模块不直接依赖 electron（网络请求、退出等由调用方注入），便于单元测试。
 */

export type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<Response>

export interface UpdaterOptions {
  current: string
  mode: UpdateMode
  /** 检查新版本的接口（默认 shared/update.ts 的 UPDATE_FEED，测试时指向本地服务） */
  feedUrl: string
  fetch: FetchLike
  /** 安装程序的下载目录 */
  downloadDir: string
  /** 记录已启动安装程序的文件（应用重新打开后据此提示结果） */
  pendingFile: string
  autoCheck: boolean
  saveAutoCheck: (enabled: boolean) => void
  /** 以管理员权限启动安装程序；用户拒绝或启动失败时抛出 */
  launchInstaller: (file: string) => Promise<void>
  /** 安装前结束占用程序文件的进程（后端） */
  beforeInstall: () => Promise<void>
  /** 安装程序没有启动（如拒绝了管理员确认）：恢复后端 */
  afterInstallCancelled: () => Promise<void>
  /** 安装程序已启动：退出应用 */
  quit: () => void
  now?: () => number
}

const CHECK_TIMEOUT = 20_000
/** 下载时连接 / 两次收到数据之间的最长等待 */
const STALL_TIMEOUT = 60_000
const PROGRESS_INTERVAL = 250
/** 自动检查：启动后稍等（不与后端启动抢网络），之后每 6 小时一次 */
export const AUTO_CHECK_DELAY = 8_000
export const AUTO_CHECK_INTERVAL = 6 * 3600_000
/** 更新成功后删除下载目录失败（安装程序还没退出，文件被占用）时的重试间隔与次数：共约 1 分钟 */
export const CLEANUP_RETRY_INTERVAL = 5_000
const CLEANUP_RETRIES = 12

const userAgent = (version: string): string => `Audioer/${version}`

export class Updater {
  private state: UpdateState = { status: 'idle' }
  private notice: UpdateNotice | null
  private autoCheck: boolean
  private listeners = new Set<(s: UpdateSnapshot) => void>()
  private abort: AbortController | null = null
  /** 已下载并校验的安装程序与其哈希（安装前再校验一次） */
  private downloaded: { file: string; sha256: string } | null = null
  private timers: NodeJS.Timeout[] = []
  private readonly now: () => number

  constructor(private readonly opts: UpdaterOptions) {
    this.autoCheck = opts.autoCheck
    this.now = opts.now ?? Date.now
    this.notice = consumePendingNotice(opts.pendingFile, opts.current)
    // 更新成功后不再需要下载的安装程序；其余情况保留（下次下载同一版本时校验通过即可直接使用）
    if (this.notice?.kind === 'updated') this.removeDownloads(CLEANUP_RETRIES)
  }

  /**
   * 删除下载目录。安装程序以 --force-run 重新打开应用时自己往往还没退出，安装程序文件仍被占用（EBUSY / EPERM）：
   * 这里绝不能抛出（构造时抛出会中断主进程的启动流程，应用不再创建窗口），改为稍后重试；
   * 始终删不掉时留在原处，下次下载时一并清理。
   */
  private removeDownloads(retries: number): void {
    try {
      rmSync(this.opts.downloadDir, { recursive: true, force: true })
    } catch {
      if (retries > 0) setTimeout(() => this.removeDownloads(retries - 1), CLEANUP_RETRY_INTERVAL).unref()
    }
  }

  snapshot(): UpdateSnapshot {
    return { current: this.opts.current, mode: this.opts.mode, autoCheck: this.autoCheck, state: this.state, notice: this.notice }
  }

  onChange(cb: (s: UpdateSnapshot) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  private set(state: UpdateState): void {
    this.state = state
    const snap = this.snapshot()
    for (const cb of this.listeners) cb(snap)
  }

  private emit(): void {
    this.set(this.state)
  }

  setAutoCheck(enabled: boolean): UpdateSnapshot {
    this.autoCheck = enabled
    this.opts.saveAutoCheck(enabled)
    this.emit()
    return this.snapshot()
  }

  /** 已提示过上次更新的结果 */
  ackNotice(): void {
    this.notice = null
    this.emit()
  }

  /** 启动自动检查（启动后 AUTO_CHECK_DELAY 一次，之后每 AUTO_CHECK_INTERVAL 一次；关闭自动检查时跳过） */
  startAutoCheck(delay = AUTO_CHECK_DELAY, interval = AUTO_CHECK_INTERVAL): void {
    const run = (): void => {
      if (this.autoCheck) void this.check({ manual: false })
    }
    this.timers.push(setTimeout(run, delay), setInterval(run, interval))
  }

  dispose(): void {
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
    this.abort?.abort()
  }

  /**
   * 检查新版本。下载 / 安装进行中时不检查。
   * 自动检查失败时保留之前已知的新版本（不打扰用户）；手动检查失败时显示错误。
   */
  async check({ manual }: { manual: boolean }): Promise<UpdateSnapshot> {
    const prev = this.state
    if (prev.status === 'checking' || prev.status === 'downloading' || prev.status === 'installing') return this.snapshot()
    this.set({ status: 'checking' })
    try {
      const res = await this.opts.fetch(this.opts.feedUrl, {
        signal: AbortSignal.timeout(CHECK_TIMEOUT),
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': userAgent(this.opts.current) }
      })
      if (res.status === 404) throw new Error('GitHub 上还没有已发布的版本')
      if (!res.ok) throw new Error(`GitHub 返回 HTTP ${res.status}${res.status === 403 ? '（请求过于频繁，请稍后再试）' : ''}`)
      const release = parseRelease(await res.json())
      const checkedAt = this.now()
      if (compareVersions(release.version, this.opts.current) <= 0) {
        this.downloaded = null
        this.set({ status: 'latest', checkedAt })
      } else if (prev.status === 'downloaded' && prev.release.version === release.version) {
        // 已下载好这一版本：保持“等待安装”，只更新说明等信息
        this.set({ status: 'downloaded', release })
      } else {
        if (prev.status === 'downloaded') this.downloaded = null
        this.set({ status: 'available', release, checkedAt })
      }
    } catch (err) {
      const prevRelease = releaseOf(prev)
      if (!manual && prevRelease) this.set(prev)
      else this.set({ status: 'error', error: { phase: 'check', message: describe(err) }, release: prevRelease ?? undefined, checkedAt: this.now() })
    }
    return this.snapshot()
  }

  /**
   * 下载并校验安装程序（仅安装版）。githubProxy 为 GitHub 加速代理前缀（null 为直连）。
   * 取消时回到“有新版本”状态。
   */
  async download(githubProxy: string | null): Promise<UpdateSnapshot> {
    const release = releaseOf(this.state)
    if (!release || !['available', 'error'].includes(this.state.status)) return this.snapshot()
    const { installer } = release
    if (this.opts.mode !== 'installer' || !installer || !isInstallable(release)) {
      this.set({ status: 'error', error: { phase: 'download', message: '这个版本不能自动更新，请手动下载' }, release })
      return this.snapshot()
    }
    const abort = new AbortController()
    this.abort = abort
    this.set({ status: 'downloading', release, received: 0, total: installer.size })
    const file = join(this.opts.downloadDir, installer.name)
    const partial = `${file}.partial`
    try {
      const expected = await this.expectedHash(release, abort.signal)

      mkdirSync(this.opts.downloadDir, { recursive: true })
      // 只保留这一版本的安装程序
      for (const name of readdirSync(this.opts.downloadDir)) {
        if (name !== installer.name) rmSync(join(this.opts.downloadDir, name), { recursive: true, force: true })
      }
      // 之前已下载过（如选择了稍后安装后重新打开应用）：校验通过直接使用
      if (!(existsSync(file) && (await sha256File(file)) === expected)) {
        rmSync(file, { force: true })
        await this.fetchToFile(viaProxy(installer.url, githubProxy), partial, installer.size, release, abort.signal)
        const actual = await sha256File(partial)
        if (actual !== expected) throw new Error(`安装程序校验失败（SHA-256 不一致），可能下载不完整或下载源返回了错误的内容`)
        renameSync(partial, file)
      }
      this.downloaded = { file, sha256: expected }
      this.set({ status: 'downloaded', release })
    } catch (err) {
      rmSync(partial, { force: true })
      if (abort.signal.aborted && !(err instanceof StallError)) this.set({ status: 'available', release, checkedAt: this.now() })
      else this.set({ status: 'error', error: { phase: 'download', message: describe(err) }, release })
    } finally {
      if (this.abort === abort) this.abort = null
    }
    return this.snapshot()
  }

  cancelDownload(): void {
    this.abort?.abort()
  }

  /**
   * 运行已下载的安装程序：结束后端 → 记录目标版本 → 以管理员权限启动安装程序 → 退出应用。
   * 安装程序没有启动（拒绝了管理员确认等）时恢复后端，回到“等待安装”并返回错误。
   */
  async install(): Promise<{ ok: boolean; error?: UpdateError }> {
    const state = this.state
    const downloaded = this.downloaded
    if (state.status !== 'downloaded' || !downloaded) return { ok: false, error: { phase: 'install', message: '安装程序尚未下载' } }
    const { release } = state
    const fail = (message: string): { ok: false; error: UpdateError } => {
      this.set({ status: 'downloaded', release })
      return { ok: false, error: { phase: 'install', message } }
    }
    // 运行前再校验一次（下载后文件可能被改动或删除）
    if (!existsSync(downloaded.file) || (await sha256File(downloaded.file)) !== downloaded.sha256) {
      this.downloaded = null
      this.set({ status: 'available', release, checkedAt: this.now() })
      return { ok: false, error: { phase: 'install', message: '安装程序已被删除或改动，请重新下载' } }
    }
    this.set({ status: 'installing', release })
    try {
      await this.opts.beforeInstall()
    } catch (err) {
      await this.opts.afterInstallCancelled().catch(() => undefined)
      return fail(describe(err))
    }
    // 启动安装程序前先写入记录：安装程序一启动就会结束正在运行的旧应用，可能早于这里得知“已启动”，
    // 写在之后会丢失记录（重新打开后不提示结果，下载的安装程序也不会被清理）。
    // 写入失败不影响更新本身（只是少了结果提示），照常继续
    try {
      writeFileSync(this.opts.pendingFile, JSON.stringify({ version: release.version, from: this.opts.current, at: this.now() }))
    } catch {
      /* 见上 */
    }
    try {
      await this.opts.launchInstaller(downloaded.file)
    } catch (err) {
      // 安装程序没有启动：删除记录，否则下次打开会误报“更新没有完成”
      rmSync(this.opts.pendingFile, { force: true })
      await this.opts.afterInstallCancelled().catch(() => undefined)
      return fail(describe(err))
    }
    this.opts.quit()
    return { ok: true }
  }

  /**
   * 安装程序应有的 SHA-256。不能经加速代理取得：代理是第三方服务，安装程序与校验值都由它提供的话，
   * 它可以同时替换两者，校验就没有意义了，而安装程序会以管理员权限运行。
   * 优先使用检查更新时直连 GitHub 接口得到的值，没有时直连下载校验文件。
   */
  private async expectedHash({ installer, checksums }: ReleaseInfo, signal: AbortSignal): Promise<string> {
    if (installer?.sha256) return installer.sha256
    const sums = await this.fetchOk(checksums!.url, signal)
    const expected = parseChecksums(await sums.text()).get(installer!.name)
    if (!expected) throw new Error(`${checksums!.name} 中没有 ${installer!.name} 的校验值`)
    return expected
  }

  private async fetchOk(url: string, signal: AbortSignal): Promise<Response> {
    const res = await this.opts.fetch(url, { signal, headers: { 'User-Agent': userAgent(this.opts.current) } })
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}（${url}）`)
    return res
  }

  /** 流式下载到文件并推送进度；长时间没有收到数据时中止 */
  private async fetchToFile(url: string, dest: string, total: number, release: ReleaseInfo, signal: AbortSignal): Promise<void> {
    const stall = new StallWatch(signal)
    try {
      const res = await this.fetchOk(url, stall.signal)
      if (!res.body) throw new Error('下载失败：响应没有内容')
      const handle = await open(dest, 'w')
      try {
        const reader = res.body.getReader()
        let received = 0
        let lastPush = 0
        for (;;) {
          stall.reset()
          const { done, value } = await reader.read()
          if (done) break
          await handle.write(value)
          received += value.byteLength
          const now = Date.now()
          if (now - lastPush >= PROGRESS_INTERVAL) {
            lastPush = now
            this.set({ status: 'downloading', release, received, total: Math.max(total, received) })
          }
        }
        if (total && received !== total) throw new Error(`下载不完整：收到 ${received} 字节，应为 ${total} 字节`)
        this.set({ status: 'downloading', release, received, total: Math.max(total, received) })
      } finally {
        await handle.close()
      }
    } catch (err) {
      throw stall.stalled ? new StallError() : err
    } finally {
      stall.dispose()
    }
  }
}

/** 下载长时间没有进展 */
class StallError extends Error {
  constructor() {
    super(`下载超时：${STALL_TIMEOUT / 1000} 秒内没有收到数据，请检查网络或在“设置 → 下载”中更换 GitHub 下载源`)
  }
}

/** 连接与读取的看门狗：超过 STALL_TIMEOUT 没有 reset 就中止（同时响应外部取消） */
class StallWatch {
  private readonly controller = new AbortController()
  private timer: NodeJS.Timeout | null = null
  stalled = false
  readonly signal = this.controller.signal

  constructor(private readonly outer: AbortSignal) {
    outer.addEventListener('abort', this.onOuterAbort)
    this.reset()
  }

  private readonly onOuterAbort = (): void => this.controller.abort()

  reset(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.stalled = true
      this.controller.abort()
    }, STALL_TIMEOUT)
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.outer.removeEventListener('abort', this.onOuterAbort)
  }
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError') return '连接 GitHub 超时，请检查网络后重试'
    return err.message
  }
  return String(err)
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/**
 * 读取并删除“已启动安装程序”的记录：当前版本不低于目标版本即更新成功，否则安装没有完成
 * （静默安装失败、安装中途被结束等），提示用户手动更新。
 */
export function consumePendingNotice(file: string, current: string): UpdateNotice | null {
  if (!existsSync(file)) return null
  let target: string | undefined
  try {
    target = (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version as string | undefined
  } catch {
    /* 内容损坏：当作没有记录 */
  }
  rmSync(file, { force: true })
  if (typeof target !== 'string') return null
  return compareVersions(current, target) >= 0 ? { kind: 'updated', version: current } : { kind: 'failed', version: target }
}

/**
 * 以管理员权限静默运行安装程序的命令（PowerShell Start-Process -Verb RunAs 弹出管理员确认，
 * 用户拒绝时以非零退出码结束）。脚本经 -EncodedCommand 传入，路径中的引号与空格无需另行转义。
 * 参数：--updated 升级模式（跳过安装向导的页面，沿用原安装目录；旧版卸载程序据此保留运行环境），
 * /S 静默，--force-run 装完重新打开应用。
 */
export function installerCommand(file: string): { command: string; args: string[] } {
  const quoted = `'${file.replace(/'/g, "''")}'`
  const script = `$ErrorActionPreference = 'Stop'; Start-Process -FilePath ${quoted} -ArgumentList '--updated','/S','--force-run' -Verb RunAs`
  return {
    command: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
  }
}

export function launchInstallerElevated(file: string): Promise<void> {
  const { command, args } = installerCommand(file)
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`安装程序没有启动（可能拒绝了管理员确认，退出码 ${code}）`))
    )
  })
}

