import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MIRRORS,
  GITHUB_PROBE_URL,
  MIRROR_CHOICES,
  normalizeProxyPrefix,
  probeTarget,
  PYPI_MIRRORS,
  PYPI_OFFICIAL,
  resolveSources,
  TORCH_MIRRORS,
  TORCH_OFFICIAL,
  type DownloadSources
} from '../download'

const mirror = (patch: Partial<DownloadSources> = {}): DownloadSources => ({ mode: 'mirror', ...DEFAULT_MIRRORS, ...patch })

describe('resolveSources', () => {
  it('direct mode uses official sources regardless of the mirror choices', () => {
    expect(resolveSources({ ...mirror({ github: 'ghfast' }), mode: 'direct' })).toEqual({
      model: 'huggingface',
      pypi: PYPI_OFFICIAL,
      torch: TORCH_OFFICIAL,
      githubProxy: null
    })
  })

  it('mirror mode uses each category choice', () => {
    expect(resolveSources(mirror({ model: 'hf-mirror', pypi: 'aliyun', torch: 'nju', github: 'ghproxy-net' }))).toEqual({
      model: 'hf-mirror',
      pypi: 'https://mirrors.aliyun.com/pypi/simple',
      torch: { kind: 'index', url: 'https://mirror.nju.edu.cn/pytorch/whl/cu126' },
      githubProxy: 'https://ghproxy.net/'
    })
  })

  it('custom GitHub proxy is normalized, and an invalid one falls back to direct GitHub', () => {
    expect(resolveSources(mirror({ github: 'custom', githubCustom: ' https://gh.example.com ' })).githubProxy).toBe(
      'https://gh.example.com/'
    )
    expect(resolveSources(mirror({ github: 'custom', githubCustom: 'gh.example.com' })).githubProxy).toBeNull()
    expect(resolveSources(mirror({ github: 'custom', githubCustom: '' })).githubProxy).toBeNull()
  })

  it('unknown ids from an older settings file fall back to the defaults', () => {
    const r = resolveSources(mirror({ pypi: 'gone' as never, torch: 'gone' as never }))
    expect(r.pypi).toBe(PYPI_MIRRORS[DEFAULT_MIRRORS.pypi])
    expect(r.torch).toBe(TORCH_MIRRORS[DEFAULT_MIRRORS.torch])
  })
})

describe('normalizeProxyPrefix', () => {
  it('matches the backend rules (normalize_github_proxy)', () => {
    expect(normalizeProxyPrefix('https://gh-proxy.com')).toBe('https://gh-proxy.com/')
    expect(normalizeProxyPrefix('http://x.example/gh/')).toBe('http://x.example/gh/')
    for (const bad of ['gh-proxy.com', 'ftp://x', 'https://', 'https://a b/', '']) expect(normalizeProxyPrefix(bad)).toBeNull()
  })
})

describe('probeTarget', () => {
  it('maps every candidate of every category to a target', () => {
    for (const [category, ids] of Object.entries(MIRROR_CHOICES)) {
      for (const id of ['direct', ...ids.filter((i) => i !== 'custom')]) {
        expect(probeTarget(category as keyof typeof MIRROR_CHOICES, id), `${category}/${id}`).not.toBeNull()
      }
    }
  })

  it('GitHub proxies are prefixed to the release asset; custom needs a valid prefix', () => {
    expect(probeTarget('github', 'direct')).toEqual({ kind: 'file', url: GITHUB_PROBE_URL })
    expect(probeTarget('github', 'gh-proxy')).toEqual({ kind: 'file', url: `https://gh-proxy.com/${GITHUB_PROBE_URL}` })
    expect(probeTarget('github', 'custom', 'https://p.example')).toEqual({ kind: 'file', url: `https://p.example/${GITHUB_PROBE_URL}` })
    expect(probeTarget('github', 'custom', 'nope')).toBeNull()
  })

  it('model probes hit the same file on each model site', () => {
    const urls = ['direct', 'hf-mirror', 'modelscope'].map((id) => (probeTarget('model', id) as { url: string }).url)
    expect(urls[0]).toContain('huggingface.co')
    expect(urls[1]).toContain('hf-mirror.com')
    expect(urls[2]).toContain('modelscope.cn')
    expect(new Set(urls.map((u) => u.split('/').pop())).size).toBe(1)
  })
})
