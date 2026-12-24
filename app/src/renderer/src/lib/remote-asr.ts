/** 外部语音识别服务的 API Key 在加密存储中的名称，与后端 models/remote.py 的 secret_name 一致 */
export const remoteSecretKey = (modelId: string): string => `asr.${modelId}.apiKey`

/** 解析接口地址；还没有填完整时为 null */
function parse(baseUrl: string): URL | null {
  try {
    const url = new URL(baseUrl.trim())
    return /^https?:$/.test(url.protocol) && url.hostname ? url : null
  } catch {
    return null
  }
}

/** 服务是否在本机或内网（判断规则与后端 is_local_network 一致） */
export function isLocalService(baseUrl: string): boolean {
  const host = parse(baseUrl)?.hostname
  if (!host) return false
  // 只看完整的 IPv4 地址：10.example.com 这样的域名不是内网
  if (/^[\d.]+$/.test(host)) return /^(127|10)\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\./.test(host)
  if (host.startsWith('[')) return host === '[::1]' || /^\[f[cde]/.test(host) // 本机、fc00::/7 与 fe80::/10
  return !host.includes('.') || /\.(local|lan)$/.test(host)
}

/** 添加前需要让用户知道的去向：录音会离开这台电脑，以及是否未加密。地址未填完或在本机时为 null */
export function serviceDestination(baseUrl: string): { host: string; insecure: boolean } | null {
  const url = parse(baseUrl)
  if (!url || /^(localhost|127\.[\d.]+|\[::1\])$/.test(url.hostname)) return null
  return { host: url.host, insecure: url.protocol === 'http:' }
}
