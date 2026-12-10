/**
 * 下载源（全局设置）：一键在“直连”（官方源）与“国内镜像”之间切换；国内镜像模式下每类资源可单独选择镜像。
 *
 * 作用范围：
 *   - 模型（语音识别 / 翻译模型）：HuggingFace 官方，或魔搭 ModelScope / hf-mirror（后端 models/sources.py）
 *   - Python 依赖（PyPI）与 PyTorch：打包版首次运行安装运行环境（主进程 runtime.ts）
 *   - GitHub：llama.cpp 推理程序（后端 llm/runtime.py），国内经加速代理（前缀 + 原始地址，内容仍校验 SHA-256）
 *
 * 设置保存在渲染进程（store/settings.ts 的 download），每次下载 / 安装时用 resolveSources 解析成具体地址，
 * 再传给主进程或后端；后端不保存下载源。
 */

export type DownloadMode = 'direct' | 'mirror'
export type ModelMirror = 'modelscope' | 'hf-mirror'
export type PypiMirror = 'tuna' | 'aliyun' | 'tencent' | 'huawei' | 'ustc' | 'bfsu' | 'nju' | 'sjtu'
export type TorchMirror = 'aliyun' | 'nju' | 'sjtu'
export type GithubMirror = 'gh-proxy' | 'ghfast' | 'ghproxy-net' | 'custom'

export interface DownloadSources {
  mode: DownloadMode
  /** 以下为国内镜像模式下各类资源的选择；直连模式下保留，切回镜像时继续使用 */
  model: ModelMirror
  pypi: PypiMirror
  torch: TorchMirror
  github: GithubMirror
  /** github 为 custom 时的代理前缀，如 https://example.com/ */
  githubCustom: string
}

export const DEFAULT_MIRRORS: Omit<DownloadSources, 'mode'> = {
  model: 'modelscope',
  pypi: 'tuna',
  torch: 'aliyun',
  github: 'gh-proxy',
  githubCustom: ''
}

/** 资源类别（测速与界面分组用） */
export type SourceCategory = 'model' | 'pypi' | 'torch' | 'github'

/** 后端模型下载源 id（与 backend models/sources.py 的 SOURCES 一致） */
export type ModelSourceId = 'huggingface' | ModelMirror

export const PYPI_OFFICIAL = 'https://pypi.org/simple'
export const PYPI_MIRRORS: Record<PypiMirror, string> = {
  tuna: 'https://pypi.tuna.tsinghua.edu.cn/simple',
  aliyun: 'https://mirrors.aliyun.com/pypi/simple',
  tencent: 'https://mirrors.cloud.tencent.com/pypi/simple',
  huawei: 'https://repo.huaweicloud.com/repository/pypi/simple',
  ustc: 'https://mirrors.ustc.edu.cn/pypi/simple',
  bfsu: 'https://mirrors.bfsu.edu.cn/pypi/web/simple',
  nju: 'https://mirror.nju.edu.cn/pypi/web/simple',
  sjtu: 'https://mirror.sjtu.edu.cn/pypi/web/simple'
}

/**
 * PyTorch（CUDA 12.6）安装包来源：index 为 PEP 503 简单索引（uv 的 --index-url），
 * flat 为平铺目录（--find-links）。两种都可直接拼上安装包文件名下载（测速用）。
 */
export interface TorchIndex {
  kind: 'index' | 'flat'
  url: string
}
export const TORCH_OFFICIAL: TorchIndex = { kind: 'index', url: 'https://download.pytorch.org/whl/cu126' }
export const TORCH_MIRRORS: Record<TorchMirror, TorchIndex> = {
  aliyun: { kind: 'flat', url: 'https://mirrors.aliyun.com/pytorch-wheels/cu126/' },
  nju: { kind: 'index', url: 'https://mirror.nju.edu.cn/pytorch/whl/cu126' },
  sjtu: { kind: 'index', url: 'https://mirror.sjtu.edu.cn/pytorch-wheels/cu126' }
}

/** GitHub 加速代理（第三方服务，可用性随时变化；用法：前缀 + 原始 GitHub 地址） */
export const GITHUB_PROXIES: Record<Exclude<GithubMirror, 'custom'>, string> = {
  'gh-proxy': 'https://gh-proxy.com/',
  ghfast: 'https://ghfast.top/',
  'ghproxy-net': 'https://ghproxy.net/'
}

/**
 * 校验并规范化 GitHub 代理前缀（与后端 normalize_github_proxy 规则一致）：http(s) 开头、无空白，补上末尾的 /。
 * 无效返回 null。
 */
export function normalizeProxyPrefix(raw: string): string | null {
  const prefix = raw.trim()
  if (!/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(prefix)) return null
  return prefix.endsWith('/') ? prefix : `${prefix}/`
}

export interface ResolvedSources {
  model: ModelSourceId
  pypi: string
  torch: TorchIndex
  /** GitHub 代理前缀；null 为直连（含自定义前缀无效时） */
  githubProxy: string | null
}

/** 把设置解析为具体地址 */
export function resolveSources(s: DownloadSources): ResolvedSources {
  if (s.mode === 'direct') {
    return { model: 'huggingface', pypi: PYPI_OFFICIAL, torch: TORCH_OFFICIAL, githubProxy: null }
  }
  return {
    model: s.model,
    pypi: PYPI_MIRRORS[s.pypi] ?? PYPI_MIRRORS[DEFAULT_MIRRORS.pypi],
    torch: TORCH_MIRRORS[s.torch] ?? TORCH_MIRRORS[DEFAULT_MIRRORS.torch],
    githubProxy: s.github === 'custom' ? normalizeProxyPrefix(s.githubCustom) : (GITHUB_PROXIES[s.github] ?? null)
  }
}

/** 运行环境安装所需的部分（主进程只需要 PyPI 与 PyTorch） */
export type RuntimeSources = Pick<ResolvedSources, 'pypi' | 'torch'>

// ---------------------------------------------------------------- 测速

/**
 * 测速目标（主进程执行）：
 *   file  直接下载该地址的前若干 MB
 *   pypi  先取 numpy 的索引页（测连通），再下载页面中的一个 Windows 安装包
 *   torch 下载依赖清单锁定的 torch 安装包（同时验证镜像中有这个版本）
 */
export type ProbeTarget =
  | { kind: 'file'; url: string }
  | { kind: 'pypi'; index: string }
  | { kind: 'torch'; index: TorchIndex }

/** 测速结果 */
export interface SourceSpeed {
  ok: boolean
  /** 单连接下载速度（MB/s） */
  mbps?: number
  /** 首字节延迟（ms） */
  latencyMs?: number
  error?: string
}

/** 模型测速用的大文件（Index-Translate 2B，三个源上都有） */
const MODEL_PROBE: Record<ModelSourceId, string> = {
  huggingface: 'https://huggingface.co/IndexTeam/Index-Translate-2B-GGUF/resolve/main/Index-Translate-2B.Q4_K_M.gguf',
  'hf-mirror': 'https://hf-mirror.com/IndexTeam/Index-Translate-2B-GGUF/resolve/main/Index-Translate-2B.Q4_K_M.gguf',
  modelscope:
    'https://www.modelscope.cn/models/IndexTeam/Index-Translate-2B-GGUF/resolve/master/Index-Translate-2B.Q4_K_M.gguf'
}

/** GitHub 测速用的发行版文件（任意大文件即可，不必与后端当前的 llama.cpp 版本一致） */
export const GITHUB_PROBE_URL =
  'https://github.com/ggml-org/llama.cpp/releases/download/b13098/llama-b13098-bin-win-cuda-12.4-x64.zip'

/** 某类资源的一个候选（'direct' 为官方源）对应的测速目标；自定义 GitHub 代理无效时返回 null */
export function probeTarget(category: SourceCategory, id: string, githubCustom = ''): ProbeTarget | null {
  switch (category) {
    case 'model':
      return { kind: 'file', url: MODEL_PROBE[id === 'direct' ? 'huggingface' : (id as ModelMirror)] }
    case 'pypi':
      return { kind: 'pypi', index: id === 'direct' ? PYPI_OFFICIAL : PYPI_MIRRORS[id as PypiMirror] }
    case 'torch':
      return { kind: 'torch', index: id === 'direct' ? TORCH_OFFICIAL : TORCH_MIRRORS[id as TorchMirror] }
    case 'github': {
      if (id === 'direct') return { kind: 'file', url: GITHUB_PROBE_URL }
      const prefix = id === 'custom' ? normalizeProxyPrefix(githubCustom) : GITHUB_PROXIES[id as Exclude<GithubMirror, 'custom'>]
      return prefix ? { kind: 'file', url: prefix + GITHUB_PROBE_URL } : null
    }
  }
}

/** 各类资源的镜像候选（界面列表与测速顺序） */
export const MIRROR_CHOICES: { [K in SourceCategory]: string[] } = {
  model: ['modelscope', 'hf-mirror'],
  pypi: ['tuna', 'aliyun', 'tencent', 'huawei', 'ustc', 'bfsu', 'nju', 'sjtu'],
  torch: ['aliyun', 'nju', 'sjtu'],
  github: ['gh-proxy', 'ghfast', 'ghproxy-net', 'custom']
}
