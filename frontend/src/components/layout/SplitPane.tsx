import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { isDialogOpen, useRegisterShortcuts } from '../../utils/keyboard'

interface SplitPaneProps {
  left: ReactNode
  right: ReactNode
  defaultRatio?: number
  minRatio?: number
  maxRatio?: number
  minLeftPx?: number
  minRightPx?: number
  storageKey?: string
  className?: string
}

const shortcuts = [
  { id: 'split-left', keys: 'Alt + [', code: 'BracketLeft', label: '聚焦原图', group: 'split' },
  { id: 'split-right', keys: 'Alt + ]', code: 'BracketRight', label: '聚焦明细', group: 'split' },
  { id: 'split-reset', keys: 'Alt + \\', code: 'Backslash', label: '复位分栏', group: 'split' },
]

function readRatio(key: string, fallback: number) {
  try {
    const value = Number(localStorage.getItem(key))
    return value > 0 && value < 100 ? value : fallback
  } catch {
    return fallback // Storage may be blocked by browser policy.
  }
}

function caption(ratio: number) {
  const left = Math.round(ratio)
  return `${left}% : ${100 - left}%`
}

export function SplitPane({
  left, right, defaultRatio = 45, minRatio = 30, maxRatio = 65,
  minLeftPx = 340, minRightPx = 660,
  storageKey = `worklog:split:${typeof window === 'undefined' ? '' : window.location.pathname}`,
  className = '',
}: SplitPaneProps) {
  const container = useRef<HTMLDivElement>(null)
  const leftPane = useRef<HTMLDivElement>(null)
  const rightPane = useRef<HTMLDivElement>(null)
  const hud = useRef<HTMLSpanElement>(null)
  const cancelDrag = useRef<(() => void) | null>(null)
  const [width, setWidth] = useState(0)
  const [preferred, setPreferred] = useState(() => readRatio(storageKey, defaultRatio))
  useRegisterShortcuts(shortcuts, [])

  useLayoutEffect(() => {
    setPreferred(readRatio(storageKey, defaultRatio))
    const element = container.current!
    const measure = () => setWidth(Math.max(0, element.clientWidth - 1))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [storageKey, defaultRatio])

  // Pixel floors win when percentage limits conflict. Below both floors, shrink proportionally.
  const basis = Math.max(width, minLeftPx + minRightPx, 1)
  const low = 100 * minLeftPx / basis
  const high = Math.max(low, 100 - 100 * minRightPx / basis)
  const min = Math.min(high, Math.max(low, minRatio))
  const max = Math.max(min, Math.min(high, maxRatio))
  const clamp = (value: number) => Math.max(min, Math.min(max, value))
  const ratio = clamp(preferred)
  const size = (value: number) => width ? `${width * value / 100}px` : `${value}%`

  const splitWidth = size(ratio)
  useLayoutEffect(() => {
    container.current!.style.setProperty('--split-left', splitWidth)
    return () => cancelDrag.current?.()
  }, [splitWidth, storageKey, min, max, defaultRatio])

  const commit = useCallback((value: number) => {
    setPreferred(value)
    try {
      localStorage.setItem(storageKey, String(value))
    } catch {
      // Keep the in-memory preference when storage is unavailable or full.
    }
  }, [storageKey])

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented || event.isComposing) return
      const shortcut = shortcuts.find(({ code, keys }) => event.code === code || event.key === keys.slice(-1))
      if (!shortcut || isDialogOpen() || cancelDrag.current) return
      event.preventDefault()
      if (shortcut.id === 'split-reset') commit(defaultRatio)
      else (shortcut.id === 'split-left' ? leftPane : rightPane).current?.focus({ preventScroll: true })
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [commit, defaultRatio])

  function startDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (!width || event.button !== 0 || cancelDrag.current) return
    event.preventDefault()
    const handle = event.currentTarget
    const root = container.current!
    const label = hud.current!
    const { pointerId, clientX } = event
    handle.setPointerCapture(pointerId)
    root.dataset.dragging = 'true'
    let pending = ratio
    let frame = 0
    function paint(value: number) {
      root.style.setProperty('--split-left', size(value))
      label.textContent = caption(value)
      handle.setAttribute('aria-valuenow', String(Math.round(value)))
    }
    function move(e: PointerEvent) {
      if (e.pointerId !== pointerId) return
      const next = ratio + (e.clientX - clientX) * 100 / width
      pending = clamp(Math.abs(next - defaultRatio) <= 1.5 ? defaultRatio : next)
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; paint(pending) })
    }
    function finish(e?: PointerEvent) {
      if (e && e.pointerId !== pointerId) return
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', finish)
      handle.removeEventListener('pointercancel', finish)
      handle.removeEventListener('lostpointercapture', finish)
      window.removeEventListener('blur', cancel)
      cancelDrag.current = null
      cancelAnimationFrame(frame)
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
      delete root.dataset.dragging
      if (e?.type === 'pointerup' && pending !== ratio) {
        paint(pending)
        commit(pending)
      } else paint(ratio)
    }
    const cancel = () => finish()
    cancelDrag.current = cancel
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', finish)
    handle.addEventListener('pointercancel', finish)
    handle.addEventListener('lostpointercapture', finish)
    window.addEventListener('blur', cancel)
  }

  return (
    <div ref={container}
      className={`group/split flex min-h-0 min-w-0 w-full flex-1 overflow-hidden data-[dragging]:select-none ${className}`}>
      <div ref={leftPane} tabIndex={-1} role="region" aria-label="原图"
        className="flex w-[var(--split-left)] min-w-0 shrink-0 flex-col overflow-hidden focus-visible:-outline-offset-2">
        {left}
      </div>
      <div
        role="separator" aria-orientation="vertical" aria-label="调整原图宽度"
        aria-valuemin={Math.round(min)} aria-valuemax={Math.round(max)} aria-valuenow={Math.round(ratio)}
        tabIndex={0}
        onKeyDown={(event) => {
          if (cancelDrag.current || !['ArrowLeft', 'ArrowRight', 'Enter'].includes(event.key)) return
          event.preventDefault()
          event.stopPropagation()
          commit(event.key === 'Enter' ? defaultRatio : clamp(ratio + (event.key === 'ArrowLeft' ? -5 : 5)))
        }}
        onPointerDown={startDrag}
        onDoubleClick={() => commit(defaultRatio)}
        className="group relative z-10 flex w-px shrink-0 touch-none cursor-col-resize items-center justify-center bg-slate-200 hover:bg-blue-400 group-data-[dragging]/split:bg-blue-500"
      >
        <span className="absolute inset-y-0 w-3 touch-none" />
        <span className="pointer-events-none h-7 w-[3px] shrink-0 rounded-full bg-slate-400 group-hover:bg-blue-600" />
        <span ref={hud} aria-hidden="true" className="pointer-events-none absolute left-3 whitespace-nowrap rounded bg-slate-900 px-2 py-1 text-xs tabular-nums text-white opacity-0 transition-opacity duration-[250ms] group-data-[dragging]/split:opacity-100 group-data-[dragging]/split:duration-0 motion-reduce:transition-none">
          {caption(ratio)}
        </span>
      </div>
      <div ref={rightPane} tabIndex={-1} role="region" aria-label="核对明细"
        className="flex min-w-0 flex-1 flex-col overflow-hidden bg-white focus-visible:-outline-offset-2">
        {right}
      </div>
    </div>
  )
}
