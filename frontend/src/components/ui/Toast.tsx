import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react'

export type ToastType = 'success' | 'error' | 'warning' | 'info'

export interface ToastOptions {
  duration?: number
  action?: { label: string; onClick: () => void }
}

interface ToastItem extends ToastOptions {
  id: number
  created: number
  type: ToastType
  message: string
}

interface ToastContextValue {
  showToast: ShowToast
  toast: ShowToast
}

interface ShowToast {
  (message: string, type?: ToastType, durationMs?: number | ToastOptions): void
  (type: ToastType, message: string, options?: ToastOptions): void
}

const ToastContext = createContext<ToastContextValue | null>(null)

let nextToastId = 1

const STYLE_MAP: Record<ToastType, string> = {
  success: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  error: 'border-rose-200 bg-rose-50 text-rose-900',
  warning: 'border-amber-200 bg-amber-50 text-amber-900',
  info: 'border-blue-200 bg-blue-50 text-blue-900',
}

const ICON_MAP: Record<ToastType, ReactNode> = {
  success: <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />,
  error: <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />,
  warning: <AlertCircle className="h-4 w-4 shrink-0 text-amber-600" />,
  info: <Info className="h-4 w-4 shrink-0 text-blue-600" />,
}

function ToastRow({ item, dismiss }: { item: ToastItem; dismiss: (id: number) => void }) {
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const remaining = useRef(item.duration ?? 3500)
  const paused = hover || focused
  useEffect(() => {
    if (paused || remaining.current <= 0) return
    const start = performance.now()
    const timer = window.setTimeout(() => dismiss(item.id), remaining.current)
    return () => {
      window.clearTimeout(timer)
      remaining.current = Math.max(1, remaining.current - (performance.now() - start))
    }
  }, [paused, dismiss, item.id])

  return (
    <div
      role={item.type === 'error' ? 'alert' : 'status'}
      aria-live={item.type === 'error' ? 'assertive' : 'polite'}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false) }}
      className={`pointer-events-auto flex items-start gap-2.5 rounded-[10px] border px-3.5 py-2.5 text-sm shadow-sm transition-opacity duration-150 starting:opacity-0 ${STYLE_MAP[item.type]}`}
    >
      <div className="mt-0.5">{ICON_MAP[item.type]}</div>
      <p className="min-w-0 flex-1 break-words leading-snug">{item.message}</p>
      {item.action && (
        <button type="button" className="cursor-pointer font-medium underline" onClick={() => {
          dismiss(item.id)
          item.action?.onClick()
        }}>{item.action.label}</button>
      )}
      <button type="button" onClick={() => dismiss(item.id)} aria-label="关闭提示"
        className="cursor-pointer rounded-md p-0.5 opacity-60 hover:opacity-100">
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const showToast = useCallback<ShowToast>((first: string, second?: string, options?: number | ToastOptions) => {
    // Preserve message-first calls when both strings happen to be type names.
    const types = Object.keys(STYLE_MAP)
    const typeFirst = second !== undefined && types.includes(first) && !types.includes(second)
    const type = (typeFirst ? first : second ?? 'info') as ToastType
    const message = typeFirst ? second : first
    const item = { id: nextToastId++, created: Date.now(), type, message,
      ...(typeof options === 'number' ? { duration: options } : options) }
    setToasts((prev) => {
      const duplicate = prev.find((t) => t.type === type && t.message === message &&
        (t.duration === 0 || item.created - t.created < 1500))
      if (duplicate && (duplicate.duration === 0 || item.duration !== 0)) {
        if (!item.action) return prev
        return prev.map((t) => t === duplicate ? { ...t, action: item.action } : t)
      }
      const rest = prev.filter((t) => t !== duplicate)
      const oldest = rest.filter((t) => t.duration !== 0)
      if (item.duration !== 0 && oldest.length >= 4) rest.splice(rest.indexOf(oldest[0]), 1)
      return [...rest, item]
    })
  }, [])

  return (
    <ToastContext.Provider value={{ showToast, toast: showToast }}>
      {children}
      <div className="fixed bottom-4 right-4 z-[60] flex max-h-[calc(100vh-2rem)] w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-y-auto empty:hidden">
        {toasts.map((item) => <ToastRow key={item.id} item={item} dismiss={dismiss} />)}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used within ToastProvider')
  return ctx
}
