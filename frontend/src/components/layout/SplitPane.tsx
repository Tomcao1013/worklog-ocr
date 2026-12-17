import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

interface SplitPaneProps {
  left: ReactNode
  right: ReactNode
  defaultRatio?: number
  minRatio?: number
  maxRatio?: number
  className?: string
}

export function SplitPane({
  left,
  right,
  defaultRatio = 45,
  minRatio = 30,
  maxRatio = 65,
  className = '',
}: SplitPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [ratio, setRatio] = useState(defaultRatio)
  const [dragging, setDragging] = useState(false)

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    setDragging(true)
  }, [])

  useEffect(() => {
    if (!dragging) return

    const handleMove = (e: PointerEvent) => {
      const el = containerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0) return
      const pct = ((e.clientX - rect.left) / rect.width) * 100
      const clamped = Math.min(maxRatio, Math.max(minRatio, pct))
      setRatio(clamped)
    }

    const handleUp = () => setDragging(false)

    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    return () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [dragging, minRatio, maxRatio])

  return (
    <div ref={containerRef} className={`flex flex-1 min-h-0 w-full overflow-hidden ${className}`}>
      <div style={{ width: `${ratio}%` }} className="flex min-w-0 flex-col overflow-hidden">
        {left}
      </div>

      <div
        role="separator"
        aria-orientation="vertical"
        title="拖拽调整分屏比例，双击复位"
        onPointerDown={handlePointerDown}
        onDoubleClick={() => setRatio(defaultRatio)}
        className="group relative z-10 flex w-1 shrink-0 cursor-col-resize items-center justify-center bg-slate-200 transition-colors hover:bg-blue-400"
      >
        {/* Wider 8px invisible hit target */}
        <div className="absolute inset-y-0 -left-1 -right-1" />
        {dragging && <div className="absolute inset-0 bg-blue-500" />}
      </div>

      <div style={{ width: `${100 - ratio}%` }} className="flex min-w-0 flex-1 flex-col overflow-hidden bg-white">
        {right}
      </div>
    </div>
  )
}
