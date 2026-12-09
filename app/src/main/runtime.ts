import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { MirrorSpeed } from '../shared/backend'
import { dataDir } from './config'

/**
 * 打包版的 Python 运行环境。
 *
 * 安装包内附带（resources/ 下，只读）：
 *   python/            独立 Python 3.12（python-build-standalone，可任意放置）
 *   uv/uv.exe          用于安装依赖
 *   backend/src/       后端源码
 *   backend/requirements.txt   由 uv.lock 导出、带哈希的精确依赖清单
 *
 * 依赖（约 5 GB，主要是 torch）安装到 site-packages 目录，查找顺序：
 *   1. <exe 所在目录>/runtime/   离线完整包预装的位置
 *   2. <数据目录>/runtime/       在线版首次运行时安装的位置（应用升级不受影响）
 * 每个 runtime 目录带 .audioer-runtime.json，记录依赖清单的哈希；清单变化（应用升级改了依赖）需重新安装。
 */

export type Mirror = 'official' | 'china'

const MARKER = '.audioer-runtime.json'

const SOURCES: Record<Mirror, { pypi: string[]; torch: string[] }> = {
  official: {
    pypi: ['--index-url', 'https://pypi.org/simple'],
    torch: ['--index-url', 'https://download.pytorch.org/whl/cu126']
  },
  china: {
    pypi: ['--index-url', 'https://pypi.tuna.tsinghua.edu.cn/simple'],
    // 阿里云的 PyTorch 镜像是平铺目录，用 find-links
    torch: ['--no-index', '--find-links', 'https://mirrors.aliyun.com/pytorch-wheels/cu126/']
  }
}

export interface RuntimePaths {
  python: string
  uv: string
  backendSrc: string
  requirements: string
}

// ---------------------------------------------------------------- 下载源测速

/** 测速探针：PyTorch 安装包（下载量的大头）用于测吞吐，PyPI 索引页用于测连通性 */
const PROBES: Record<Mirror, { torchBase: string; pypi: string }> = {
  official: { torchBase: 'https://download.pytorch.org/whl/cu126/', pypi: 'https://pypi.org/simple/numpy/' },
  china: { torchBase: 'https://mirrors.aliyun.com/pytorch-wheels/cu126/', pypi: 'https://pypi.tuna.tsinghua.edu.cn/simple/numpy/' }
}
const SPEED_BYTES = 16 << 20 // 每个源最多下载 16 MB
const SPEED_SECONDS = 6 // 首字节之后最多测 6 秒
const CONNECT_TIMEOUT = 10_000

export type { MirrorSpeed }

/** 依赖清单中 torch 对应的 Windows 安装包文件名，如 torch-2.14.1+cu126-cp312-cp312-win_amd64.whl */
function torchWheelName(): string {
  const text = readFileSync(bundledPaths().requirements, 'utf8')
  const version = /^torch==(\S+)/m.exec(text)?.[1]
  if (!version) throw new Error('依赖清单中没有 torch')
  return `torch-${version}-cp312-cp312-win_amd64.whl`
}

async function measureOne(mirror: Mirror, wheel: string): Promise<MirrorSpeed> {
  // 使用 Chromium 网络栈：与浏览器一致地使用系统证书库与代理设置
  const { net } = await import('electron')
  const probe = PROBES[mirror]
  let started = 0
  let first = 0
  let bytes = 0
  // 已收到数据时按实际下载量计算速度（即使随后被中止也算有效结果）
  const result = (): MirrorSpeed => {
    const seconds = (performance.now() - first) / 1000
    return { mirror, ok: true, mbps: seconds > 0 ? bytes / 2 ** 20 / seconds : 0, latencyMs: Math.round(first - started) }
  }
  const controller = new AbortController()
  // 连接阶段最多等 CONNECT_TIMEOUT；收到首字节后再给 SPEED_SECONDS + 3 秒兜底（防止中途卡住不返回）
  let timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT)
  // 测速必须绕过 Chromium 的 HTTP 缓存：否则第二次测速会直接读本地缓存，得到几百 MB/s、1 ms 的假结果。
  // cache: 'no-store' 禁止读写缓存，再加唯一查询参数确保缓存键不同（静态文件服务器会忽略该参数）
  const noCache = { cache: 'no-store' as const, headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } }
  const bust = `?audioer-speedtest=${Date.now()}`
  try {
    // 1. PyPI 侧连通性（失败则整个源不可用）
    const pypi = await net.fetch(probe.pypi + bust, { ...noCache, signal: AbortSignal.timeout(CONNECT_TIMEOUT) })
    if (!pypi.ok) return { mirror, ok: false, error: `PyPI ${pypi.status}` }

    // 2. PyTorch 安装包前 16 MB 的单连接下载速度
    started = performance.now()
    const res = await net.fetch(probe.torchBase + encodeURIComponent(wheel) + bust, {
      ...noCache,
      headers: { ...noCache.headers, Range: `bytes=0-${SPEED_BYTES - 1}` },
      signal: controller.signal
    })
    if (!res.ok || !res.body) return { mirror, ok: false, error: `PyTorch ${res.status}` }
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!first) {
        first = performance.now()
        clearTimeout(timer)
        timer = setTimeout(() => controller.abort(), (SPEED_SECONDS + 3) * 1000)
      }
      bytes += value.byteLength
      if (bytes >= SPEED_BYTES || performance.now() - first >= SPEED_SECONDS * 1000) break
    }
    await reader.cancel().catch(() => {})
    return bytes > 0 ? result() : { mirror, ok: false, error: '没有收到数据' }
  } catch (err) {
    if (first && bytes > 0) return result()
    const e = err as Error
    return { mirror, ok: false, error: e.name === 'AbortError' ? '连接超时' : e.message }
  } finally {
    clearTimeout(timer)
  }
}

/** 依次测试各下载源（串行，避免互相抢带宽），返回结果与推荐（最快且可用的）源。 */
export async function measureMirrors(): Promise<{ results: MirrorSpeed[]; recommended: Mirror }> {
  const wheel = torchWheelName()
  const results: MirrorSpeed[] = []
  for (const mirror of ['china', 'official'] as Mirror[]) results.push(await measureOne(mirror, wheel))
  const best = results.filter((r) => r.ok).sort((a, b) => (b.mbps ?? 0) - (a.mbps ?? 0))[0]
  return { results, recommended: best?.mirror ?? 'official' }
}

export function bundledPaths(): RuntimePaths {
  const res = process.resourcesPath
  return {
    python: join(res, 'python', 'python.exe'),
    uv: join(res, 'uv', 'uv.exe'),
    backendSrc: join(res, 'backend', 'src'),
    requirements: join(res, 'backend', 'requirements.txt')
  }
}

function requirementsHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)
}

/** 离线包预装位置（exe 旁边）。 */
export function offlineRuntimeDir(): string {
  return join(dirname(process.execPath), 'runtime')
}

/** 离线包预装的 llama.cpp 推理程序（exe 旁边；由 package.mjs 调用后端的安装入口放入） */
export function offlineLlamaDir(): string {
  return join(dirname(process.execPath), 'llama.cpp')
}

export function installedRuntimeDir(): string {
  return join(dataDir(), 'runtime')
}

function isValidRuntime(dir: string, hash: string): boolean {
  try {
    const marker = JSON.parse(readFileSync(join(dir, MARKER), 'utf8')) as { requirements?: string }
    return marker.requirements === hash
  } catch {
    return false
  }
}

/** 返回可用的 site-packages 目录；需要安装时返回 null。 */
export function findRuntime(): string | null {
  const { requirements } = bundledPaths()
  if (!existsSync(requirements)) return null
  const hash = requirementsHash(requirements)
  for (const dir of [offlineRuntimeDir(), installedRuntimeDir()]) {
    if (isValidRuntime(dir, hash)) return dir
  }
  return null
}

/** 启动后端的命令与环境变量（打包版）。 */
export function backendCommand(runtime: string): { command: string; args: string[]; env: Record<string, string> } {
  const p = bundledPaths()
  const llama = offlineLlamaDir()
  return {
    command: p.python,
    args: ['-m', 'audioer_backend'],
    env: {
      // 依赖目录在前，后端源码在后；不读取用户目录下的 site-packages，避免与用户自己的 Python 环境冲突
      PYTHONPATH: [runtime, p.backendSrc].join(process.platform === 'win32' ? ';' : ':'),
      PYTHONNOUSERSITE: '1',
      // 离线包预装了 llama.cpp：后端直接使用（显示为“已随应用预装”，不可卸载），无需联网下载
      ...(existsSync(join(llama, 'llama-server.exe')) ? { AUDIOER_LLAMA_CPP_DIR: llama } : {})
    }
  }
}

// ---------------------------------------------------------------- 安装

/** 把 uv export 的清单拆成 torch 与其余两份（续行与哈希行跟随所属的包）。 */
export function splitRequirements(text: string): { torch: string; rest: string } {
  const blocks: string[][] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (/^\s/.test(line) && blocks.length) blocks[blocks.length - 1].push(line)
    else blocks.push([line])
  }
  const isTorch = (b: string[]): boolean => /^torch==/.test(b[0])
  const join = (bs: string[][]): string => bs.map((b) => b.join('\n')).join('\n') + '\n'
  return { torch: join(blocks.filter(isTorch)), rest: join(blocks.filter((b) => !isTorch(b))) }
}

export interface InstallProgress {
  /** 1 = torch，2 = 其余依赖，3 = 收尾 */
  stage: 1 | 2 | 3
  /** 已下载到缓存的大小（MB），用于显示进度 */
  downloadedMB: number
}

function dirSizeMB(dir: string): number {
  let total = 0
  const walk = (d: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(d)
    } catch {
      return
    }
    for (const name of entries) {
      const p = join(d, name)
      try {
        const st = statSync(p)
        if (st.isDirectory()) walk(p)
        else total += st.size
      } catch {
        /* 文件正在写入或已删除 */
      }
    }
  }
  walk(dir)
  return total / 2 ** 20
}

export class RuntimeInstaller {
  private child: ChildProcess | null = null
  private cancelled = false

  /**
   * 安装依赖到 target（默认数据目录下的 runtime/）。先装到 <target>.installing，成功后整体改名，
   * 中途失败或取消不会留下“半装好”的 runtime。下载缓存放在同一磁盘，结束后删除以释放空间。
   */
  async install(
    mirror: Mirror,
    onLog: (line: string) => void,
    onProgress: (p: InstallProgress) => void,
    target = installedRuntimeDir()
  ): Promise<void> {
    this.cancelled = false
    const p = bundledPaths()
    const staging = `${target}.installing`
    const cache = `${target}.cache`
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true })
    mkdirSync(cache, { recursive: true })

    const { torch, rest } = splitRequirements(readFileSync(p.requirements, 'utf8'))
    const torchReq = join(cache, 'requirements-torch.txt')
    const restReq = join(cache, 'requirements-rest.txt')
    writeFileSync(torchReq, torch)
    writeFileSync(restReq, rest)

    const source = SOURCES[mirror]
    const common = ['pip', 'install', '--python', p.python, '--target', staging, '--no-deps', '--require-hashes']
    let stage: 1 | 2 = 1
    const timer = setInterval(() => onProgress({ stage, downloadedMB: dirSizeMB(cache) }), 1000)
    try {
      onLog(`[audioer] 安装 PyTorch（CUDA 12.6，约 2.5 GB）…`)
      await this.run(p.uv, [...common, ...source.torch, '-r', torchReq], cache, onLog)
      stage = 2
      onLog(`[audioer] 安装其余依赖…`)
      await this.run(p.uv, [...common, ...source.pypi, '-r', restReq], cache, onLog)
      onProgress({ stage: 3, downloadedMB: dirSizeMB(cache) })
      writeFileSync(
        join(staging, MARKER),
        JSON.stringify({ requirements: requirementsHash(p.requirements), mirror, installedAt: new Date().toISOString() })
      )
      rmSync(target, { recursive: true, force: true })
      renameSync(staging, target)
      onLog(`[audioer] 运行环境已安装到 ${target}`)
    } finally {
      clearInterval(timer)
      rmSync(cache, { recursive: true, force: true })
      if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
    }
  }

  cancel(): void {
    this.cancelled = true
    if (this.child?.pid) {
      try {
        process.kill(this.child.pid)
      } catch {
        /* 已结束 */
      }
    }
  }

  private run(cmd: string, args: string[], cache: string, onLog: (line: string) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        windowsHide: true,
        env: {
          ...process.env,
          UV_CACHE_DIR: cache,
          // 缓存与目标在同一磁盘：用硬链接安装，峰值占用约 5 GB 而非复制的 10 GB；
          // 之后删除缓存只是去掉一个链接，已安装的文件不受影响
          UV_LINK_MODE: 'hardlink',
          UV_NO_PROGRESS: '1',
          // 使用系统证书库：网络中有 HTTPS 检查（安全软件 / 代理）时，其根证书只在系统证书库里
          UV_NATIVE_TLS: '1',
          UV_HTTP_TIMEOUT: '120',
          NO_COLOR: '1'
        }
      })
      this.child = child
      const forward = (d: Buffer): void => {
        for (const line of d.toString('utf8').split(/\r?\n/)) if (line.trim()) onLog(line)
      }
      child.stdout?.on('data', forward)
      child.stderr?.on('data', forward)
      child.on('error', reject)
      child.on('exit', (code) => {
        this.child = null
        if (this.cancelled) reject(new Error('已取消'))
        else if (code === 0) resolve()
        else reject(new Error(`uv 退出码 ${code}`))
      })
    })
  }
}

export const isPackaged = (): boolean => app.isPackaged
