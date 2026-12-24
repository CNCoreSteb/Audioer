import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installerAssetName, type UpdateSnapshot } from '../../shared/update'
import { CLEANUP_RETRY_INTERVAL, consumePendingNotice, installerCommand, Updater, type FetchLike, type UpdaterOptions } from '../updater'

// 模拟删除失败：安装程序以 --force-run 重新打开应用时自己还没退出，下载目录里的安装程序仍被占用。
// 只对 locked.path 生效，按 locked.failures 次数抛出 EBUSY，其余调用照常执行
const locked = vi.hoisted(() => ({ path: '', failures: 0 }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    rmSync: (...args: Parameters<typeof fs.rmSync>): void => {
      if (locked.failures > 0 && String(args[0]) === locked.path) {
        locked.failures--
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rm '${locked.path}'`), { code: 'EBUSY' })
      }
      fs.rmSync(...args)
    }
  }
})

const FEED = 'https://api.example/releases/latest'
const DL = 'https://github.com/CNCoreSteb/Audioer/releases/download/v1.0.2'
const INSTALLER = installerAssetName('1.0.2')
const PAYLOAD = new TextEncoder().encode('fake installer '.repeat(1000))
const sha = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex')

function release(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: 'v1.0.2',
    name: 'Audioer v1.0.2',
    body: '## 改动\n- 新功能',
    published_at: '2026-12-20T08:00:00Z',
    html_url: 'https://github.com/CNCoreSteb/Audioer/releases/tag/v1.0.2',
    assets: [
      { name: INSTALLER, size: PAYLOAD.byteLength, browser_download_url: `${DL}/${INSTALLER}` },
      { name: 'SHA256SUMS.txt', size: 100, browser_download_url: `${DL}/SHA256SUMS.txt` }
    ],
    ...overrides
  }
}

/** 按地址返回内容的假 fetch；记录请求过的地址 */
function fakeFetch(routes: Record<string, () => Response>): FetchLike & { urls: string[] } {
  const urls: string[] = []
  const fn = (async (url: string) => {
    urls.push(url)
    const route = routes[url]
    return route ? route() : new Response('not found', { status: 404 })
  }) as FetchLike & { urls: string[] }
  fn.urls = urls
  return fn
}

const json = (body: unknown, status = 200) => (): Response => new Response(JSON.stringify(body), { status })
const text = (body: string) => (): Response => new Response(body)
const bytes = (body: Uint8Array) => (): Response => new Response(body)

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'audioer-updater-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function makeUpdater(fetch: FetchLike, overrides: Partial<UpdaterOptions> = {}): { updater: Updater; opts: UpdaterOptions } {
  const opts: UpdaterOptions = {
    current: '1.0.1',
    mode: 'installer',
    feedUrl: FEED,
    fetch,
    downloadDir: join(dir, 'updates'),
    pendingFile: join(dir, 'update-pending.json'),
    autoCheck: true,
    saveAutoCheck: vi.fn(),
    launchInstaller: vi.fn(async () => undefined),
    beforeInstall: vi.fn(async () => undefined),
    afterInstallCancelled: vi.fn(async () => undefined),
    quit: vi.fn(),
    now: () => 1000,
    ...overrides
  }
  return { updater: new Updater(opts), opts }
}

const routesFor = (sums = `${sha(PAYLOAD)}  ${INSTALLER}\n`): Record<string, () => Response> => ({
  [FEED]: json(release()),
  [`${DL}/SHA256SUMS.txt`]: text(sums),
  [`${DL}/${INSTALLER}`]: bytes(PAYLOAD)
})

describe('Updater.check', () => {
  it('reports a newer release with everything needed to prompt', async () => {
    const { updater } = makeUpdater(fakeFetch(routesFor()))
    const states: string[] = []
    updater.onChange((s) => states.push(s.state.status))
    const snap = await updater.check({ manual: false })
    expect(states).toEqual(['checking', 'available'])
    expect(snap.state).toMatchObject({
      status: 'available',
      release: { version: '1.0.2', notes: '## 改动\n- 新功能', installer: { name: INSTALLER, size: PAYLOAD.byteLength } }
    })
  })

  it('reports latest when the release is not newer', async () => {
    for (const current of ['1.0.2', '1.0.3']) {
      const { updater } = makeUpdater(fakeFetch(routesFor()), { current })
      expect((await updater.check({ manual: true })).state).toEqual({ status: 'latest', checkedAt: 1000 })
    }
  })

  it('offers the release to a pre-release of the same version', async () => {
    const { updater } = makeUpdater(fakeFetch(routesFor()), { current: '1.0.2-beta.1' })
    expect((await updater.check({ manual: false })).state.status).toBe('available')
  })

  it('shows manual check failures but keeps a known release on automatic failures', async () => {
    const routes = routesFor()
    const { updater } = makeUpdater(fakeFetch(routes))
    await updater.check({ manual: false })
    routes[FEED] = json({ message: 'rate limited' }, 403)
    expect((await updater.check({ manual: false })).state.status).toBe('available')
    const failed = (await updater.check({ manual: true })).state
    expect(failed).toMatchObject({ status: 'error', error: { phase: 'check' }, release: { version: '1.0.2' } })
    expect(failed.status === 'error' && failed.error.message).toContain('HTTP 403')
  })

  it('turns network errors into an error state', async () => {
    const { updater } = makeUpdater(async () => {
      throw new TypeError('fetch failed')
    })
    expect((await updater.check({ manual: false })).state).toMatchObject({ status: 'error', error: { phase: 'check', message: 'fetch failed' } })
  })

  it('persists the auto-check switch', () => {
    const { updater, opts } = makeUpdater(fakeFetch({}))
    expect(updater.setAutoCheck(false).autoCheck).toBe(false)
    expect(opts.saveAutoCheck).toHaveBeenCalledWith(false)
  })
})

describe('Updater.download', () => {
  it('downloads through the proxy, verifies and keeps only this installer', async () => {
    const proxy = 'https://proxy.example/'
    // 只有安装程序经代理下载；校验文件直连 GitHub，代理无法同时替换两者
    const routes = Object.fromEntries(Object.entries(routesFor()).map(([k, v]) => [k.endsWith('.exe') ? proxy + k : k, v]))
    const fetch = fakeFetch(routes)
    const { updater, opts } = makeUpdater(fetch)
    mkdirSync(opts.downloadDir, { recursive: true })
    writeFileSync(join(opts.downloadDir, 'Audioer-1.0.1-win-x64-lite-setup.exe'), 'old')
    await updater.check({ manual: false })
    const progress: UpdateSnapshot[] = []
    updater.onChange((s) => progress.push(s))
    const snap = await updater.download(proxy)
    expect(snap.state.status).toBe('downloaded')
    expect(fetch.urls).toEqual([FEED, `${DL}/SHA256SUMS.txt`, `${proxy}${DL}/${INSTALLER}`])
    expect(readdirSync(opts.downloadDir)).toEqual([INSTALLER])
    expect(sha(readFileSync(join(opts.downloadDir, INSTALLER)))).toBe(sha(PAYLOAD))
    const last = progress.filter((s) => s.state.status === 'downloading').pop()
    expect(last?.state).toMatchObject({ received: PAYLOAD.byteLength, total: PAYLOAD.byteLength })
  })

  it('verifies against the digest from the GitHub API without downloading the checksum file', async () => {
    const proxy = 'https://proxy.example/'
    const url = `${DL}/${INSTALLER}`
    const asset = { name: INSTALLER, size: PAYLOAD.byteLength, browser_download_url: url }
    for (const [digest, expected] of [
      [`sha256:${sha(PAYLOAD)}`, 'downloaded'],
      [`sha256:${'0'.repeat(64)}`, 'error']
    ]) {
      const fetch = fakeFetch({ [FEED]: json(release({ assets: [{ ...asset, digest }] })), [proxy + url]: bytes(PAYLOAD) })
      const { updater } = makeUpdater(fetch)
      await updater.check({ manual: false })
      expect((await updater.download(proxy)).state.status).toBe(expected)
      expect(fetch.urls).toEqual([FEED, proxy + url])
      rmSync(join(dir, 'updates'), { recursive: true, force: true })
    }
  })

  it('rejects an installer whose checksum does not match', async () => {
    const { updater, opts } = makeUpdater(fakeFetch(routesFor(`${'0'.repeat(64)}  ${INSTALLER}\n`)))
    await updater.check({ manual: false })
    const snap = await updater.download(null)
    expect(snap.state).toMatchObject({ status: 'error', error: { phase: 'download' }, release: { version: '1.0.2' } })
    expect(snap.state.status === 'error' && snap.state.error.message).toContain('SHA-256')
    expect(readdirSync(opts.downloadDir)).toEqual([])
  })

  it('fails when the checksum file does not list the installer', async () => {
    const { updater } = makeUpdater(fakeFetch(routesFor(`${'0'.repeat(64)}  other.exe\n`)))
    await updater.check({ manual: false })
    const snap = await updater.download(null)
    expect(snap.state.status === 'error' && snap.state.error.message).toContain(INSTALLER)
  })

  it('reuses an already downloaded installer that passes verification', async () => {
    const fetch = fakeFetch(routesFor())
    const { updater, opts } = makeUpdater(fetch)
    mkdirSync(opts.downloadDir, { recursive: true })
    writeFileSync(join(opts.downloadDir, INSTALLER), PAYLOAD)
    await updater.check({ manual: false })
    expect((await updater.download(null)).state.status).toBe('downloaded')
    expect(fetch.urls).not.toContain(`${DL}/${INSTALLER}`)
  })

  it('goes back to available when cancelled and removes the partial file', async () => {
    const routes = routesFor()
    let started!: () => void
    const startedP = new Promise<void>((r) => (started = r))
    const fetch: FetchLike = async (url, init) => {
      if (url !== `${DL}/${INSTALLER}`) return routes[url]()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(PAYLOAD.slice(0, 100))
          init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
          started()
        }
      })
      return new Response(stream)
    }
    const { updater, opts } = makeUpdater(fetch)
    await updater.check({ manual: false })
    const pending = updater.download(null)
    await startedP
    updater.cancelDownload()
    expect((await pending).state.status).toBe('available')
    expect(readdirSync(opts.downloadDir)).toEqual([])
  })

  it('refuses to download on portable builds', async () => {
    const { updater } = makeUpdater(fakeFetch(routesFor()), { mode: 'portable' })
    await updater.check({ manual: false })
    expect((await updater.download(null)).state).toMatchObject({ status: 'error', error: { phase: 'download' } })
  })
})

describe('Updater.install', () => {
  async function downloaded(overrides: Partial<UpdaterOptions> = {}): Promise<{ updater: Updater; opts: UpdaterOptions }> {
    const made = makeUpdater(fakeFetch(routesFor()), overrides)
    await made.updater.check({ manual: false })
    await made.updater.download(null)
    return made
  }

  it('stops the backend, launches the installer, records the target and quits', async () => {
    const { updater, opts } = await downloaded()
    expect(await updater.install()).toEqual({ ok: true })
    expect(opts.beforeInstall).toHaveBeenCalledOnce()
    expect(opts.launchInstaller).toHaveBeenCalledWith(join(opts.downloadDir, INSTALLER))
    expect(opts.quit).toHaveBeenCalledOnce()
    expect(JSON.parse(readFileSync(opts.pendingFile, 'utf8'))).toMatchObject({ version: '1.0.2', from: '1.0.1' })

    // 安装程序装完重新打开新版本：提示已更新，删除下载的安装程序
    const { updater: next } = makeUpdater(fakeFetch({}), { current: '1.0.2' })
    expect(next.snapshot().notice).toEqual({ kind: 'updated', version: '1.0.2' })
    expect(existsSync(opts.downloadDir)).toBe(false)
    expect(existsSync(opts.pendingFile)).toBe(false)
  })

  it('records the target before launching the installer, which may close the app right away', async () => {
    let recorded: unknown = null
    const { updater, opts } = await downloaded({
      launchInstaller: vi.fn(async () => {
        recorded = JSON.parse(readFileSync(opts.pendingFile, 'utf8'))
      })
    })
    expect(await updater.install()).toEqual({ ok: true })
    expect(recorded).toMatchObject({ version: '1.0.2', from: '1.0.1' })
  })

  it('still starts when the installer is locked after the update, and removes it later', async () => {
    const { updater, opts } = await downloaded()
    await updater.install()
    vi.useFakeTimers()
    try {
      locked.path = opts.downloadDir
      locked.failures = 2
      // 构造时不能抛出（实机升级中曾因此不再创建窗口），记录照常读取
      const { updater: next } = makeUpdater(fakeFetch({}), { current: '1.0.2' })
      expect(next.snapshot().notice).toEqual({ kind: 'updated', version: '1.0.2' })
      expect(existsSync(opts.downloadDir)).toBe(true)
      vi.advanceTimersByTime(CLEANUP_RETRY_INTERVAL)
      expect(existsSync(opts.downloadDir)).toBe(true)
      vi.advanceTimersByTime(CLEANUP_RETRY_INTERVAL)
      expect(existsSync(opts.downloadDir)).toBe(false)
    } finally {
      locked.failures = 0
      vi.useRealTimers()
    }
  })

  it('restores the backend and waits again when the installer does not start', async () => {
    const { updater, opts } = await downloaded({
      launchInstaller: vi.fn(async () => {
        throw new Error('安装程序没有启动（可能拒绝了管理员确认，退出码 1）')
      })
    })
    const result = await updater.install()
    expect(result).toMatchObject({ ok: false, error: { phase: 'install' } })
    expect(opts.afterInstallCancelled).toHaveBeenCalledOnce()
    expect(opts.quit).not.toHaveBeenCalled()
    expect(existsSync(opts.pendingFile)).toBe(false)
    expect(updater.snapshot().state.status).toBe('downloaded')
  })

  it('does not run an installer that changed after download', async () => {
    const { updater, opts } = await downloaded()
    writeFileSync(join(opts.downloadDir, INSTALLER), 'tampered')
    expect((await updater.install()).ok).toBe(false)
    expect(opts.launchInstaller).not.toHaveBeenCalled()
    expect(opts.beforeInstall).not.toHaveBeenCalled()
    expect(updater.snapshot().state.status).toBe('available')
  })

  it('refuses to install before downloading', async () => {
    const { updater, opts } = makeUpdater(fakeFetch(routesFor()))
    await updater.check({ manual: false })
    expect((await updater.install()).ok).toBe(false)
    expect(opts.beforeInstall).not.toHaveBeenCalled()
  })
})

describe('consumePendingNotice', () => {
  it('reports a failed update when the old version is still running, and removes the record', () => {
    const file = join(dir, 'pending.json')
    writeFileSync(file, JSON.stringify({ version: '1.0.2', from: '1.0.1' }))
    expect(consumePendingNotice(file, '1.0.1')).toEqual({ kind: 'failed', version: '1.0.2' })
    expect(existsSync(file)).toBe(false)
    expect(consumePendingNotice(file, '1.0.1')).toBeNull()
  })

  it('ignores a corrupt record', () => {
    const file = join(dir, 'pending.json')
    writeFileSync(file, '{oops')
    expect(consumePendingNotice(file, '1.0.1')).toBeNull()
    expect(existsSync(file)).toBe(false)
  })
})

describe('installerCommand', () => {
  it('runs the installer elevated and silently, with the path safely quoted', () => {
    const file = "C:\\Users\\O'Brien\\AppData\\Roaming\\Audioer\\updates\\Audioer setup.exe"
    const { command, args } = installerCommand(file)
    expect(command).toBe('powershell.exe')
    expect(args.slice(0, -1)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand'])
    const script = Buffer.from(args[args.length - 1], 'base64').toString('utf16le')
    expect(script).toContain("-FilePath 'C:\\Users\\O''Brien\\AppData\\Roaming\\Audioer\\updates\\Audioer setup.exe'")
    expect(script).toContain("-ArgumentList '--updated','/S','--force-run' -Verb RunAs")
  })
})
