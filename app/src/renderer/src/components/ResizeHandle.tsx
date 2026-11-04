import { useRef, useState } from 'react'
import { cn } from '@/lib/utils'

interface Props {
  /** 当前宽度（px） */
  width: number
  min: number
  max: number
  defaultWidth: number
  /** 拖动过程中的实时宽度（只用于显示，不必保存） */
  onPreview: (width: number) => void
  /** 拖动结束、双击复位或键盘调整后的最终宽度 */
  onCommit: (width: number) => void
  label: string
  className?: string
}

/**
 * 竖直分隔条：放在面板右边缘（父元素需 relative），拖动调整面板宽度，双击恢复默认，
 * 获得焦点后可用 ← / → 调整。拖动时捕获指针，鼠标移出窗口或经过其它元素也不会中断。
 */
export function ResizeHandle(props: Props): React.JSX.Element {
  const { width, min, max, defaultWidth, onPreview, onCommit, label, className } = props
  const [dragging, setDragging] = useState(false)
  const origin = useRef({ x: 0, width: 0 })
  const clamp = (w: number): number => Math.round(Math.min(max, Math.max(min, w)))

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={label}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault() // 不选中文字
        e.currentTarget.setPointerCapture(e.pointerId)
        origin.current = { x: e.clientX, width }
        setDragging(true)
      }}
      onPointerMove={(e) => {
        if (dragging) onPreview(clamp(origin.current.width + e.clientX - origin.current.x))
      }}
      onPointerUp={(e) => {
        if (!dragging) return
        setDragging(false)
        onCommit(clamp(origin.current.width + e.clientX - origin.current.x))
      }}
      onPointerCancel={() => {
        if (!dragging) return
        setDragging(false)
        onCommit(origin.current.width)
      }}
      onDoubleClick={() => onCommit(defaultWidth)}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        onCommit(clamp(width + (e.key === 'ArrowLeft' ? -16 : 16)))
      }}
      className={cn(
        'group absolute inset-y-0 -right-1 z-10 flex w-2 cursor-col-resize touch-none justify-center outline-none',
        className
      )}
    >
      <div
        className={cn(
          'h-full w-px transition-colors',
          dragging ? 'bg-primary' : 'group-hover:bg-primary/50 group-focus-visible:bg-primary'
        )}
      />
    </div>
  )
}
