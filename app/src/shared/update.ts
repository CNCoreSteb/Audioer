/**
 * 应用更新：主进程（src/main/updater.ts）与渲染进程共用的类型与纯逻辑。
 *
 * 新版本信息取自 GitHub Release（`releases/latest`，只包含已发布的正式版，不含草稿与预发布）；
 * 安装版下载精简安装程序（完整版也用它升级，预装的运行环境在升级时保留，见 resources/installer.nsh），
 * 按同一 Release 中的 SHA256SUMS.txt 校验后运行。便携版与开发环境只提示并打开下载页。
 */

export const UPDATE_REPO = 'CNCoreSteb/Audioer'
/** 检查新版本的接口（GitHub REST API：最新的正式版） */
export const UPDATE_FEED = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`
export const RELEASES_PAGE = `https://github.com/${UPDATE_REPO}/releases`
/** Release 中的校验文件（由 .github/workflows/release.yml 生成） */
export const CHECKSUMS_ASSET = 'SHA256SUMS.txt'

/**
 * 当前程序的更新方式：
 * - installer：安装版（exe 旁有卸载程序），可在应用内下载安装程序并自动更新
 * - portable：便携版，只提示新版本并打开下载页
 * - dev：开发环境（未打包），同便携版
 */
export type UpdateMode = 'installer' | 'portable' | 'dev'

/** 安装版用来升级的安装程序（精简版；release.yml 产出的文件名，改名时两边同步） */
export function installerAssetName(version: string): string {
  return `Audioer-${version}-win-x64-lite-setup.exe`
}

export interface ReleaseAsset {
  name: string
  /** 字节数 */
  size: number
  url: string
  /** GitHub 计算的 SHA-256（小写十六进制）；接口没有返回时为空 */
  sha256?: string
}

/** 新版本的信息：提示用户之前必须全部取得 */
export interface ReleaseInfo {
  version: string
  tag: string
  /** Release 标题，如 Audioer v1.0.2 */
  name: string
  /** 更新说明（Markdown 原文） */
  notes: string
  /** 发布时间（ISO 8601） */
  publishedAt: string | null
  /** Release 页面 */
  url: string
  /** 安装版用来升级的安装程序；Release 中缺少时为 null（只能手动更新） */
  installer: ReleaseAsset | null
  /** 校验文件，安装程序没有 sha256 时使用；两者都没有时不能自动更新 */
  checksums: ReleaseAsset | null
}

export type UpdateError = { phase: 'check' | 'download' | 'install'; message: string }

export type UpdateState =
  | { status: 'idle' }
  | { status: 'checking' }
  /** 已是最新版本 */
  | { status: 'latest'; checkedAt: number }
  | { status: 'available'; release: ReleaseInfo; checkedAt: number }
  | { status: 'downloading'; release: ReleaseInfo; received: number; total: number }
  /** 安装程序已下载并校验，等待用户确认安装 */
  | { status: 'downloaded'; release: ReleaseInfo }
  /** 已启动安装程序（等待管理员确认），随后应用退出 */
  | { status: 'installing'; release: ReleaseInfo }
  /** release：出错时已知的新版本（下载 / 安装失败时仍可手动更新或重试） */
  | { status: 'error'; error: UpdateError; release?: ReleaseInfo; checkedAt?: number }

/** 上次自动更新的结果（应用重新打开后提示一次） */
export type UpdateNotice = { kind: 'updated'; version: string } | { kind: 'failed'; version: string }

export interface UpdateSnapshot {
  current: string
  mode: UpdateMode
  /** 启动时与每隔几小时自动检查 */
  autoCheck: boolean
  state: UpdateState
  notice: UpdateNotice | null
}

/** 检查结果中是否带有新版本（下载中 / 已下载 / 出错但已知新版本也算） */
export function releaseOf(state: UpdateState): ReleaseInfo | null {
  return 'release' in state && state.release ? state.release : null
}

type Version = { core: number[]; pre: string[] }

function parseVersion(v: string): Version | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim())
  if (!m) return null
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] }
}

/**
 * 按语义化版本比较：a > b 返回正数，相等返回 0，a < b 返回负数。
 * 预发布版本低于对应的正式版（1.0.2-beta.1 < 1.0.2）；无法解析的版本号视为最低。
 */
export function compareVersions(a: string, b: string): number {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  if (!va || !vb) return (va ? 1 : 0) - (vb ? 1 : 0)
  for (let i = 0; i < 3; i++) if (va.core[i] !== vb.core[i]) return va.core[i] - vb.core[i]
  if (!va.pre.length || !vb.pre.length) return (va.pre.length ? -1 : 0) - (vb.pre.length ? -1 : 0)
  for (let i = 0; i < Math.max(va.pre.length, vb.pre.length); i++) {
    const x = va.pre[i]
    const y = vb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y)
    } else if (nx !== ny) {
      return nx ? -1 : 1 // 数字标识符低于字母标识符
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/** 解析 sha256sum 格式的校验文件（`<哈希>  <文件名>`，文件名前可带 `*`），返回 文件名 → 小写哈希 */
export function parseChecksums(text: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line)
    if (m) map.set(m[2], m[1].toLowerCase())
  }
  return map
}

/** 把 GitHub API 返回的 Release 转为 ReleaseInfo；不是合法的正式版时抛出 */
export function parseRelease(json: unknown): ReleaseInfo {
  const r = json as Record<string, unknown>
  const tag = typeof r?.tag_name === 'string' ? r.tag_name : ''
  const version = tag.replace(/^v/, '')
  if (!parseVersion(version)) throw new Error(`无法识别的版本号：${tag || '（空）'}`)
  if (r.draft === true || r.prerelease === true) throw new Error(`${tag} 不是正式版`)
  const assets: ReleaseAsset[] = Array.isArray(r.assets)
    ? r.assets.flatMap((a: Record<string, unknown>) =>
        typeof a?.name === 'string' && typeof a.browser_download_url === 'string'
          ? [
              {
                name: a.name,
                size: typeof a.size === 'number' ? a.size : 0,
                url: a.browser_download_url,
                sha256: /^sha256:([0-9a-f]{64})$/i.exec(String(a.digest))?.[1].toLowerCase()
              }
            ]
          : []
      )
    : []
  const find = (name: string): ReleaseAsset | null => assets.find((a) => a.name === name) ?? null
  return {
    version,
    tag,
    name: typeof r.name === 'string' && r.name ? r.name : `Audioer ${tag}`,
    notes: typeof r.body === 'string' ? r.body : '',
    publishedAt: typeof r.published_at === 'string' ? r.published_at : null,
    url: typeof r.html_url === 'string' ? r.html_url : `${RELEASES_PAGE}/tag/${tag}`,
    installer: find(installerAssetName(version)),
    checksums: find(CHECKSUMS_ASSET)
  }
}

/** Release 能否在应用内下载安装：有安装程序，且能取得它的校验值 */
export function isInstallable(release: ReleaseInfo): boolean {
  return !!release.installer && (!!release.installer.sha256 || !!release.checksums)
}

/**
 * 下载地址经 GitHub 加速代理（前缀 + 原始地址，见 shared/download.ts）；proxy 为 null 时直连。
 * 代理只用于 github.com 的地址（Release 附件都在 github.com 下），其他地址直连
 */
export function viaProxy(url: string, proxy: string | null): string {
  return proxy && url.startsWith('https://github.com/') ? proxy + url : url
}
