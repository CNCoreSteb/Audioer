/** 托管后端的状态（主进程 -> 渲染进程）。 */
export type BackendStatus =
  | 'setup' // 打包版首次运行：尚未安装 Python 运行环境，等待用户选择下载源；或运行环境需要更新（install.update）
  | 'installing' // 正在安装 / 更新运行环境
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
  /** 访问后端的令牌：界面的每个请求都要携带（见后端 net.LocalOnlyMiddleware）；取不到时为空，后端会拒绝访问 */
  token?: string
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
    /**
     * 增量更新已有的运行环境（应用升级改了依赖）：界面按当前下载源自动开始，只下载有变化的包；
     * 此时 stage 1 = 更新 PyTorch（有变化时），2 = 更新其余依赖与运行组件
     */
    update?: boolean
  }
}
