import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Monitor } from 'lucide-react'
import { Button } from './Button'

interface EmptyStateProps {
  icon?: ReactNode
  title: string
  description?: string
  action?: ReactNode
  secondaryAction?: ReactNode
  tone?: 'neutral' | 'success' | 'error'
  className?: string
}

export function EmptyState({ icon, title, description, action, secondaryAction, tone = 'neutral', className = '' }: EmptyStateProps) {
  const color = { neutral: 'text-slate-700', success: 'text-wl-success', error: 'text-wl-danger' }[tone]
  return (
    <div className={`flex flex-col items-center justify-center py-14 text-center ${className}`}>
      {icon && <div className="mb-3 rounded-full bg-slate-100 p-3">{icon}</div>}
      <p className={`text-sm font-medium ${color}`}>{title}</p>
      {description && <p className="mt-1 max-w-sm text-xs text-slate-500">{description}</p>}
      {(action || secondaryAction) && (
        <div className="mt-4 flex flex-wrap justify-center gap-2">{action}{secondaryAction}</div>
      )}
    </div>
  )
}

export function NarrowScreenGuard({
  backLabel,
  onBack,
  children,
}: {
  backLabel: string
  onBack: () => void
  children: ReactNode
}) {
  const overlay = useRef<HTMLDivElement>(null)
  const [isNarrow, setIsNarrow] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false,
  )

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1023px)')
    const update = () => setIsNarrow(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])

  return (
    <>
      <div className="contents" onKeyDownCapture={(event) => {
        if (!isNarrow || (event.target as HTMLElement).closest('[role="dialog"]')) return
        event.preventDefault()
        event.stopPropagation()
        if (event.key === 'Tab') overlay.current?.querySelector('button')?.focus()
      }}>
        {children}
      </div>
      {isNarrow && (
        <div ref={overlay} role="dialog" aria-label="窗口太窄" className="fixed inset-0 z-[45] flex items-center justify-center bg-slate-100 p-6">
          <div className="w-full max-w-sm rounded-lg border border-slate-200 bg-white p-6 text-center">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-blue-50 text-blue-600">
              <Monitor className="h-6 w-6" />
            </div>
            <h3 className="text-base font-semibold text-slate-900">窗口太窄</h3>
            <p className="mt-1.5 text-sm text-slate-600">请将窗口拉宽至 1024 像素或以上，当前编辑会保留。</p>
            <div className="mt-5">
              <Button variant="outline" onClick={onBack}>
                {backLabel}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
