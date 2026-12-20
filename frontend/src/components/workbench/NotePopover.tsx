import { useEffect, useRef, useState } from 'react'
import { MessageSquare } from 'lucide-react'
import { EMPTY } from '../../utils/format'
import { Button } from '../ui/Button'

interface NotePopoverProps {
  value: string | null
  editable: boolean
  onChange?: (next: string | null) => void
}

export function NotePopover({ value, editable, onChange }: NotePopoverProps) {
  const [open, setOpen] = useState(false)
  const [openBelow, setOpenBelow] = useState(false)
  const [draft, setDraft] = useState(value || '')
  const wrapperRef = useRef<HTMLDivElement>(null)
  const hasNote = Boolean(value && value.trim().length > 0)

  useEffect(() => {
    if (open) setDraft(value || '')
  }, [open, value])

  useEffect(() => {
    if (!open) return
    const handleClickOutside = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return
      if (wrapperRef.current?.contains(e.target as Node)) {
        wrapperRef.current.querySelector('button')?.focus()
      }
      setOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKey)
    }
  }, [open])

  const handleSave = () => {
    const trimmed = draft.trim()
    onChange?.(trimmed ? trimmed : null)
    setOpen(false)
  }

  return (
    <div ref={wrapperRef} className="relative inline-flex">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          const viewport = e.currentTarget.closest('table')?.parentElement?.getBoundingClientRect()
          if (viewport) {
            setOpenBelow(e.currentTarget.getBoundingClientRect().top < viewport.top + viewport.height / 2)
          }
          setOpen((v) => !v)
        }}
        aria-expanded={open}
        title={hasNote ? (editable ? '编辑备注' : '查看备注') : editable ? '添加备注' : '无备注'}
        className={`relative rounded-md p-1 transition-colors cursor-pointer ${
          hasNote
            ? 'text-blue-600 hover:bg-blue-50'
            : editable
              ? 'text-slate-400 hover:bg-slate-100 hover:text-slate-600'
              : 'text-slate-200 cursor-default'
        }`}
        disabled={!editable && !hasNote}
      >
        <MessageSquare className="h-3.5 w-3.5" />
        {hasNote && (
          <span className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-blue-600 ring-1 ring-white" />
        )}
      </button>

      {open && (
        <div
          onClick={(e) => e.stopPropagation()}
          className={`absolute right-0 z-30 w-64 rounded-lg border border-slate-200 bg-white p-3 text-left shadow-sm ${
            openBelow ? 'top-full mt-1.5' : 'bottom-full mb-1.5'
          }`}
        >
          <p className="mb-1.5 text-xs font-medium text-slate-700">单行备注</p>
          {editable ? (
            <>
              <textarea
                rows={3}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="输入备注"
                autoFocus
                className="w-full resize-none rounded-md border border-slate-200 px-2.5 py-1.5 text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
              <div className="mt-2 flex items-center justify-end gap-1.5">
                <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
                  取消
                </Button>
                <Button size="xs" variant="primary" onClick={handleSave}>
                  确定
                </Button>
              </div>
            </>
          ) : (
            <p className={`whitespace-pre-wrap text-xs leading-relaxed ${hasNote ? 'text-slate-600' : 'text-slate-300'}`}>
              {value || EMPTY}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
