/** 托管后端的状态（主进程 -> 渲染进程）。 */
export type BackendStatus =
  | 'setup' // 打包版首次运行：尚未安装 Python 运行环境，等待用户选择下载源
  | 'installing' // 正在安装运行环境
  | 'starting'
  | 'running'
  | 'external'
  | 'stopped'
  | 'error'

export interface BackendState {
  status: BackendStatus
  url: string
  /** 后端由本应用启动（可重启、可更改数据目录） */
  managed: boolean
  /** 后端实际使用的数据目录（外部后端以其 health 回报为准） */
  dataDir: string
  /** 出错原因（中文，可直接展示） */
  error?: string
  /** 运行环境安装进度（setup / installing 时有效） */
  install?: {
    /** 1 = PyTorch，2 = 其余依赖，3 = 收尾 */
    stage: 1 | 2 | 3
    downloadedMB: number
    startedAt: number
    /** 上次安装失败的原因 */
    error?: string
    /** 安装位置 */
    target: string
  }
}
