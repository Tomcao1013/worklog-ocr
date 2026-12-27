import type { ReactNode } from 'react'

interface PageFrameProps {
  variant?: 'form' | 'list'
  className?: string
  children: ReactNode
}

export function PageFrame({ variant = 'list', className = '', children }: PageFrameProps) {
  const width = variant === 'form'
    ? 'max-w-[1152px] min-[1920px]:max-w-[1280px]'
    : 'max-w-[1440px] min-[1920px]:max-w-[1600px]'
  return (
    <div className={`wl-page mx-auto w-full px-4 py-5 lg:px-6 lg:py-6 min-[1600px]:px-8 ${width} ${className}`}>
      {children}
    </div>
  )
}
