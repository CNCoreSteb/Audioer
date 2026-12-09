import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import WaveSurfer from 'wavesurfer.js'
import RegionsPlugin, { type Region } from 'wavesurfer.js/plugins/regions'

type Regions = ReturnType<typeof RegionsPlugin.create>
import { canPlayInApp, extensionOf } from '@shared/media'
import type { Segment, Task } from '@shared/types'
import { computePeaks, flatPeaks, MAX_DECODE_SECONDS } from '@/lib/peaks'
import { findActiveIndex, retime } from '@/lib/segments'
import { usePlayer } from '@/store/player'
import { useTasks } from '@/store/tasks'
import { useResolvedTheme } from '@/hooks/use-theme'

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

type LoadState = 'loading' | 'ready' | 'placeholder'

interface Props {
  task: Task
  url: string | null
  /** Pixels per second; 0 = fit to width */
  zoom: number
  editable: boolean
}

/**
 * Waveform + one region per segment. Regions can be dragged/resized to retime segments when the task is done.
 * Bound to the shared media element so it always mirrors the player.
 */
export function Waveform({ task, url, zoom, editable }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement>(null)
  const wsRef = useRef<WaveSurfer | null>(null)
  const regionsRef = useRef<Regions | null>(null)
  const regionMap = useRef(new Map<string, Region>())
  const activeRegionId = useRef<string | null>(null)
  const media = usePlayer((s) => s.media)
  const theme = useResolvedTheme()
  const [state, setState] = useState<LoadState>('loading')
  const [ready, setReady] = useState(false)
  const segments = task.segments
  const segmentsRef = useRef(segments)
  segmentsRef.current = segments

  // Create / destroy the wavesurfer instance per media element
  useEffect(() => {
    const container = containerRef.current
    if (!media || !container) return
    const ac = new AbortController()
    let ws: WaveSurfer | null = null
    setState('loading')
    setReady(false)

    const waitForDuration = (): Promise<number> =>
      new Promise((resolve) => {
        if (Number.isFinite(media.duration) && media.duration > 0) return resolve(media.duration)
        const on = (): void => resolve(Number.isFinite(media.duration) ? media.duration : 0)
        media.addEventListener('loadedmetadata', on, { once: true })
        media.addEventListener('error', () => resolve(task.media.duration ?? 0), { once: true })
      })

    void (async () => {
      const duration = task.media.duration ?? (await waitForDuration())
      if (ac.signal.aborted) return
      let peaks: Float32Array | null = null
      if (url && duration > 0 && duration <= MAX_DECODE_SECONDS[task.media.kind]) {
        try {
          peaks = (await computePeaks(url, ac.signal)).peaks
        } catch {
          if (ac.signal.aborted) return
        }
      }
      if (ac.signal.aborted) return

      const regions = RegionsPlugin.create()
      ws = WaveSurfer.create({
        container,
        media,
        url: url ?? undefined,
        peaks: [peaks ?? flatPeaks(Math.max(duration, 1))],
        duration: Math.max(duration, 1),
        height: 84,
        waveColor: cssVar('--wave'),
        progressColor: cssVar('--wave-progress'),
        cursorColor: cssVar('--primary'),
        cursorWidth: 2,
        barWidth: 2,
        barGap: 1,
        barRadius: 2,
        minPxPerSec: zoom,
        autoScroll: true,
        autoCenter: true,
        dragToSeek: true,
        hideScrollbar: false,
        plugins: [regions]
      })
      wsRef.current = ws
      regionsRef.current = regions
      regionMap.current.clear()
      activeRegionId.current = null

      regions.on('region-clicked', (region, e) => {
        e.stopPropagation()
        usePlayer.getState().seek(region.start)
      })
      regions.on('region-double-clicked', (region, e) => {
        e.stopPropagation()
        usePlayer.getState().playRange(region.start, region.end)
      })
      regions.on('region-updated', (region) => {
        // Commit drag/resize as one undoable edit; retime() clamps against neighbours
        useTasks.getState().editSegments(task.id, (segs) => retime(segs, region.id, region.start, region.end))
        const s = useTasks.getState().tasks[task.id]?.segments.find((x) => x.id === region.id)
        if (s && (Math.abs(s.start - region.start) > 1e-3 || Math.abs(s.end - region.end) > 1e-3)) {
          region.setOptions({ start: s.start, end: s.end })
        }
      })

      // wavesurfer 的 load 是异步的：必须等它报告加载完成后才能 zoom / 操作区段，
      // 否则 zoom() 会抛出 "No audio loaded"（之前在 effect 中抛出导致整个界面白屏）
      let done = false
      const markReady = (): void => {
        if (done || ac.signal.aborted) return
        done = true
        setState(peaks ? 'ready' : 'placeholder')
        setReady(true)
      }
      ws.once('decode', markReady)
      ws.once('ready', markReady)
      if (ws.getDecodedData()) markReady() // 已经同步加载完成的情况
    })()

    return () => {
      ac.abort()
      ws?.destroy()
      wsRef.current = null
      regionsRef.current = null
      regionMap.current.clear()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [media, url, task.id])

  // Zoom
  useEffect(() => {
    if (!ready || !wsRef.current?.getDecodedData()) return
    try {
      wsRef.current.zoom(zoom)
    } catch {
      /* 波形只是预览：缩放失败不能影响其它界面 */
    }
  }, [zoom, ready])

  // Theme colours
  useEffect(() => {
    if (!ready) return
    wsRef.current?.setOptions({
      waveColor: cssVar('--wave'),
      progressColor: cssVar('--wave-progress'),
      cursorColor: cssVar('--primary')
    })
    for (const r of regionMap.current.values()) {
      r.setOptions({ color: r.id === activeRegionId.current ? cssVar('--region-active') : cssVar('--region') })
    }
  }, [theme, ready])

  // Sync regions with segments (diffed so dragging stays smooth on long transcripts)
  useEffect(() => {
    const regions = regionsRef.current
    if (!ready || !regions) return
    syncRegions(regions, regionMap.current, segments, editable, activeRegionId.current)
  }, [segments, editable, ready])

  // Highlight the active region
  const activeId = usePlayer((s) => {
    const i = findActiveIndex(segments, s.currentTime)
    return i >= 0 ? segments[i].id : null
  })
  useEffect(() => {
    if (!ready) return
    const prev = activeRegionId.current
    if (prev === activeId) return
    if (prev) regionMap.current.get(prev)?.setOptions({ color: cssVar('--region') })
    if (activeId) regionMap.current.get(activeId)?.setOptions({ color: cssVar('--region-active') })
    activeRegionId.current = activeId
  }, [activeId, ready])

  return (
    <div className="relative">
      <div ref={containerRef} className="waveform min-h-[84px]" />
      {state === 'loading' && (
        <div className="text-muted-foreground absolute inset-0 flex items-center justify-center gap-2 text-xs">
          <Loader2 className="size-3.5 animate-spin" />
        </div>
      )}
      {state === 'placeholder' && ready && (
        <div className="text-muted-foreground bg-sidebar/90 pointer-events-none absolute right-2 bottom-5 rounded px-1.5 text-[11px]">
          {!task.filePath
            ? t('editor.noMediaFile')
            : canPlayInApp(task.filePath)
              ? t('editor.waveformUnavailable')
              : t('editor.formatNotPlayable', { ext: extensionOf(task.filePath) })}
        </div>
      )}
    </div>
  )
}

function syncRegions(
  regions: Regions,
  map: Map<string, Region>,
  segments: Segment[],
  editable: boolean,
  activeId: string | null
): void {
  const seen = new Set<string>()
  const base = cssVar('--region')
  const active = cssVar('--region-active')
  for (const s of segments) {
    seen.add(s.id)
    const existing = map.get(s.id)
    if (existing) {
      if (existing.start !== s.start || existing.end !== s.end) existing.setOptions({ start: s.start, end: s.end })
      if (existing.drag !== editable) existing.setOptions({ drag: editable, resize: editable })
      const content = existing.content?.textContent
      if (content !== s.text) existing.setOptions({ content: s.text })
    } else {
      const region = regions.addRegion({
        id: s.id,
        start: s.start,
        end: s.end,
        content: s.text,
        color: s.id === activeId ? active : base,
        drag: editable,
        resize: editable,
        minLength: 0.1
      })
      map.set(s.id, region)
    }
  }
  for (const [id, region] of map) {
    if (!seen.has(id)) {
      region.remove()
      map.delete(id)
    }
  }
}
