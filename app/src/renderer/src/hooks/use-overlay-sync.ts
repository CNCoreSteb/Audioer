import { useEffect } from 'react'
import type { OverlayState } from '@shared/realtime'
import { useLive } from '@/store/live'
import { useSettings } from '@/store/settings'

const KEEP_LINES = 6

type Bridge = NonNullable<Window['audioer']>

/**
 * 把实时会话的内容推送给悬浮字幕窗，返回停止推送的函数。
 *
 * 不能用 requestAnimationFrame 或定时器合并推送：主窗口最小化、或被其他窗口完全盖住时（看全屏视频正是
 * 悬浮字幕的用途），Chromium 会停掉隐藏页面的动画帧并限制定时器，悬浮字幕随之停住。微任务不受影响，
 * 又能把同一批状态变化合并成一次推送。也不要改用窗口的 backgroundThrottling: false：页面不再有“隐藏”状态，
 * 提示条在最小化期间照常计时消失，用户回来时就看不到了。
 */
export function startOverlaySync(bridge: Pick<Bridge, 'overlay'>): () => void {
  let queued = false
  let stopped = false
  const push = (): void => {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (stopped) return
      const live = useLive.getState()
      const { overlay, live: liveSettings } = useSettings.getState()
      const state: OverlayState = {
        running: live.status === 'running' || live.status === 'stopping',
        lines: live.segments.slice(-KEEP_LINES).map((s) => ({ id: s.id, text: s.text, translation: s.translation })),
        partial: live.partial?.text ?? '',
        showOriginal: overlay.showOriginal,
        showTranslation: liveSettings.translate
      }
      bridge.overlay.pushState(state)
    })
  }

  const unsubLive = useLive.subscribe((s, prev) => {
    if (s.segments !== prev.segments || s.partial !== prev.partial || s.status !== prev.status) push()
  })
  const unsubSettings = useSettings.subscribe((s, prev) => {
    if (s.overlay !== prev.overlay || s.live.translate !== prev.live.translate) push()
  })
  // Keep the toggle button in sync when the overlay is closed from its own ✕ button
  const unsubVisibility = bridge.overlay.onVisibility((open) => {
    useLive.setState({ overlayOpen: open })
    if (open) push()
  })
  void bridge.overlay.isOpen().then((open) => useLive.setState({ overlayOpen: open }))

  return () => {
    stopped = true
    unsubLive()
    unsubSettings()
    unsubVisibility()
  }
}

/** Main window only: mirrors the live session into the floating subtitle window. */
export function useOverlaySync(): void {
  useEffect(() => {
    const bridge = window.audioer
    return bridge ? startOverlaySync(bridge) : undefined
  }, [])
}
