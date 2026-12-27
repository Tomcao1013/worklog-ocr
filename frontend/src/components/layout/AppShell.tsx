import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import { Link, useLocation, useNavigate, type LinkProps } from 'react-router-dom'
import { ChevronDown, ClipboardCheck } from 'lucide-react'
import { ApiError } from '../../api/client'
import { authApi } from '../../api/endpoints'
import { useAuth } from '../../stores/auth'
import { triggerReplayGuide } from '../../stores/guide'
import { formatNumber } from '../../utils/format'
import { useNavigationGuard } from '../../stores/navigationGuard'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'
import { useToast } from '../ui/Toast'
import { UsageGuide } from './UsageGuide'

export const OPEN_CHANGE_PASSWORD_EVENT = 'worklog:open-change-password'

export function openChangePasswordModal() {
  window.dispatchEvent(new Event(OPEN_CHANGE_PASSWORD_EVENT))
}

interface AppShellProps {
  children: ReactNode
  fullHeight?: boolean
}

interface NavItem {
  to: string
  label: string
  active: boolean
  badge: number | null
  badgeClass: string
}

function GuardedLink({ to, ...props }: LinkProps) {
  const navigate = useNavigate()
  const { requestNavigation } = useNavigationGuard()
  return <Link {...props} to={to} onClick={event => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    void requestNavigation(() => navigate(to))
  }} />
}

interface AccountMenuProps {
  name: string
  role: string
  items: { label: string; action: () => void }[]
}

function AccountMenu({ name, role, items }: AccountMenuProps) {
  const [open, setOpen] = useState(false)
  const menuId = useId()
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!open) return
    menu.current?.querySelector('button')?.focus()
    const closeOutside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('focusin', closeOutside)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('focusin', closeOutside)
    }
  }, [open])

  function close() {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }

  return (
    <div ref={root} className="relative shrink-0" onKeyDown={event => {
      if (!open || !['Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') return close()
      const buttons = Array.from(menu.current!.querySelectorAll('button'))
      const index = buttons.findIndex(button => button === document.activeElement)
      const step = event.key === 'ArrowUp' ? -1 : 1
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + step + buttons.length) % buttons.length
      buttons[next].focus()
    }}>
      <button ref={trigger} type="button" aria-haspopup="menu" aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-sm font-medium text-slate-800 transition-colors duration-150 hover:bg-slate-100 aria-expanded:bg-wl-soft"
        onClick={() => setOpen(!open)}
        onKeyDown={event => {
          if (!open && event.key === 'ArrowDown') {
            event.preventDefault()
            event.stopPropagation()
            setOpen(true)
          }
        }}>
        <span className="max-w-[20vw] truncate" title={name}>{name}</span>
        <span className="rounded-md border border-wl-border bg-slate-50 px-1.5 py-0.5 text-xs text-slate-600">{role}</span>
        <ChevronDown aria-hidden className="size-4" />
      </button>
      {open && (
        <div ref={menu} id={menuId} role="menu" aria-label="账户菜单"
          className="absolute right-0 top-full z-10 mt-2 max-h-[calc(100dvh-7rem)] w-52 overflow-y-auto rounded-[10px] border border-wl-border bg-white p-1 shadow-md">
          {items.map(({ label, action }, index) => (
            <Fragment key={label}>
              {index === items.length - 1 && <div role="separator" className="my-1 border-t border-wl-border" />}
              <button type="button" role="menuitem" tabIndex={-1}
                className="block h-9 w-full cursor-pointer rounded-md px-3 text-left text-sm transition-colors duration-150 hover:bg-slate-100 focus-visible:bg-wl-soft focus-visible:outline-offset-[-2px]"
                onClick={() => { close(); action() }}>
                {label}
              </button>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  )
}

type ConnectionIssue = 'offline' | 'maintenance' | null

function useConnection() {
  const { showToast } = useToast()
  const [issue, setIssue] = useState<ConnectionIssue>(navigator.onLine ? null : 'offline')
  const current = useRef(issue)
  const pending = useRef<AbortController | null>(null)
  const update = useCallback((next: ConnectionIssue) => {
    pending.current?.abort()
    pending.current = null
    if (!next && current.current) showToast('连接已恢复', 'success')
    current.current = next
    setIssue(next)
  }, [showToast])

  const probe = useCallback(async () => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    const timeout = window.setTimeout(() => controller.abort(), 8000)
    let next: ConnectionIssue = 'offline'
    try {
      const response = await fetch('/api/health', { cache: 'no-store', signal: controller.signal })
      if (response.status === 200) {
        const data = await response.json().catch(() => null)
        next = data?.draining === true ? 'maintenance' : null
      } else if (response.status === 503) {
        next = 'maintenance'
      }
    } catch {
      // A timed-out health request also counts as a lost connection.
    } finally {
      window.clearTimeout(timeout)
    }
    if (pending.current !== controller) return
    pending.current = null
    update(next)
  }, [update])

  useEffect(() => {
    const offline = () => update('offline')
    const maintenance = () => update('maintenance')
    window.addEventListener('offline', offline)
    window.addEventListener('online', probe)
    window.addEventListener('worklog:maintenance', maintenance)
    // The API client handles errors locally, so also observe same-origin API responses.
    const observer = typeof PerformanceObserver !== 'undefined' ? new PerformanceObserver(list => {
      if (list.getEntries().some(entry => entry.name.startsWith(`${location.origin}/api/`) &&
        (entry as PerformanceResourceTiming).responseStatus === 503)) maintenance()
    }) : null
    observer?.observe({ entryTypes: ['resource'] })
    const timer = window.setInterval(probe, 10_000)
    return () => {
      window.clearInterval(timer)
      pending.current?.abort()
      pending.current = null
      observer?.disconnect()
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', probe)
      window.removeEventListener('worklog:maintenance', maintenance)
    }
  }, [probe, update])
  return { issue, probe }
}

export function AppShell({ children, fullHeight = false }: AppShellProps) {
  const { user, logout, updateSession, badgeCount, badgeError, refreshBadgeCount } = useAuth()
  const { requestNavigation, saving } = useNavigationGuard()
  const { showToast } = useToast()
  const location = useLocation()
  const navigate = useNavigate()

  const { issue, probe } = useConnection()
  const [guideOpen, setGuideOpen] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(false)
  const [pwdOpen, setPwdOpen] = useState(false)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [pwdError, setPwdError] = useState('')
  const [pwdSaving, setPwdSaving] = useState(false)

  useEffect(() => {
    const open = () => {
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setPwdError('')
      setPwdOpen(true)
    }
    window.addEventListener(OPEN_CHANGE_PASSWORD_EVENT, open)
    return () => window.removeEventListener(OPEN_CHANGE_PASSWORD_EVENT, open)
  }, [])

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
          badgeClass: 'bg-slate-700 text-white',
        },
        {
          to: '/admin/master-data',
          label: '基础资料',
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
    <div className="min-h-screen bg-(--surface-chrome) text-slate-900"
      style={{ '--shell-height': `calc(var(--app-header-height, 56px) + ${user.is_mock_mode ? '1.75rem' : '0px'} + ${issue ? '2.25rem' : '0px'})` } as CSSProperties}>
      <header className="fixed inset-x-0 top-0 z-40 bg-white" style={{ height: 'var(--shell-height)' }}>
        {user.is_mock_mode && (
          <div role="status" className="flex h-7 items-center justify-center gap-4 bg-amber-100 text-xs font-medium text-amber-950">
            当前为体验模拟模式（Mock OCR），识别数据仅供演示，勿用于正式发薪
            {!isFinance && <GuardedLink to="/admin/settings" className="underline underline-offset-2">去系统设置接入真实 OCR</GuardedLink>}
          </div>
        )}
        <div className="flex items-center justify-between gap-3 whitespace-nowrap border-b border-wl-border px-4 lg:px-6 min-[1600px]:px-8" style={{ height: 'var(--app-header-height, 56px)' }}>
        <div className="flex h-full min-w-0 items-center gap-4 overflow-x-auto lg:gap-6">
          <GuardedLink
            to={isFinance ? '/finance/workbench' : '/admin/submissions'}
            className="flex items-center gap-2 text-sm font-semibold text-slate-900"
          >
            <span className="grid size-7 place-items-center rounded-md bg-wl-primary text-white">
              <ClipboardCheck aria-hidden className="size-4.5" />
            </span>
            工单核对
          </GuardedLink>

          <nav className="flex h-full items-center gap-1">
            {navItems.map((item, index) => (
              <Fragment key={item.to}>
              {!isFinance && index === 1 && <span aria-hidden className="mx-1 h-4 w-px bg-slate-200" />}
              <GuardedLink
                aria-current={item.active ? 'page' : undefined}
                to={item.to}
                className={`flex h-full items-center gap-1.5 border-b-2 px-3 text-sm transition-colors duration-150 focus-visible:-outline-offset-2 ${
                  item.active
                    ? 'border-wl-primary text-wl-strong font-semibold'
                    : 'border-transparent font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <span>{item.label}</span>
                {item.badge !== null && item.badge > 0 && (
                  <span title={`${isFinance ? '已退回' : '待审核'}：${item.badge} 单`}
                    className={`inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1 text-[11px] font-semibold tabular-nums leading-none ${item.badgeClass}`}
                  >
                    {item.badge > 99 ? '99+' : formatNumber(item.badge)}
                  </span>
                )}
              </GuardedLink>
              {item.badgeClass && badgeError && (
                <button type="button" title="待办计数加载失败" className="text-xs text-slate-600 underline" onClick={() => void refreshBadgeCount()}>— 重试</button>
              )}
              </Fragment>
            ))}
          </nav>
          {saving && <span role="status" className="text-xs text-slate-600">保存中…</span>}
        </div>

        <AccountMenu name={user.display_name} role={isFinance ? '财务' : '管理员'} items={[
          { label: '使用指南', action: () => setGuideOpen(true) },
          { label: '修改密码', action: () => { resetPasswordModal(); setPwdOpen(true) } },
          { label: '关于系统', action: () => setAboutOpen(true) },
          { label: '退出登录', action: () => void requestNavigation(logout) },
        ]} />
        </div>
        {issue && <div role="status" className={`flex h-9 items-center justify-center gap-3 px-3 text-xs ${issue === 'maintenance' ? 'bg-amber-50 text-amber-950' : 'bg-rose-50 text-rose-950'}`}>
          <span>{issue === 'maintenance'
            ? '系统正在准备维护，暂停新上传，您正在编辑的内容可继续保存'
            : '与服务器连接暂时中断，请勿关闭页面，正在每 10 秒自动重连…'}</span>
          {issue === 'maintenance' && !isFinance && (
            <GuardedLink to="/admin/settings#maintenance" className="shrink-0 font-medium underline underline-offset-2">
              前往服务维护
            </GuardedLink>
          )}
          <button type="button" className="shrink-0 underline underline-offset-2" onClick={probe}>立即重试</button>
        </div>}
      </header>

      <UsageGuide
        open={guideOpen}
        role={user.role}
        onClose={() => setGuideOpen(false)}
        onReplayGuide={() => {
          setGuideOpen(false)
          const home = isFinance ? '/finance/workbench' : '/admin/submissions'
          if (location.pathname === home) {
            triggerReplayGuide()
          } else {
            void requestNavigation(() => {
              navigate(home)
              triggerReplayGuide()
            })
          }
        }}
      />

      <main style={{ '--app-header-height': 'var(--shell-height)', paddingTop: 'var(--shell-height)' } as CSSProperties}
        className={fullHeight ? 'h-screen overflow-hidden' : 'min-h-screen'}>
        {children}
      </main>

      <Modal open={aboutOpen} onClose={() => setAboutOpen(false)} title="关于系统">
        <p className="wl-section-title">工单核对</p>
        <p className="mt-3">当前版本：{__APP_VERSION__.startsWith('v') ? __APP_VERSION__ : `v${__APP_VERSION__}`}</p>
        <p className="mt-1">识别模式：{user.is_mock_mode ? '体验模拟模式（Mock OCR）' : user.ocr_provider || (user.is_mock_mode === false ? '真实 OCR' : '未知')}</p>
      </Modal>

      <Modal
        open={pwdOpen}
        dismissible={!pwdSaving}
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
