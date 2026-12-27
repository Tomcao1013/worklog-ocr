import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MessageSquare } from 'lucide-react'
import { Button } from '../ui/Button'

interface NotePopoverProps {
  value: string | null
  editable: boolean
  disabled?: boolean
  readOnly?: boolean
  onSave?: (next: string | null) => void
}

export function NotePopover({ value, editable, disabled, readOnly, onSave }: NotePopoverProps) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(value ?? '')
  useLayoutEffect(() => setDraft(value ?? ''), [value])
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const hasNote = Boolean(value?.trim())
  const canEdit = editable && !readOnly && !disabled

  const close = useCallback(() => {
    if (canEdit && draft !== (value ?? '')) onSave?.(draft || null)
    setOpen(false)
  }, [canEdit, draft, onSave, value])

  useLayoutEffect(() => {
    if (!open) return
    const anchor = trigger.current!
    const box = panel.current!
    const position = () => {
      const rect = anchor.getBoundingClientRect()
      const { offsetWidth: width, offsetHeight: height } = box
      const top = rect.bottom + 6 + height <= window.innerHeight - 8
        ? rect.bottom + 6 : rect.top - height - 6
      box.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`
      box.style.left = `${Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))}px`
    }
    position()
    const focusTarget = input.current ?? box
    focusTarget.focus({ preventScroll: true })
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      const target = event.target as Node
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) close()
    }
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('blur', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('blur', close)
    }
  }, [open, close])

  return (
    <div className="relative inline-flex">
      <button
        ref={trigger}
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          if (open) close()
          else setOpen(true)
        }}
        onBlur={(event) => {
          if (open && !panel.current?.contains(event.relatedTarget)) close()
        }}
        aria-expanded={open}
        title={hasNote ? (canEdit ? '编辑备注' : '查看备注') : canEdit ? '添加备注' : '无备注'}
        className={`relative rounded-md p-1 transition-colors cursor-pointer ${
          hasNote ? 'text-blue-600 hover:bg-blue-50' : canEdit
            ? 'text-slate-400 hover:bg-slate-100 hover:text-slate-600' : 'text-slate-200 cursor-default'
        }`}
        disabled={disabled || (!canEdit && !hasNote)}
      >
        <MessageSquare className="h-3.5 w-3.5" />
        {hasNote && <span className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-blue-600 ring-1 ring-white" />}
      </button>

      {open && createPortal(
        <div
          ref={panel}
          role="dialog"
          aria-label="单行备注"
          tabIndex={-1}
          onClick={(event) => event.stopPropagation()}
          onBlur={(event) => {
            if (event.relatedTarget !== trigger.current && !event.currentTarget.contains(event.relatedTarget)) close()
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
            event.stopPropagation()
            close()
            trigger.current?.focus({ preventScroll: true })
          }}
          className="fixed z-50 max-h-[calc(100dvh-16px)] w-64 max-w-[calc(100vw-16px)] overflow-auto rounded-lg border border-slate-200 bg-white p-3 text-left shadow-lg"
        >
          <p className="mb-1.5 text-xs font-medium text-slate-700">单行备注</p>
          {canEdit ? (
            <>
              <textarea
                ref={input}
                rows={3}
                value={draft}
                onChange={(event) => {
                  const next = event.currentTarget.value
                  setDraft(next)
                  onSave?.(next || null)
                }}
                aria-label="备注"
                placeholder="输入备注"
                className="w-full resize-none rounded-md border border-slate-200 px-2.5 py-1.5 text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
              <div className="mt-2 flex justify-end">
                <Button size="xs" variant="primary" onClick={close}>保存</Button>
              </div>
            </>
          ) : (
            <p className="wrap-anywhere whitespace-pre-wrap text-xs leading-relaxed text-slate-600">{value}</p>
          )}
        </div>,
        document.body,
      )}
    </div>
  )
}
