import { describe, expect, it } from 'vitest'
import { compareVersions, installerAssetName, isInstallable, parseChecksums, parseRelease, viaProxy } from '../update'

describe('compareVersions', () => {
  it('orders by major, minor and patch', () => {
    expect(compareVersions('1.0.2', '1.0.1')).toBeGreaterThan(0)
    expect(compareVersions('1.0.1', '1.0.1')).toBe(0)
    expect(compareVersions('1.0.10', '1.0.9')).toBeGreaterThan(0)
    expect(compareVersions('2.0.0', '1.9.9')).toBeGreaterThan(0)
    expect(compareVersions('v1.1.0', '1.0.5')).toBeGreaterThan(0)
  })

  it('puts pre-releases before the release and orders their identifiers', () => {
    expect(compareVersions('1.0.2-beta.1', '1.0.2')).toBeLessThan(0)
    expect(compareVersions('1.0.2', '1.0.2-beta.1')).toBeGreaterThan(0)
    expect(compareVersions('1.0.2-beta.2', '1.0.2-beta.10')).toBeLessThan(0)
    expect(compareVersions('1.0.2-alpha', '1.0.2-beta')).toBeLessThan(0)
    expect(compareVersions('1.0.2-beta', '1.0.2-beta.1')).toBeLessThan(0)
    expect(compareVersions('1.0.2-1', '1.0.2-alpha')).toBeLessThan(0)
    expect(compareVersions('1.0.2-beta.1', '1.0.1')).toBeGreaterThan(0)
  })

  it('treats unparsable versions as lowest', () => {
    expect(compareVersions('garbage', '0.0.1')).toBeLessThan(0)
    expect(compareVersions('1.0.0', 'garbage')).toBeGreaterThan(0)
    expect(compareVersions('x', 'y')).toBe(0)
  })
})

describe('parseChecksums', () => {
  it('reads sha256sum output, with or without the binary marker', () => {
    const a = 'a'.repeat(64)
    const b = 'B'.repeat(64)
    const map = parseChecksums(`${a}  Audioer-1.0.2-win-x64-lite-setup.exe\r\n${b} *SHA256SUMS extra.txt\nnot a line\n`)
    expect(map.get('Audioer-1.0.2-win-x64-lite-setup.exe')).toBe(a)
    expect(map.get('SHA256SUMS extra.txt')).toBe('b'.repeat(64))
    expect(map.size).toBe(2)
  })
})

describe('parseRelease', () => {
  const asset = (name: string, size = 1): Record<string, unknown> => ({
    name,
    size,
    browser_download_url: `https://github.com/CNCoreSteb/Audioer/releases/download/v1.0.2/${name}`
  })

  it('extracts version, notes and the installer used for updating', () => {
    const info = parseRelease({
      tag_name: 'v1.0.2',
      name: 'Audioer v1.0.2',
      body: '## 改动',
      published_at: '2026-12-20T08:00:00Z',
      html_url: 'https://github.com/CNCoreSteb/Audioer/releases/tag/v1.0.2',
      draft: false,
      prerelease: false,
      assets: [asset('Audioer-1.0.2-win-x64-full-setup.exe', 9), asset(installerAssetName('1.0.2'), 5), asset('SHA256SUMS.txt')]
    })
    expect(info).toMatchObject({ version: '1.0.2', tag: 'v1.0.2', notes: '## 改动', publishedAt: '2026-12-20T08:00:00Z' })
    expect(info.installer).toMatchObject({ name: 'Audioer-1.0.2-win-x64-lite-setup.exe', size: 5 })
    expect(info.checksums?.name).toBe('SHA256SUMS.txt')
  })

  it('reports missing assets as null and fills defaults', () => {
    const info = parseRelease({ tag_name: 'v1.0.3', assets: [] })
    expect(info.installer).toBeNull()
    expect(info.checksums).toBeNull()
    expect(info.name).toBe('Audioer v1.0.3')
    expect(info.url).toBe('https://github.com/CNCoreSteb/Audioer/releases/tag/v1.0.3')
  })

  it('rejects drafts, pre-releases and bad tags', () => {
    expect(() => parseRelease({ tag_name: 'v1.0.2', draft: true })).toThrow()
    expect(() => parseRelease({ tag_name: 'v1.0.2-beta.1', prerelease: true })).toThrow()
    expect(() => parseRelease({ tag_name: 'nightly' })).toThrow()
    expect(() => parseRelease(null)).toThrow()
  })
})

describe('viaProxy', () => {
  it('prefixes the proxy or keeps the url', () => {
    expect(viaProxy('https://github.com/a', 'https://gh-proxy.com/')).toBe('https://gh-proxy.com/https://github.com/a')
    expect(viaProxy('https://github.com/a', null)).toBe('https://github.com/a')
  })

  it('only proxies github.com urls', () => {
    expect(viaProxy('http://127.0.0.1:9/a', 'https://gh-proxy.com/')).toBe('http://127.0.0.1:9/a')
    expect(viaProxy('https://example.com/a', 'https://gh-proxy.com/')).toBe('https://example.com/a')
  })
})

describe('isInstallable', () => {
  it('needs an installer and a way to verify it', () => {
    const installer = { name: installerAssetName('1.0.2'), size: 1, browser_download_url: 'https://github.com/x' }
    const sums = { name: 'SHA256SUMS.txt', size: 1, browser_download_url: 'https://github.com/y' }
    const parse = (assets: unknown[]): ReturnType<typeof parseRelease> => parseRelease({ tag_name: 'v1.0.2', assets })
    const digest = `sha256:${'AB'.repeat(32)}`
    expect(parse([{ ...installer, digest }]).installer?.sha256).toBe('ab'.repeat(32))
    expect(isInstallable(parse([{ ...installer, digest }]))).toBe(true)
    expect(isInstallable(parse([installer, sums]))).toBe(true)
    expect(isInstallable(parse([installer]))).toBe(false)
    expect(isInstallable(parse([{ ...installer, digest: 'md5:abc' }]))).toBe(false)
    expect(isInstallable(parse([sums]))).toBe(false)
  })
})
