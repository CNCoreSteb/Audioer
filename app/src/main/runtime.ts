import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  resolveSources,
  type DownloadMode,
  type DownloadSources,
  type RuntimeSources,
  type SourceSpeed
} from '../shared/download'
import { dataDir, getConfig, saveConfig } from './config'
import {
  componentManifests,
  componentMarker,
  fileHash,
  inspectRuntimes,
  installedComponents,
  parseRequirements,
  planUpdate,
  RUNTIME_MARKER,
  UPDATE_CACHE,
  UPDATING_FLAG,
  type RuntimeCheck,
  type RuntimeUpdate
} from './runtime-update'
import { FULL_PROBE, probeSource } from './source-probe'

/**
 * 打包版的 Python 运行环境。
 *
 * 安装包内附带（resources/ 下，只读）：
 *   python/            独立 Python 3.12（python-build-standalone，可任意放置）
 *   uv/uv.exe          用于安装依赖
 *   backend/src/       后端源码
 *   backend/requirements.txt   由 uv.lock 导出、带哈希的基础依赖清单
 *   backend/components/<id>.txt  按需安装的运行组件清单（如 qwen.txt：Qwen3-ASR 的依赖），
 *                                第一次下载用到它的模型时由后端安装到同一 runtime 目录（见后端 components.py）
 *
 * 基础依赖（约 4.5 GB，主要是 torch）安装到 site-packages 目录，查找顺序：
 *   1. <exe 所在目录>/runtime/   完整版预装的位置
 *   2. <数据目录>/runtime/       精简版首次运行时安装的位置（应用升级不受影响）
 * 每个 runtime 目录带 .audioer-runtime.json，记录基础清单的哈希；清单变化（应用升级改了依赖）时
 * 在原位置增量更新（只下载有变化的包，装过的运行组件一并更新，见 runtime-update.ts），不再整体重装。
 */

export interface RuntimePaths {
  python: string
  uv: string
  backendSrc: string
  requirements: string
  /** 运行组件清单目录 */
  components: string
}

// ---------------------------------------------------------------- 下载源测速（安装向导）

/**
 * 测一种运行环境下载源：PyPI 索引页测连通性（失败则整个源不可用），PyTorch 安装包（下载量的大头）测速度。
 */
async function measureRuntimeSource(src: RuntimeSources): Promise<SourceSpeed> {
  const pypi = await probeSource({ kind: 'pypi', index: src.pypi }, { maxBytes: 1 << 20, maxSeconds: 2 })
  if (!pypi.ok) return pypi
  return probeSource({ kind: 'torch', index: src.torch }, FULL_PROBE)
}

/**
 * 依次测试直连与当前选择的国内镜像（串行，避免互相抢带宽），返回结果与推荐（更快且可用的）模式。
 */
export async function measureMirrors(
  sources: DownloadSources
): Promise<{ results: Record<DownloadMode, SourceSpeed>; recommended: DownloadMode }> {
  const mirror = await measureRuntimeSource(resolveSources({ ...sources, mode: 'mirror' }))
  const direct = await measureRuntimeSource(resolveSources({ ...sources, mode: 'direct' }))
  const recommended: DownloadMode =
    mirror.ok && (!direct.ok || (mirror.mbps ?? 0) >= (direct.mbps ?? 0)) ? 'mirror' : 'direct'
  return { results: { mirror, direct }, recommended }
}

/** 日志中显示的下载源说明 */
export function describeRuntimeSources(src: RuntimeSources): string {
  return `PyPI ${src.pypi}，PyTorch ${src.torch.url}`
}

export function bundledPaths(): RuntimePaths {
  const res = process.resourcesPath
  return {
    python: join(res, 'python', 'python.exe'),
    uv: join(res, 'uv', 'uv.exe'),
    backendSrc: join(res, 'backend', 'src'),
    requirements: join(res, 'backend', 'requirements.txt'),
    components: join(res, 'backend', 'components')
  }
}

/** 完整版预装位置（exe 旁边）。 */
export function offlineRuntimeDir(): string {
  return join(dirname(process.execPath), 'runtime')
}

/** 预装的 llama.cpp 推理程序（exe 旁边，可手动放入以离线使用；安装入口见后端 python -m audioer_backend.llm install） */
export function offlineLlamaDir(): string {
  return join(dirname(process.execPath), 'llama.cpp')
}

/** 应用内安装的运行环境：默认在数据目录下；更改过数据目录时仍使用原来位置的（已被删除则回到默认位置） */
export function installedRuntimeDir(): string {
  const kept = getConfig().runtimeDir
  return kept && existsSync(kept) ? kept : join(dataDir(), 'runtime')
}

/** 更改数据目录之前调用：记下现有运行环境的位置，之后继续使用 */
export function keepRuntimeDir(): void {
  const dir = installedRuntimeDir()
  if (existsSync(dir)) saveConfig({ runtimeDir: dir })
}

/**
 * 查找运行环境：ready 为可用的 site-packages 目录；没有可用的时，update 为可增量更新的目录
 * （应用升级改了依赖），两者都没有则需要首次安装。
 */
export function inspectRuntime(): RuntimeCheck {
  const { requirements, components } = bundledPaths()
  if (!existsSync(requirements)) return { ready: null, update: null }
  const dirs = new Set([offlineRuntimeDir(), installedRuntimeDir(), join(dataDir(), 'runtime')])
  return inspectRuntimes([...dirs], requirements, components)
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
      // 运行组件（如 Qwen3-ASR 的依赖）按需安装：后端用附带的 uv 把组件清单装进同一 runtime 目录
      AUDIOER_RUNTIME_DIR: runtime,
      AUDIOER_UV: p.uv,
      AUDIOER_COMPONENTS_DIR: p.components,
      // exe 旁有 llama.cpp：后端直接使用（显示为“已随应用预装”，不可卸载），无需联网下载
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

/**
 * 删除下载缓存。刚下载的大文件常被杀毒软件短暂占用：稍后重试，仍删不掉就留下，只记日志——
 * 不能因此把已经装好的运行环境当作安装失败，让用户重新下载约 3 GB，也不能盖掉真正的错误。
 */
export function removeCache(dir: string, onLog: (line: string) => void): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
  } catch (err) {
    onLog(`[audioer] 下载缓存没有删除干净，可手动删除：${dir}（${(err as Error).message}）`)
  }
}

export class RuntimeInstaller {
  private child: ChildProcess | null = null
  private cancelled = false

  /**
   * 安装依赖到 target（默认数据目录下的 runtime/）。先装到 <target>.installing，成功后整体改名，
   * 中途失败或取消不会留下“半装好”的 runtime。下载缓存放在同一磁盘，结束后删除以释放空间。
   */
  async install(
    sources: RuntimeSources,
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

    // PyTorch：简单索引用 --index-url；平铺目录用 --find-links（并禁用默认索引）
    const torchArgs =
      sources.torch.kind === 'index'
        ? ['--index-url', sources.torch.url]
        : ['--no-index', '--find-links', sources.torch.url]
    const common = ['pip', 'install', '--python', p.python, '--target', staging, '--no-deps', '--require-hashes']
    let stage: 1 | 2 = 1
    const timer = setInterval(() => onProgress({ stage, downloadedMB: dirSizeMB(cache) }), 1000)
    try {
      onLog(`[audioer] 安装 PyTorch（CUDA 12.6，约 2.5 GB）…`)
      await this.run(p.uv, [...common, ...torchArgs, '-r', torchReq], cache, onLog)
      stage = 2
      onLog(`[audioer] 安装其余依赖…`)
      await this.run(p.uv, [...common, '--index-url', sources.pypi, '-r', restReq], cache, onLog)
      onProgress({ stage: 3, downloadedMB: dirSizeMB(cache) })
      writeFileSync(
        join(staging, RUNTIME_MARKER),
        JSON.stringify({ requirements: fileHash(p.requirements), sources, installedAt: new Date().toISOString() })
      )
      rmSync(target, { recursive: true, force: true })
      renameSync(staging, target)
      onLog(`[audioer] 运行环境已安装到 ${target}`)
    } finally {
      clearInterval(timer)
      removeCache(cache, onLog)
      if (existsSync(staging)) removeCache(staging, onLog)
    }
  }

  /**
   * 增量更新已有的运行环境（应用升级改了依赖）：卸载新清单中没有的包，安装新增或版本变化的包，
   * 装过的运行组件按新清单一并更新。下载缓存放在运行环境目录内，结束后删除。
   * 失败或取消时保留 UPDATING_FLAG，运行环境仍视为需要更新（可重试，每一步都可重复执行）。
   */
  async update(
    update: RuntimeUpdate,
    sources: RuntimeSources,
    onLog: (line: string) => void,
    onProgress: (p: InstallProgress) => void
  ): Promise<void> {
    this.cancelled = false
    const p = bundledPaths()
    const target = update.dir
    const cache = join(target, UPDATE_CACHE)
    try {
      writeFileSync(join(target, UPDATING_FLAG), new Date().toISOString())
    } catch (err) {
      throw new Error(`运行环境目录不可写（${target}）：${(err as Error).message}`)
    }
    mkdirSync(cache, { recursive: true })

    // 新的完整依赖集合：基础清单 + 装过的运行组件的清单
    const manifests = componentManifests(p.components)
    const wanted = parseRequirements(readFileSync(p.requirements, 'utf8'))
    for (const id of update.components) wanted.push(...parseRequirements(readFileSync(manifests.get(id)!, 'utf8')))

    const listed: string[] = []
    await this.run(p.uv, ['pip', 'list', '--python', p.python, '--target', target, '--format', 'json'], cache, onLog, listed)
    const installed = JSON.parse(listed.join('').trim() || '[]') as { name: string; version: string }[]
    const plan = planUpdate(installed, wanted)
    const torch = plan.install.filter((r) => r.name === 'torch')
    const rest = plan.install.filter((r) => r.name !== 'torch')
    onLog(
      `[audioer] 增量更新运行环境 ${target}：安装 ${plan.install.length} 个包${torch.length ? '（含 PyTorch）' : ''}，` +
        `卸载 ${plan.remove.length} 个包${update.components.length ? `；运行组件：${update.components.join('、')}` : ''}`
    )

    const common = ['pip', 'install', '--python', p.python, '--target', target, '--no-deps', '--require-hashes']
    let stage: 1 | 2 = torch.length ? 1 : 2
    const timer = setInterval(() => onProgress({ stage, downloadedMB: dirSizeMB(cache) }), 1000)
    try {
      onProgress({ stage, downloadedMB: 0 })
      if (plan.remove.length) {
        onLog(`[audioer] 卸载不再需要的包：${plan.remove.join(' ')}`)
        await this.run(p.uv, ['pip', 'uninstall', '--python', p.python, '--target', target, ...plan.remove], cache, onLog)
      }
      if (torch.length) {
        const req = join(cache, 'requirements-torch.txt')
        writeFileSync(req, torch.map((r) => r.block).join('\n') + '\n')
        const torchArgs =
          sources.torch.kind === 'index'
            ? ['--index-url', sources.torch.url]
            : ['--no-index', '--find-links', sources.torch.url]
        onLog(`[audioer] 更新 PyTorch…`)
        await this.run(p.uv, [...common, ...torchArgs, '-r', req], cache, onLog)
      }
      stage = 2
      if (rest.length) {
        const req = join(cache, 'requirements-rest.txt')
        writeFileSync(req, rest.map((r) => r.block).join('\n') + '\n')
        onLog(`[audioer] 更新其余依赖…`)
        await this.run(p.uv, [...common, '--index-url', sources.pypi, '-r', req], cache, onLog)
      }
      onProgress({ stage: 3, downloadedMB: dirSizeMB(cache) })

      // 全部完成后才写新的标记：组件标记格式与后端 components.py 一致（它只比较 requirements）
      const now = new Date()
      for (const id of update.components) {
        writeFileSync(
          join(target, componentMarker(id)),
          JSON.stringify({ requirements: fileHash(manifests.get(id)!), pypi: sources.pypi, installedAt: Math.floor(now.getTime() / 1000) })
        )
      }
      // 新版本已没有清单的组件：包已在上面卸载，去掉标记
      for (const id of installedComponents(target)) {
        if (!manifests.has(id)) rmSync(join(target, componentMarker(id)), { force: true })
      }
      let previous: Record<string, unknown> = {}
      try {
        previous = JSON.parse(readFileSync(join(target, RUNTIME_MARKER), 'utf8')) as Record<string, unknown>
      } catch {
        /* 标记损坏：按新写入 */
      }
      writeFileSync(
        join(target, RUNTIME_MARKER),
        JSON.stringify({ ...previous, requirements: fileHash(p.requirements), sources, updatedAt: now.toISOString() })
      )
      rmSync(join(target, UPDATING_FLAG), { force: true })
      onLog(`[audioer] 运行环境已更新：${target}`)
    } finally {
      clearInterval(timer)
      removeCache(cache, onLog)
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

  /** 运行 uv；给出 stdout 时收集标准输出（不转发到日志），否则标准输出与错误输出都逐行转发到日志。 */
  private run(cmd: string, args: string[], cache: string, onLog: (line: string) => void, stdout?: string[]): Promise<void> {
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
      if (stdout) child.stdout?.on('data', (d: Buffer) => stdout.push(d.toString('utf8')))
      else child.stdout?.on('data', forward)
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
