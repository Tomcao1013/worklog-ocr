import { useEffect, useId, useRef, useState } from 'react'
import { Keyboard } from 'lucide-react'
import { isDialogOpen, isEditableKeyboardTarget } from '../../utils/keyboard'

const SHORTCUTS = [
  ['↑ ↓', '上下移动'],
  ['Enter', '下一行'],
  ['Esc', '退出编辑'],
  ['Alt + ↓ / ↑', '下一处 / 上一处问题'],
  ['Space', '切换已核对（选中行时）'],
  ['Ctrl/⌘ + Z', '撤销', 'history'],
  ['Ctrl/⌘ + Shift + Z', '重做', 'history'],
  ['+ / -', '缩放原图'],
  ['R', '旋转'],
  ['0', '适应窗口'],
  ['← →', '切换图片'],
]

export function ShortcutHelp({ showHistory = true }: { showHistory?: boolean }) {
  const [open, setOpen] = useState(false)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const panelId = useId()

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat || event.defaultPrevented || isDialogOpen()) return
      if (event.key === 'Escape') {
        setOpen(false)
        return
      }
      if (event.key !== '?' || event.altKey || event.ctrlKey || event.metaKey) return
      if (isEditableKeyboardTarget(event.target)) return
      event.preventDefault()
      setOpen((value) => !value)
    }
    const closeOutside = (event: Event) => {
      if (!wrapperRef.current?.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('keydown', handleKeyDown)
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('focusin', closeOutside)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('focusin', closeOutside)
    }
  }, [])

  return (
    <div ref={wrapperRef} className="relative shrink-0">
      <button
        type="button"
        aria-label="快捷键"
        title="快捷键 (?)"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 aria-expanded:bg-blue-50 aria-expanded:text-blue-700"
      >
        <Keyboard className="h-4 w-4" />
      </button>
      {open && (
        <div
          id={panelId}
          className="absolute right-0 top-full z-40 mt-1 max-h-[calc(100vh-128px)] w-72 overflow-auto rounded-lg border border-slate-200 bg-white p-3 text-left text-xs text-slate-700 shadow-sm"
        >
          <h2 className="mb-2 font-semibold text-slate-900">快捷键</h2>
          <dl className="space-y-1.5">
            {SHORTCUTS.map(([keys, action, group]) => (
              (showHistory || group !== 'history') && (
                <div key={keys} className="flex items-center justify-between gap-1">
                  <dt>
                    <kbd className="rounded-md border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px]">
                      {keys}
                    </kbd>
                  </dt>
                  <dd>{action}</dd>
                </div>
              )
            ))}
          </dl>
        </div>
      )}
    </div>
  )
}
