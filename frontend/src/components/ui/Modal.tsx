import { useEffectEvent, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'

interface ModalProps {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
  footer?: ReactNode
  maxWidthClass?: string
  intent?: 'default' | 'danger'
  dismissible?: boolean
}

const openTriggers: RefObject<HTMLElement | null>[] = []
let savedOverflow = ''
let inertRoot: HTMLElement | null = null

function tabStops(dialog: HTMLElement) {
  const elements = dialog.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')
  return Array.from(elements).filter((el) =>
    el.tabIndex >= 0 &&
    !el.matches(':disabled, [aria-disabled="true"], input[type="hidden"]') &&
    !el.closest('[hidden], [inert]') &&
    el.checkVisibility?.({ checkVisibilityCSS: true }) !== false,
  )
}

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  maxWidthClass = 'max-w-md',
  intent = 'default',
  dismissible = true,
}: ModalProps) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLElement | null>(null)
  const backdropPointer = useRef<number | null>(null)
  const closeFromKeyboard = useEffectEvent(() => { if (dismissible) onClose() })

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!open || !dialog) return

    triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (openTriggers.length === 0) {
      savedOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
      inertRoot = document.querySelector<HTMLElement>('#root:not([inert])')
      if (inertRoot) inertRoot.inert = true
    }
    openTriggers.push(triggerRef)

    const stops = tabStops(dialog)
    const initial = intent === 'danger'
      ? stops.find((el) => el.matches('button') && (el.hasAttribute('data-cancel') ||
          (el.getAttribute('aria-label') ?? el.textContent)?.trim() === '取消'))
      : stops.find((el) => el.hasAttribute('data-autofocus'))
      ?? stops.find((el) => el.matches('input, textarea, select'))
      ?? stops.filter((el) => el.matches('button') && footerRef.current?.contains(el)).pop()
      ?? stops[0]
    ;(initial ?? dialog).focus()

    const handleKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || openTriggers[openTriggers.length - 1] !== triggerRef) return
      if (e.key === 'Escape') {
        e.preventDefault()
        closeFromKeyboard()
      }
      if (e.key !== 'Tab') return
      const current = tabStops(dialog)
      const first = current[0]
      const last = current[current.length - 1]
      const active = document.activeElement
      if (!first || !dialog.contains(active) || active === dialog || active === (e.shiftKey ? first : last)) {
        e.preventDefault()
        ;(e.shiftKey ? last : first)?.focus()
      }
    }
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('keydown', handleKey)
      const index = openTriggers.indexOf(triggerRef)
      openTriggers.splice(index, 1)
      backdropPointer.current = null
      if (openTriggers.length === 0) {
        document.body.style.overflow = savedOverflow
        if (inertRoot) inertRoot.inert = false
        inertRoot = null
      }
      const child = openTriggers[index]
      if (child) {
        // If a parent closes first, its child still needs a live return target.
        child.current = triggerRef.current
      } else if (triggerRef.current?.isConnected) {
        triggerRef.current.focus({ preventScroll: true })
      }
      triggerRef.current = null
    }
  }, [open, intent])

  if (!open) return null

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 transition-opacity duration-150 starting:opacity-0"
      onPointerDown={(e) => {
        backdropPointer.current = dismissible && e.button === 0 && e.target === e.currentTarget ? e.pointerId : null
        if (backdropPointer.current !== null) e.preventDefault()
      }}
      onPointerCancel={() => { backdropPointer.current = null }}
      onPointerUp={(e) => {
        const startedOutside = backdropPointer.current === e.pointerId
        backdropPointer.current = null
        if (!dismissible || !startedOutside || e.target !== e.currentTarget) return
        // Touch implicit capture can retarget pointerup to the backdrop.
        if (e.currentTarget.hasPointerCapture?.(e.pointerId) && document.elementFromPoint(e.clientX, e.clientY) !== e.currentTarget) return
        onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-busy={!dismissible || undefined}
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`flex max-h-full w-full flex-col ${maxWidthClass} overflow-hidden rounded-[10px] border border-wl-border bg-white shadow-md`}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <h3 id={titleId} className="text-base font-semibold text-slate-900">{title}</h3>
          {!dismissible && <span role="status" className="text-xs text-slate-600">处理中，暂时无法关闭</span>}
          {dismissible && <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>}
        </div>
        <div className="min-h-0 overflow-y-auto px-5 py-4 text-sm text-slate-700">{children}</div>
        {footer && (
          <div ref={footerRef} className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-100 bg-slate-50/70 px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
