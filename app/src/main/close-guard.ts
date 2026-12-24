/**
 * 关闭窗口前先让界面收尾：保存还没写入后端的字幕修改，有未保存的实时转写记录时询问用户。
 *
 * 流程：窗口 close 事件 → 通知界面 → 界面立即应答（ack）→ 处理完后回报结果（result）→ 真正关闭窗口。
 * 界面没有响应（卡死、已崩溃、尚未加载）时不能让用户关不掉窗口：超过 ACK_TIMEOUT 没有应答就直接关闭。
 * 应答之后不再计时，因为可能在等用户选择；用户再次点击关闭时会重新要求应答。
 */
export const ACK_TIMEOUT = 3000

export class CloseGuard {
  private approved = false
  private timer: NodeJS.Timeout | null = null

  /** ask：通知界面，界面不可用时返回 false；close：关闭窗口（会再次触发 close 事件） */
  constructor(private readonly opts: { ask: () => boolean; close: () => void }) {}

  /** 处理窗口的 close 事件；返回 false 时调用方须阻止这次关闭 */
  onClose(): boolean {
    if (this.approved || !this.opts.ask()) return true
    this.clearTimer()
    this.timer = setTimeout(() => this.approve(), ACK_TIMEOUT)
    return false
  }

  /** 界面已收到通知 */
  ack(): void {
    this.clearTimer()
  }

  /** 界面处理完毕；ok 为 false 表示用户取消了关闭 */
  result(ok: boolean): void {
    this.clearTimer()
    if (ok) this.approve()
  }

  /** 之后的关闭不再询问（安装更新前界面已收尾过） */
  allow(): void {
    this.approved = true
  }

  private approve(): void {
    this.approved = true
    this.opts.close()
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}
