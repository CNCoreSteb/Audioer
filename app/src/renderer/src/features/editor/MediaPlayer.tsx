import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import { canPlayInApp, extensionOf } from '@shared/media'
import type { Task } from '@shared/types'
import { findActiveIndex } from '@/lib/segments'
import { usePlayer } from '@/store/player'

/**
 * Owns the single <video>/<audio> element for the selected task and registers it with the player store.
 * Video files render a preview with the active subtitle overlaid; audio files render a hidden element.
 */
export function MediaPlayer({ task, url }: { task: Task; url: string | null }): React.JSX.Element | null {
  const { t } = useTranslation()
  const attach = usePlayer((s) => s.attach)
  const toggle = usePlayer((s) => s.toggle)
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const [error, setError] = useState(false)
  const isVideo = task.media.kind === 'video'

  useEffect(() => {
    const el = isVideo ? videoRef.current : audioRef.current
    attach(el, task.media.duration)
    return () => {
      el?.pause()
      attach(null)
    }
  }, [attach, isVideo, url, task.media.duration])

  if (!isVideo) {
    return <audio ref={audioRef} src={url ?? undefined} preload="auto" onError={() => setError(true)} hidden />
  }

  return (
    <div className="relative overflow-hidden rounded-lg bg-black">
      <video
        ref={videoRef}
        src={url ?? undefined}
        preload="auto"
        className="aspect-video w-full cursor-pointer object-contain"
        onClick={toggle}
        onError={() => setError(true)}
      />
      {!error && <SubtitleOverlay task={task} />}
      {(error || !url) && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-sm text-white/80">
          <AlertTriangle className="size-6 text-amber-400" />
          {/* 没有媒体文件（实时会话未录音）时不是“格式不支持”，单独说明 */}
          {!task.filePath
            ? t('editor.noMediaFile')
            : canPlayInApp(task.filePath)
              ? t('editor.noMedia')
              : t('editor.formatNotPlayable', { ext: extensionOf(task.filePath) })}
        </div>
      )}
    </div>
  )
}

function SubtitleOverlay({ task }: { task: Task }): React.JSX.Element | null {
  const segments = task.segments
  const text = usePlayer((s) => {
    const i = findActiveIndex(segments, s.currentTime)
    return i >= 0 ? segments[i].text : null
  })
  if (!text) return null
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-6">
      <span
        lang={task.detectedLanguage}
        className="rounded bg-black/70 px-2 py-0.5 text-center text-[15px] leading-snug text-white [text-wrap:balance]"
      >
        {text}
      </span>
    </div>
  )
}
