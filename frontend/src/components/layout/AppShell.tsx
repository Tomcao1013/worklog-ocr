import { useState, type FormEvent, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { KeyRound, LogOut } from 'lucide-react'
import { ApiError } from '../../api/client'
import { authApi } from '../../api/endpoints'
import { useAuth } from '../../stores/auth'
import { formatNumber } from '../../utils/format'
import { Badge } from '../ui/Badge'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'
import { useToast } from '../ui/Toast'

interface AppShellProps {
  children: ReactNode
  fullHeight?: boolean
}

interface NavItem {
  to: string
  label: string
  active: boolean
  badge: number
  badgeClass: string
}

export function AppShell({ children, fullHeight = false }: AppShellProps) {
  const { user, logout, updateSession, badgeCount } = useAuth()
  const { showToast } = useToast()
  const location = useLocation()

  const [pwdOpen, setPwdOpen] = useState(false)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [pwdError, setPwdError] = useState('')
  const [pwdSaving, setPwdSaving] = useState(false)

  if (!user) return null

  const resetPasswordModal = () => {
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
    setPwdError('')
  }

  const handleClosePwdModal = () => {
    if (pwdSaving) return
    setPwdOpen(false)
    resetPasswordModal()
  }

  const handleChangePassword = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!currentPassword) {
      setPwdError('请输入当前密码')
      return
    }
    if (newPassword.length < 6) {
      setPwdError('新密码长度至少为 6 位')
      return
    }
    if (newPassword !== confirmPassword) {
      setPwdError('两次输入的新密码不一致')
      return
    }

    setPwdError('')
    setPwdSaving(true)
    try {
      const res = await authApi.changePassword({
        current_password: currentPassword,
        new_password: newPassword,
      })
      updateSession(res.access_token, res.user)
      setPwdOpen(false)
      resetPasswordModal()
      showToast('密码已修改，其他设备需重新登录', 'success')
    } catch (err) {
      setPwdError(err instanceof ApiError ? err.message : '修改密码失败')
    } finally {
      setPwdSaving(false)
    }
  }

  const isFinance = user.role === 'finance'
  const navItems: NavItem[] = isFinance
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
        {
          to: '/admin/settings',
          label: '系统设置',
          active: location.pathname.startsWith('/admin/settings'),
          badge: 0,
          badgeClass: '',
        },
        {
          to: '/admin/audit-logs',
          label: '操作日志',
          active: location.pathname.startsWith('/admin/audit-logs'),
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
            className="text-sm font-semibold text-slate-900"
          >
            工单核对
          </Link>

          <nav className="flex items-center gap-1">
            {navItems.map((item) => (
              <Link
                key={item.to}
                to={item.to}
                className={`relative flex h-9 items-center gap-1.5 rounded-md px-3 text-sm font-medium transition-colors ${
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
                    {item.badge > 99 ? '99+' : formatNumber(item.badge)}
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
            onClick={() => {
              resetPasswordModal()
              setPwdOpen(true)
            }}
            className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>修改密码</span>
          </button>
          <button
            type="button"
            onClick={logout}
            className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>退出</span>
          </button>
        </div>
      </header>

      <main className={fullHeight ? 'pt-14 h-screen overflow-hidden' : 'pt-14 min-h-screen'}>
        {children}
      </main>

      <Modal
        open={pwdOpen}
        onClose={handleClosePwdModal}
        title="修改密码"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={handleClosePwdModal} disabled={pwdSaving}>
              取消
            </Button>
            <Button type="submit" form="change-password-form" size="sm" loading={pwdSaving}>
              确认修改
            </Button>
          </>
        }
      >
        <form id="change-password-form" onSubmit={handleChangePassword} className="space-y-3.5">
          {pwdError && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {pwdError}
            </div>
          )}
          <div>
            <label htmlFor="current-password" className="mb-1 block text-xs font-medium text-slate-700">
              当前密码
            </label>
            <input
              id="current-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-500"
              required
            />
          </div>
          <div>
            <label htmlFor="new-password" className="mb-1 block text-xs font-medium text-slate-700">
              新密码
            </label>
            <input
              id="new-password"
              type="password"
              autoComplete="new-password"
              minLength={6}
              placeholder="至少 6 位"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-500"
              required
            />
          </div>
          <div>
            <label htmlFor="confirm-password" className="mb-1 block text-xs font-medium text-slate-700">
              确认新密码
            </label>
            <input
              id="confirm-password"
              type="password"
              autoComplete="new-password"
              minLength={6}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-500"
              required
            />
          </div>
        </form>
      </Modal>
    </div>
  )
}
