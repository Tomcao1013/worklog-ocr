import { useEffect, useState, type ReactNode } from 'react'
import { Monitor } from 'lucide-react'
import { Button } from './Button'

interface EmptyStateProps {
  icon?: ReactNode
  title: string
  description?: string
  action?: ReactNode
  className?: string
}

export function EmptyState({ icon, title, description, action, className = '' }: EmptyStateProps) {
  return (
    <div className={`flex flex-col items-center justify-center py-14 text-center ${className}`}>
      {icon && <div className="mb-3 rounded-full bg-slate-100 p-3 text-slate-400">{icon}</div>}
      <p className="text-sm font-medium text-slate-700">{title}</p>
      {description && <p className="mt-1 max-w-sm text-xs text-slate-500">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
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

  if (isNarrow) {
    return (
      <div className="flex h-[calc(100vh-56px)] items-center justify-center p-6">
        <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-6 text-center shadow-sm">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-blue-50 text-blue-600">
            <Monitor className="h-6 w-6" />
          </div>
          <h3 className="text-base font-semibold text-slate-900">请使用更宽的屏幕</h3>
          <p className="mt-1.5 text-sm text-slate-600">
            建议在宽度 ≥ 1024px 的桌面浏览器中对照原图核对，以获得完整的左图右表体验。
          </p>
          <div className="mt-5">
            <Button variant="outline" onClick={onBack}>
              {backLabel}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  return <>{children}</>
}
