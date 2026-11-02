import { useEffect } from 'react'
import type { OverlayState } from '@shared/realtime'
import { useLive } from '@/store/live'
import { useSettings } from '@/store/settings'

const KEEP_LINES = 6

/** Main window only: mirrors the live session into the floating subtitle window (at most once per frame). */
export function useOverlaySync(): void {
  useEffect(() => {
    const bridge = window.audioer
    if (!bridge) return

    let frame = 0
    const push = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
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
      cancelAnimationFrame(frame)
      unsubLive()
      unsubSettings()
      unsubVisibility()
    }
  }, [])
}
