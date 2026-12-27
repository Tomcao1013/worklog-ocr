import { useState, type FormEvent } from 'react'
import { Navigate, useSearchParams } from 'react-router-dom'
import { AlertCircle, ClipboardCheck, Eye, EyeOff } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { useAuth, useLoginCooldown } from '../../stores/auth'

const DEV_ACCOUNTS = [
  { label: 'admin', username: 'admin', password: 'admin123' },
  { label: 'finance1', username: 'finance1', password: 'finance123' },
  { label: 'finance2', username: 'finance2', password: 'finance123' },
]

export function LoginPage() {
  const { user, login } = useAuth()
  const [params] = useSearchParams()
  const next = params.get('next')
  const { seconds, onError } = useLoginCooldown()
  const [capsLock, setCapsLock] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (user) {
    const home = user.role === 'admin' ? '/admin/submissions' : '/finance/workbench'
    const safe = next && /^\/(finance|admin)\//.test(next) && !/[\\\s]/.test(next)
    return <Navigate to={safe ? next : home} replace />
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (submitting || seconds) return
    setError(null)
    if (!username.trim() || !password) {
      setError('请输入账号和密码')
      return
    }
    setSubmitting(true)
    try {
      await login(username.trim(), password)
    } catch (err) {
      setError(onError(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 p-4">
      <div className="w-full max-w-sm rounded-[10px] border border-wl-border bg-white p-6 sm:p-8">
        <h1 className="wl-page-title mb-6 flex items-center justify-center gap-2">
          <span className="grid size-8 place-items-center rounded-md bg-wl-primary text-white">
            <ClipboardCheck aria-hidden className="size-5" />
          </span>
          工单核对
        </h1>

        <form onSubmit={handleSubmit} onChange={() => setError(null)} className="space-y-4">
          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div>
            <label htmlFor="username" className="mb-1 block text-xs font-medium text-slate-700">
              账号
            </label>
            <input
              id="username"
              type="text"
              autoComplete="username"
              autoFocus
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="请输入登录账号"
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500"
            />
          </div>

          <div>
            <label htmlFor="password" className="mb-1 block text-xs font-medium text-slate-700">
              密码 {capsLock && <span role="status" className="ml-2 text-wl-warning">大写锁定已开启</span>}
            </label>
            <div className="relative">
              <input
                id="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                value={password}
                onKeyDown={e => setCapsLock(e.getModifierState('CapsLock'))}
                onKeyUp={e => setCapsLock(e.getModifierState('CapsLock'))}
                onBlur={() => setCapsLock(false)}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="请输入密码"
                className="h-9 w-full rounded-md border border-slate-300 pr-9 pl-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded-md p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          <Button type="submit" size="md" loading={submitting} disabled={seconds > 0} className="w-full">
            {seconds ? `${seconds} 秒后重试` : '登录'}
          </Button>
        </form>

        {import.meta.env.DEV && (
          <div className="mt-6 border-t border-dashed border-slate-200 pt-4">
            <p className="mb-2 text-center text-xs font-medium text-slate-400">
              开发模式快捷填入
            </p>
            <div className="grid grid-cols-3 gap-2">
              {DEV_ACCOUNTS.map((acc) => (
                <button
                  key={acc.username}
                  type="button"
                  onClick={() => {
                    setUsername(acc.username)
                    setPassword(acc.password)
                    setError(null)
                  }}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 cursor-pointer"
                >
                  {acc.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </main>
  )
}
