import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * 运行环境的检查与增量更新计划（纯逻辑，不依赖 electron，便于单元测试；执行在 runtime.ts 的 RuntimeInstaller.update）。
 *
 * 应用升级可能改了依赖（基础清单 requirements.txt 或运行组件清单 components/<id>.txt 的内容变化）。
 * 已有的运行环境不再整体重装（约 3 GB），而是在原位置增量更新：
 *   - 版本变化或新增的包：用附带的 uv 安装（uv 在 --target 目录中会替换旧版本、跳过已装好的）
 *   - 新清单里没有的包：卸载
 *   - 装过的运行组件一并按新清单更新（未装过的仍在第一次用到时由后端安装）
 * 更新期间在运行环境目录写入 UPDATING_FLAG，完成后才写新的标记文件并删除它：中途中断时运行环境仍视为需要更新，
 * 下次启动重新执行（每一步都可重复执行）。
 *
 * 注意：附带的 Python 换了小版本（如 3.12 → 3.13）时已装的二进制包不能沿用，届时需改为整体重装。
 */

/** 基础运行环境的标记文件：记录基础清单的哈希（与 RuntimeInstaller 写入的格式一致） */
export const RUNTIME_MARKER = '.audioer-runtime.json'
/** 增量更新进行中的标记 */
export const UPDATING_FLAG = '.audioer-runtime-updating'
/** 增量更新的下载缓存（放在运行环境目录内：全机安装时只有该目录对普通用户可写，同一磁盘还能以硬链接安装） */
export const UPDATE_CACHE = '.audioer-update-cache'

/** 运行组件的标记文件名（格式由后端 components.py 定义：{"requirements": 清单哈希, ...}） */
export function componentMarker(id: string): string {
  return `.audioer-component-${id}.json`
}

const COMPONENT_MARKER_RE = /^\.audioer-component-(.+)\.json$/

/** 清单文件的哈希：sha256 前 16 位（与后端 components._file_hash 相同） */
export function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)
}

/** PEP 503 规范化包名（uv pip list 与清单中的写法可能不同：大小写、- _ .） */
export function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, '-')
}

export interface Requirement {
  /** 规范化的包名 */
  name: string
  version: string
  /** 清单中的完整条目（含续行的哈希），可原样写入新的清单 */
  block: string
}

/** 解析 uv export 生成的清单（name==version [; 环境标记] \ 加续行的 --hash），丢弃注释行。 */
export function parseRequirements(text: string): Requirement[] {
  const blocks: string[][] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (/^\s/.test(line) && blocks.length) blocks[blocks.length - 1].push(line)
    else blocks.push([line])
  }
  const out: Requirement[] = []
  for (const b of blocks) {
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;\\]+)/.exec(b[0])
    if (m) out.push({ name: normalizeName(m[1]), version: m[2].toLowerCase(), block: b.join('\n') })
  }
  return out
}

export interface UpdatePlan {
  /** 需要安装的条目（新增或版本变化） */
  install: Requirement[]
  /** 需要卸载的包名（新清单中已没有） */
  remove: string[]
}

/**
 * 比较已装的包（uv pip list --format json 的结果）与新清单，得出增量更新计划。
 * 只在其他平台安装的条目（环境标记不符）也会出现在 install 中，uv 安装时按标记跳过，无需在此处理。
 */
export function planUpdate(installed: { name: string; version: string }[], wanted: Requirement[]): UpdatePlan {
  const have = new Map(installed.map((p) => [normalizeName(p.name), p.version.toLowerCase()]))
  const want = new Set(wanted.map((r) => r.name))
  return {
    install: wanted.filter((r) => have.get(r.name) !== r.version),
    remove: [...have.keys()].filter((n) => !want.has(n)).sort()
  }
}

export interface RuntimeUpdate {
  /** 要更新的运行环境目录 */
  dir: string
  /** 基础依赖有变化（或上次更新未完成） */
  base: boolean
  /** 装过的运行组件（有标记文件且新版本仍有其清单）：全部按新清单更新，其包不会被当作多余的卸载 */
  components: string[]
  /** 其中清单有变化的 */
  outdatedComponents: string[]
}

export interface RuntimeCheck {
  /** 可直接使用的运行环境目录 */
  ready: string | null
  /** 不能直接使用、但可以增量更新的运行环境（没有 ready 时才有意义） */
  update: RuntimeUpdate | null
}

function readMarker(path: string): { requirements?: string } | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as { requirements?: string }
  } catch {
    return null
  }
}

/** 运行组件清单目录中的组件：id → 清单路径 */
export function componentManifests(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of names) if (name.endsWith('.txt')) out.set(basename(name, '.txt'), join(dir, name))
  return out
}

/** 运行环境目录中装过的运行组件（有标记文件的，含新版本已没有清单的） */
export function installedComponents(dir: string): string[] {
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names.map((n) => COMPONENT_MARKER_RE.exec(n)?.[1]).filter((id): id is string => !!id)
}

/**
 * 按顺序检查各运行环境目录：第一个完全可用的作为 ready；都不可用时，第一个装过（有标记文件）的作为增量更新对象。
 * 可用 = 基础清单哈希一致、没有未完成的更新、装过的运行组件清单哈希也一致。
 */
export function inspectRuntimes(dirs: string[], requirements: string, componentsDir: string): RuntimeCheck {
  const hash = fileHash(requirements)
  const manifests = componentManifests(componentsDir)
  let update: RuntimeUpdate | null = null
  for (const dir of dirs) {
    const marker = readMarker(join(dir, RUNTIME_MARKER))
    if (!marker) continue // 不是（完整安装过的）运行环境
    const base = marker.requirements !== hash || existsSync(join(dir, UPDATING_FLAG))
    const installed = installedComponents(dir)
    const components = installed.filter((id) => manifests.has(id))
    const outdatedComponents = components.filter(
      (id) => readMarker(join(dir, componentMarker(id)))?.requirements !== fileHash(manifests.get(id)!)
    )
    // 新版本已没有清单的组件：它的包要卸载，也算需要更新
    const removedComponents = installed.length !== components.length
    if (!base && outdatedComponents.length === 0 && !removedComponents) return { ready: dir, update: null }
    update ??= { dir, base, components, outdatedComponents }
  }
  return { ready: null, update }
}
