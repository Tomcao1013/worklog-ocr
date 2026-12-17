import type { ReactNode } from 'react'

export type BadgeTone = 'slate' | 'blue' | 'emerald' | 'amber' | 'violet' | 'rose'

const TONE_CLASSES: Record<BadgeTone, string> = {
  slate: 'bg-slate-100 text-slate-600 border-slate-200',
  blue: 'bg-blue-50 text-blue-700 border-blue-200',
  emerald: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  amber: 'bg-amber-50 text-amber-800 border-amber-300',
  violet: 'bg-violet-50 text-violet-700 border-violet-300',
  rose: 'bg-rose-50 text-rose-700 border-rose-300',
}

interface BadgeProps {
  tone?: BadgeTone
  size?: 'xs' | 'sm'
  className?: string
  title?: string
  children: ReactNode
}

export function Badge({ tone = 'slate', size = 'sm', className = '', title, children }: BadgeProps) {
  const sizeClass = size === 'xs' ? 'px-1.5 py-0.5 text-[11px] leading-none' : 'px-2 py-0.5 text-xs leading-tight'
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 rounded-md border font-medium whitespace-nowrap ${TONE_CLASSES[tone]} ${sizeClass} ${className}`}
    >
      {children}
    </span>
  )
}
