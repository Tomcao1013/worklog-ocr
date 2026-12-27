import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { ApiError, getStoredToken, setRequestToken, setStoredToken, setUnauthorizedHandler, TOKEN_STORAGE_KEY, translateError } from '../api/client'
import { adminApi, authApi, financeApi } from '../api/endpoints'
import type { User } from '../api/types'
import { Button } from '../components/ui/Button'
import { todayIsoDate } from '../utils/format'
import { clearRecentlyReviewed } from '../utils/recentlyReviewed'
import { useNavigationGuard } from './navigationGuard'

interface AuthContextValue {
  user: User | null
  token: string | null
  loading: boolean
  connectionError: boolean
  reconnect: () => void
  badgeCount: number | null
  badgeError: boolean
  login: (username: string, password: string) => Promise<User>
  logout: () => void
  updateSession: (nextToken: string, nextUser: User) => void
  refreshUser: () => Promise<User | null>
  refreshBadgeCount: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [token, setToken] = useState(getStoredToken)
  const [loading, setLoading] = useState(Boolean(token))
  const [connectionError, setConnectionError] = useState(false)
  const [badgeCount, setBadgeCount] = useState<number | null>(null)
  const [badgeError, setBadgeError] = useState(false)
  const badgeRequest = useRef(0)
  const bootRequest = useRef(0)
  const [locked, setLocked] = useState(false)
  const renewal = useRef<{ promise: Promise<string>; resolve: (value: string) => void } | null>(null)
  const navigate = useNavigate()
  const { isDirty } = useNavigationGuard()

  const role = user?.role
  const refreshBadgeCount = useCallback(async () => {
    if (!role) return
    const id = ++badgeRequest.current
    setBadgeError(false)
    try {
      const count = role === 'finance'
        ? (await financeApi.getSummary(todayIsoDate().slice(0, 7))).rejected_count
        : (await adminApi.getStats()).pending_review
      if (id === badgeRequest.current) {
        setBadgeCount(count ?? null)
        setBadgeError(count == null)
      }
    } catch {
      if (id === badgeRequest.current) {
        setBadgeCount(null)
        setBadgeError(true)
      }
    }
  }, [role, user?.id])

  useEffect(() => {
    void refreshBadgeCount()
    return () => { badgeRequest.current++ }
  }, [refreshBadgeCount])

  const reconnect = useCallback(async () => {
    const id = ++bootRequest.current
    const stored = getStoredToken()
    setRequestToken(stored)
    setToken(stored)
    setConnectionError(false)
    setLoading(!!stored)
    if (!stored) return
    try {
      const me = await authApi.me()
      if (id === bootRequest.current && stored === getStoredToken()) setUser(me)
    } catch (err) {
      if (id !== bootRequest.current || stored !== getStoredToken()) return
      if (err instanceof ApiError && [401, 403].includes(err.status)) {
        setStoredToken(null)
        setToken(null)
      } else setConnectionError(true)
    } finally {
      if (id === bootRequest.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reconnect()
    return () => { bootRequest.current++ }
  }, [reconnect])

  const lock = useCallback(() => {
    if (!renewal.current) {
      let resolve!: (token: string) => void
      const promise = new Promise<string>(done => { resolve = done })
      renewal.current = { promise, resolve }
      setRequestToken(null)
      setLocked(true)
    }
    return renewal.current.promise
  }, [])

  const refreshRequest = useRef(0)
  const sessionToken = useRef(token)
  useLayoutEffect(() => { sessionToken.current = token }, [token])
  const refreshUser = useCallback(async (): Promise<User | null> => {
    // A settings PUT may have been replayed after in-place login with a new token.
    const stored = getStoredToken()
    if (!role || !stored || stored !== sessionToken.current || renewal.current) return null
    const id = ++refreshRequest.current
    const current = () => id === refreshRequest.current && stored === getStoredToken() && !renewal.current
    try {
      const me = await authApi.me()
      if (!current()) return null
      setUser(me)
      return me
    } catch (err) {
      // me() skips the global 401 handler during boot; live sessions must lock in place.
      if (current() && err instanceof ApiError && err.status === 401) void lock()
      return null
    }
  }, [role, lock])

  const trailingTimerRef = useRef<number | null>(null)
  useEffect(() => {
    if (!role || !token) return
    let lastRefresh = -Infinity
    let lastEvent = ''
    function clearTrailing() {
      if (trailingTimerRef.current !== null) window.clearTimeout(trailingTimerRef.current)
      trailingTimerRef.current = null
    }
    function refresh(eventType = '') {
      clearTrailing()
      lastEvent = eventType
      if (document.visibilityState !== 'visible') return
      lastRefresh = performance.now()
      void refreshUser()
    }
    function onReturn(event: Event) {
      if (document.visibilityState !== 'visible') {
        lastEvent = ''
        return
      }
      const elapsed = performance.now() - lastRefresh
      if (elapsed <= 300 && lastEvent && lastEvent !== event.type) {
        lastEvent = ''
        return
      }
      if (elapsed >= 15_000) refresh(event.type)
      else if (trailingTimerRef.current === null) {
        trailingTimerRef.current = window.setTimeout(refresh, 15_000 - elapsed)
      }
    }
    window.addEventListener('focus', onReturn)
    document.addEventListener('visibilitychange', onReturn)
    return () => {
      clearTrailing()
      window.removeEventListener('focus', onReturn)
      document.removeEventListener('visibilitychange', onReturn)
    }
  }, [role, token, refreshUser])

  useLayoutEffect(() => {
    setUnauthorizedHandler(user ? lock : null)
    function sync(event: StorageEvent) {
      if (event.key !== TOKEN_STORAGE_KEY && event.key !== null) return
      if (getStoredToken() === token) return
      clearRecentlyReviewed()
      // Older editors may not yet register a dirty guard.
      const editing = /^\/(finance\/workbench\/|admin\/submissions\/|admin\/settings)/.test(window.location.pathname)
      if (user && (isDirty() || renewal.current || editing)) {
        void lock()
        return
      }
      setUser(null)
      setBadgeCount(null)
      void reconnect()
    }
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener('storage', sync)
      setUnauthorizedHandler(null)
    }
  }, [user, token, isDirty, lock, reconnect])

  const updateSession = useCallback((nextToken: string, nextUser: User) => {
    bootRequest.current++
    setStoredToken(nextToken)
    sessionToken.current = nextToken
    setToken(nextToken)
    setUser(nextUser)
    setLoading(false)
    setConnectionError(false)
  }, [])

  const login = useCallback(async (username: string, password: string) => {
    const res = await authApi.login(username, password)
    if (user && (res.user.id !== user.id || res.user.role !== user.role)) {
      throw new Error('账号或权限已变更，请联系管理员恢复原账号权限后重试')
    }
    if (!user) clearRecentlyReviewed()
    updateSession(res.access_token, res.user)
    renewal.current?.resolve(res.access_token)
    renewal.current = null
    setLocked(false)
    return res.user
  }, [user, updateSession])

  const logout = useCallback(() => {
    renewal.current?.resolve('')
    renewal.current = null
    setLocked(false)
    setRequestToken(null)
    sessionToken.current = null
    clearRecentlyReviewed()
    if (token === getStoredToken()) setStoredToken(null)
    setToken(null)
    setUser(null)
    setBadgeCount(null)
    navigate('/login', { replace: true })
  }, [navigate, token])

  return (
    <AuthContext.Provider value={{ user, token, loading, connectionError, reconnect, badgeCount, badgeError, login, logout, updateSession, refreshUser, refreshBadgeCount }}>
      {children}
      {locked && user && <Reauth username={user.username} />}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}

export function useLoginCooldown() {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (!seconds) return
    const timer = window.setTimeout(() => setSeconds(seconds - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [seconds])
  return { seconds, onError(err: unknown) {
    if (err instanceof ApiError && err.status === 429) setSeconds(err.retryAfterSeconds ?? 60)
    return translateError(err)
  } }
}

function Reauth({ username }: { username: string }) {
  const { login, logout } = useAuth()
  const { confirmSessionExit } = useNavigationGuard()
  const dialog = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const { seconds, onError } = useLoginCooldown()
  // Native modal makes the entire document inert, including already open portals.
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    node.querySelector<HTMLInputElement>('input[type=password]')?.focus()
    return () => node.close()
  }, [])
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || seconds) return
    setBusy(true)
    try {
      await login(username, String(new FormData(event.currentTarget).get('password')))
    } catch (err) {
      setError(onError(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <dialog ref={dialog} role="dialog" aria-labelledby="renew-title" onCancel={e => e.preventDefault()}
      onKeyDown={event => event.stopPropagation()}
      className="m-auto w-96 rounded-lg bg-white p-6 text-sm text-slate-900 backdrop:bg-slate-900/60">
      <form onSubmit={submit} className="space-y-4">
        <h2 id="renew-title" className="text-base font-semibold">登录已过期，请重新登录以保留当前编辑</h2>
        <p>请使用原账号继续。登录后如仍提示保存失败，请点击「重试」。</p>
        <input aria-label="账号" autoComplete="username" value={username} readOnly className="w-full text-slate-600" />
        <input aria-label="密码" name="password" type="password" autoComplete="current-password" placeholder="请输入密码" required
          onChange={() => setError('')} className="w-full rounded-md border border-slate-300 p-2" />
        {error && <p role="alert" className="text-rose-700">{error}</p>}
        <Button type="submit" loading={busy} disabled={seconds > 0} className="w-full">
          {seconds ? `${seconds} 秒后重试` : '重新登录'}
        </Button>
        <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={() => confirmSessionExit(logout)}>
          退出到登录页
        </Button>
      </form>
    </dialog>
  )
}
