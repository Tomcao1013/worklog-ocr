import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react'
import { useNavigate } from 'react-router-dom'
import { getStoredToken, setStoredToken, setUnauthorizedHandler } from '../api/client'
import { adminApi, authApi, financeApi } from '../api/endpoints'
import type { User } from '../api/types'
import { useToast } from '../components/ui/Toast'

interface AuthContextValue {
  user: User | null
  token: string | null
  loading: boolean
  badgeCount: number
  login: (username: string, password: string) => Promise<User>
  logout: () => void
  refreshBadgeCount: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [token, setToken] = useState<string | null>(() => getStoredToken())
  const [loading, setLoading] = useState<boolean>(() => Boolean(getStoredToken()))
  const [badgeCount, setBadgeCount] = useState<number>(0)
  const navigate = useNavigate()
  const { showToast } = useToast()

  const refreshBadgeCount = useCallback(async (targetUser?: User | null) => {
    const u = targetUser !== undefined ? targetUser : user
    if (!u) {
      setBadgeCount(0)
      return
    }
    try {
      if (u.role === 'finance') {
        const res = await financeApi.listSubmissions({ page: 1, page_size: 1 })
        setBadgeCount(res.status_counts.rejected || 0)
      } else {
        const stats = await adminApi.getStats()
        setBadgeCount(stats.pending_review || 0)
      }
    } catch {
      // Ignore badge refresh errors silently
    }
  }, [user])

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null)
      setToken(null)
      setBadgeCount(0)
      showToast('登录已过期，请重新登录', 'warning')
      navigate('/login', { replace: true })
    })
    return () => setUnauthorizedHandler(null)
  }, [navigate, showToast])

  useEffect(() => {
    const stored = getStoredToken()
    if (!stored) {
      setLoading(false)
      return
    }
    let cancelled = false
    authApi
      .me()
      .then((me) => {
        if (cancelled) return
        setUser(me)
        setToken(stored)
        void refreshBadgeCount(me)
      })
      .catch(() => {
        if (cancelled) return
        setStoredToken(null)
        setToken(null)
        setUser(null)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const login = useCallback(
    async (username: string, password: string): Promise<User> => {
      const res = await authApi.login(username, password)
      setStoredToken(res.access_token)
      setToken(res.access_token)
      setUser(res.user)
      void refreshBadgeCount(res.user)
      return res.user
    },
    [refreshBadgeCount],
  )

  const logout = useCallback(() => {
    setStoredToken(null)
    setToken(null)
    setUser(null)
    setBadgeCount(0)
    navigate('/login', { replace: true })
  }, [navigate])

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        loading,
        badgeCount,
        login,
        logout,
        refreshBadgeCount: () => refreshBadgeCount(user),
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
