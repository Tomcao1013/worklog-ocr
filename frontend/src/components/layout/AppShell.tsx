import type { ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { FileScan, LogOut } from 'lucide-react'
import { useAuth } from '../../stores/auth'
import { Badge } from '../ui/Badge'

interface AppShellProps {
  children: ReactNode
  fullHeight?: boolean
}

export function AppShell({ children, fullHeight = false }: AppShellProps) {
  const { user, logout, badgeCount } = useAuth()
  const location = useLocation()

  if (!user) return null

  const isFinance = user.role === 'finance'
  const navItems = isFinance
    ? [
        {
          to: '/finance/workbench',
          label: '核对工作台',
          active: location.pathname.startsWith('/finance/workbench'),
          badge: 0,
          badgeClass: '',
        },
        {
          to: '/finance/submissions',
          label: '我的提交',
          active: location.pathname.startsWith('/finance/submissions'),
          badge: badgeCount,
          badgeClass: 'bg-rose-600 text-white',
        },
      ]
    : [
        {
          to: '/admin/submissions',
          label: '审核总览',
          active: location.pathname.startsWith('/admin/submissions'),
          badge: badgeCount,
          badgeClass: 'bg-blue-600 text-white',
        },
        {
          to: '/admin/master-data',
          label: '主数据',
          active: location.pathname.startsWith('/admin/master-data'),
          badge: 0,
          badgeClass: '',
        },
        {
          to: '/admin/users',
          label: '账号管理',
          active: location.pathname.startsWith('/admin/users'),
          badge: 0,
          badgeClass: '',
        },
      ]

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="fixed top-0 right-0 left-0 z-40 flex h-14 items-center justify-between border-b border-slate-200 bg-white px-5">
        <div className="flex items-center gap-6">
          <Link
            to={isFinance ? '/finance/workbench' : '/admin/submissions'}
            className="flex items-center gap-2 text-base font-semibold tracking-tight text-slate-900"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-600 text-white shadow-xs">
              <FileScan className="h-4.5 w-4.5" />
            </span>
            <span>Worklog OCR</span>
          </Link>

          <nav className="flex items-center gap-1">
            {navItems.map((item) => (
              <Link
                key={item.to}
                to={item.to}
                className={`relative flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors ${
                  item.active
                    ? 'bg-blue-50 text-blue-700'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <span>{item.label}</span>
                {item.badge > 0 && (
                  <span
                    className={`inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1 text-[11px] font-semibold tabular-nums leading-none ${item.badgeClass}`}
                  >
                    {item.badge > 99 ? '99+' : item.badge}
                  </span>
                )}
              </Link>
            ))}
          </nav>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2 text-sm">
            <span className="font-medium text-slate-800">{user.display_name}</span>
            <Badge tone={isFinance ? 'slate' : 'blue'} size="xs">
              {isFinance ? '财务' : '管理员'}
            </Badge>
          </div>
          <div className="h-4 w-px bg-slate-200" />
          <button
            type="button"
            onClick={logout}
            className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>退出</span>
          </button>
        </div>
      </header>

      <main className={fullHeight ? 'pt-14 h-screen overflow-hidden' : 'pt-14 min-h-screen'}>
        {children}
      </main>
    </div>
  )
}
