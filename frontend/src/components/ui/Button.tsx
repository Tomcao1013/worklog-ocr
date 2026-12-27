import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { Loader2 } from 'lucide-react'

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'outline'
  | 'emerald'
  | 'danger'
  | 'danger-outline'
  | 'ghost'

export type ButtonSize = 'xs' | 'sm' | 'md'

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: 'bg-wl-primary text-white border-transparent hover:bg-wl-strong disabled:bg-blue-300',
  secondary: 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200 disabled:opacity-50',
  outline: 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50 disabled:opacity-50',
  emerald: 'bg-emerald-600 text-white border-transparent hover:bg-emerald-700 disabled:bg-emerald-300',
  danger: 'bg-rose-600 text-white border-transparent hover:bg-rose-700 disabled:bg-rose-300',
  'danger-outline': 'bg-white text-rose-600 border-rose-300 hover:bg-rose-50 disabled:opacity-50',
  ghost: 'bg-transparent text-slate-600 border-transparent hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50',
}

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'h-7 px-2 text-xs gap-1',
  sm: 'h-8 px-3 text-xs gap-1.5',
  md: 'h-9 px-4 text-sm gap-2',
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  loading?: boolean
  disabledReason?: string
  children: ReactNode
}

export function Button({
  variant = 'primary',
  size = 'sm',
  loading = false,
  disabled,
  disabledReason,
  title,
  className = '',
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      disabled={disabled || loading}
      title={disabled || loading ? disabledReason ?? title : title}
      aria-busy={loading || undefined}
      className={`relative inline-flex items-center justify-center rounded-md border font-medium transition duration-150 motion-safe:active:scale-[0.99] disabled:scale-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-wl-primary cursor-pointer disabled:cursor-not-allowed whitespace-nowrap ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
      {...rest}
    >
      <span className={`inline-flex items-center gap-[inherit] ${loading ? 'opacity-0' : ''}`}>{children}</span>
      {loading && <Loader2 aria-hidden="true" className="absolute h-3.5 w-3.5 motion-safe:animate-spin" />}
    </button>
  )
}
