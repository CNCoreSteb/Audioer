import { useEffect, useRef, useState } from 'react'
import { FileAudio } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useAddFiles } from '@/hooks/use-add-files'

/** Window-wide drag & drop target. Shows an overlay while files are dragged over the app. */
export function DropOverlay(): React.JSX.Element | null {
  const { t } = useTranslation()
  const { addDropped } = useAddFiles()
  const [active, setActive] = useState(false)
  const depth = useRef(0)

  useEffect(() => {
    const hasFiles = (e: DragEvent): boolean => !!e.dataTransfer?.types.includes('Files')
    const onEnter = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth.current++
      setActive(true)
    }
    const onOver = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
      e.dataTransfer!.dropEffect = 'copy'
    }
    const onLeave = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      depth.current = Math.max(0, depth.current - 1)
      if (depth.current === 0) setActive(false)
    }
    const onDrop = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth.current = 0
      setActive(false)
      void addDropped([...(e.dataTransfer?.files ?? [])])
    }
    window.addEventListener('dragenter', onEnter)
    window.addEventListener('dragover', onOver)
    window.addEventListener('dragleave', onLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onEnter)
      window.removeEventListener('dragover', onOver)
      window.removeEventListener('dragleave', onLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [addDropped])

  if (!active) return null
  return (
    <div className="bg-background/80 animate-in fade-in pointer-events-none fixed inset-0 z-50 grid place-items-center p-6 backdrop-blur-sm duration-150">
      <div className="border-primary/60 bg-primary/5 flex size-full flex-col items-center justify-center gap-4 rounded-2xl border-2 border-dashed">
        <div className="bg-primary/10 text-primary grid size-16 place-items-center rounded-2xl">
          <FileAudio className="size-8" />
        </div>
        <p className="text-lg font-medium">{t('drop.release')}</p>
      </div>
    </div>
  )
}
