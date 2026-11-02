/** 托管后端的状态（主进程 -> 渲染进程）。 */
export type BackendStatus = 'starting' | 'running' | 'external' | 'stopped' | 'error'

export interface BackendState {
  status: BackendStatus
  url: string
  /** 后端由本应用启动（可重启、可更改数据目录） */
  managed: boolean
  /** 后端实际使用的数据目录（外部后端以其 health 回报为准） */
  dataDir: string
  /** 出错原因（中文，可直接展示） */
  error?: string
}
