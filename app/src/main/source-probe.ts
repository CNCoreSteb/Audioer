import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProbeTarget, SourceSpeed } from '../shared/download'

/**
 * 下载源测速（主进程）：用 Chromium 网络栈下载目标的前若干 MB，得到首字节延迟与单连接速度。
 * 与浏览器一致地使用系统证书库与代理设置。设置页“测速”与首次运行安装向导共用。
 */

export interface ProbeLimits {
  /** 最多下载的字节数 */
  maxBytes: number
  /** 收到首字节后最多计时的秒数 */
  maxSeconds: number
}

/** 设置页逐个镜像测速：每个候选尽量短 */
export const QUICK_PROBE: ProbeLimits = { maxBytes: 8 << 20, maxSeconds: 4 }
/** 安装向导只比较两个源：测得更准一些 */
export const FULL_PROBE: ProbeLimits = { maxBytes: 16 << 20, maxSeconds: 6 }

const CONNECT_TIMEOUT = 10_000

// 测速必须绕过 Chromium 的 HTTP 缓存：否则第二次测速会直接读本地缓存，得到几百 MB/s、1 ms 的假结果。
// cache: 'no-store' 禁止读写缓存；静态文件服务器（PyPI / PyTorch 镜像）再加唯一查询参数确保缓存键不同。
// 模型站与 GitHub 的地址会重定向到带签名的 CDN 地址，不加查询参数以免影响签名。
const NO_CACHE = { cache: 'no-store' as const, headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } }
const bust = (url: string): string => `${url}${url.includes('?') ? '&' : '?'}audioer-nocache=${Date.now()}`

// 与实际下载程序使用同类的 User-Agent：PyPI / PyTorch 由 uv 安装，模型与 GitHub 由后端（httpx）下载。
// 不能用 Chromium 默认的浏览器 UA：清华 TUNA、北外等镜像会以 403 拒绝浏览器 UA（防爬虫），测速会误判为不可用。
// 注意不要带 speedtest 等字样：中科大等镜像会拒绝测速工具的 UA
const UV_UA = 'uv/0.12'
const BACKEND_UA = 'audioer-backend'

/** 依赖清单锁定的 torch 在 Windows 上的安装包文件名，如 torch-2.14.1+cu126-cp312-cp312-win_amd64.whl */
export function torchWheelName(): string {
  // 打包版读随附的依赖清单（resources/backend/requirements.txt）；开发时读仓库里的 backend/uv.lock
  const requirements = join(process.resourcesPath, 'backend', 'requirements.txt')
  let version: string | undefined
  if (existsSync(requirements)) {
    version = /^torch==(\S+)/m.exec(readFileSync(requirements, 'utf8'))?.[1]
  } else {
    const lock = join(app.getAppPath(), '..', 'backend', 'uv.lock')
    if (existsSync(lock)) {
      version = /^name = "torch"\r?\nversion = "([^"]+)"/m.exec(readFileSync(lock, 'utf8'))?.[1]
    }
  }
  if (!version) throw new Error('依赖清单中没有 torch')
  return `torch-${version}-cp312-cp312-win_amd64.whl`
}

/** 测一个下载源。不会抛出：失败时返回 { ok: false, error }。 */
export async function probeSource(target: ProbeTarget, limits: ProbeLimits = QUICK_PROBE): Promise<SourceSpeed> {
  try {
    switch (target.kind) {
      case 'file':
        return await measureDownload(target.url, limits, BACKEND_UA)
      case 'torch': {
        const wheel = encodeURIComponent(torchWheelName())
        const base = target.index.url.endsWith('/') ? target.index.url : `${target.index.url}/`
        return await measureDownload(bust(base + wheel), limits, UV_UA, 'PyTorch')
      }
      case 'pypi': {
        // 先取索引页（连通性 + 镜像是否正常），再从页面里挑一个 numpy 的 Windows 安装包测速度
        const page = `${target.index.replace(/\/$/, '')}/numpy/`
        const res = await fetchWithTimeout(bust(page), UV_UA)
        if (!res.ok) return { ok: false, error: `PyPI ${res.status}` }
        const html = await res.text()
        const hrefs = [...html.matchAll(/href="([^"]*numpy-[^"/]*-cp312-cp312-win_amd64\.whl[^"]*)"/g)].map((m) => m[1])
        if (!hrefs.length) return { ok: false, error: 'PyPI 索引页中没有安装包' }
        // 取最后一个（最新版本）；去掉 #sha256=… 片段，相对地址按索引页解析
        const wheel = new URL(hrefs[hrefs.length - 1].replace(/&amp;/g, '&'), res.url || page)
        wheel.hash = ''
        return await measureDownload(bust(wheel.toString()), limits, UV_UA, 'PyPI')
      }
    }
  } catch (err) {
    const e = err as Error
    return { ok: false, error: e.name === 'AbortError' || e.name === 'TimeoutError' ? '连接超时' : e.message }
  }
}

async function fetchWithTimeout(url: string, userAgent: string): Promise<Response> {
  const { net } = await import('electron')
  return net.fetch(url, {
    ...NO_CACHE,
    headers: { ...NO_CACHE.headers, 'User-Agent': userAgent },
    signal: AbortSignal.timeout(CONNECT_TIMEOUT)
  })
}

/** 下载 url 的前 maxBytes 字节（Range），返回首字节延迟与速度；label 用于错误信息 */
async function measureDownload(url: string, limits: ProbeLimits, userAgent: string, label = 'HTTP'): Promise<SourceSpeed> {
  const { net } = await import('electron')
  const started = performance.now()
  let first = 0
  let bytes = 0
  // 已收到数据时按实际下载量计算速度（即使随后被中止也算有效结果）
  const result = (): SourceSpeed => {
    const seconds = (performance.now() - first) / 1000
    return { ok: true, mbps: seconds > 0 ? bytes / 2 ** 20 / seconds : 0, latencyMs: Math.round(first - started) }
  }
  const controller = new AbortController()
  // 连接阶段最多等 CONNECT_TIMEOUT；收到首字节后再给 maxSeconds + 3 秒兜底（防止中途卡住不返回）
  let timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT)
  try {
    const res = await net.fetch(url, {
      ...NO_CACHE,
      headers: { ...NO_CACHE.headers, 'User-Agent': userAgent, Range: `bytes=0-${limits.maxBytes - 1}` },
      signal: controller.signal
    })
    if (!res.ok || !res.body) return { ok: false, error: `${label} ${res.status}` }
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!first) {
        first = performance.now()
        clearTimeout(timer)
        timer = setTimeout(() => controller.abort(), (limits.maxSeconds + 3) * 1000)
      }
      bytes += value.byteLength
      if (bytes >= limits.maxBytes || performance.now() - first >= limits.maxSeconds * 1000) break
    }
    await reader.cancel().catch(() => {})
    return bytes > 0 ? result() : { ok: false, error: '没有收到数据' }
  } catch (err) {
    if (first && bytes > 0) return result()
    const e = err as Error
    return { ok: false, error: e.name === 'AbortError' ? '连接超时' : e.message }
  } finally {
    clearTimeout(timer)
  }
}
