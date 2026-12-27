import type { ReactNode } from 'react'
import { createBrowserRouter, Link, Navigate, Outlet, RouterProvider, useLocation } from 'react-router-dom'
import { Loader2 } from 'lucide-react'
import type { UserRole } from './api/types'
import { AppShell } from './components/layout/AppShell'
import { ToastProvider } from './components/ui/Toast'
import { AdminAuditLogsPage } from './pages/admin/AdminAuditLogsPage'
import { AdminMasterDataPage } from './pages/admin/AdminMasterDataPage'
import { AdminReviewPage } from './pages/admin/AdminReviewPage'
import { AdminSettingsPage } from './pages/admin/AdminSettingsPage'
import { AdminSubmissionsPage } from './pages/admin/AdminSubmissionsPage'
import { AdminUsersPage } from './pages/admin/AdminUsersPage'
import { FinanceSubmissionsPage } from './pages/finance/FinanceSubmissionsPage'
import { FinanceWorkbenchPage } from './pages/finance/FinanceWorkbenchPage'
import { LoginPage } from './pages/login/LoginPage'
import { MobileUploadPage } from './pages/mobile/MobileUploadPage'
import { AuthProvider, useAuth } from './stores/auth'
import { GuideProvider } from './stores/guide'
import { NavigationGuardProvider } from './stores/navigationGuard'
import { ShortcutProvider } from './utils/keyboard'

function RequireRole({ role, fullHeight = false }: { role: UserRole; fullHeight?: boolean }) {
  const { user } = useAuth()
  const location = useLocation()
  if (!user) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />
  if (user.role !== role) return <Guide title="当前账号无权访问此页面" />
  return <AppShell key={user.id} fullHeight={fullHeight}><Outlet /></AppShell>
}

function HomeRedirect() {
  const { user } = useAuth()
  if (!user) return <Navigate to="/login" replace />
  return <Navigate to={user.role === 'admin' ? '/admin/submissions' : '/finance/workbench'} replace />
}

function Guide({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="grid min-h-screen place-items-center bg-slate-50">
      <section className="space-y-4 rounded-lg border border-slate-200 bg-white p-8 text-center text-sm">
        <h1 className="text-base font-semibold">{title}</h1>
        {children ?? <Link className="inline-block underline" to="/" replace>返回首页</Link>}
      </section>
    </div>
  )
}

function SessionGate() {
  const { loading, connectionError, reconnect } = useAuth()
  if (loading) return (
    <div role="status" className="grid min-h-screen place-items-center text-slate-500">
      <Loader2 aria-label="加载中" className="h-5 w-5 animate-spin" />
    </div>
  )
  if (connectionError) return (
    <Guide title="无法连接服务器">
      <button type="button" className="underline" onClick={reconnect}>重新连接</button>
    </Guide>
  )
  return <GuideProvider><Outlet /></GuideProvider>
}

const router = createBrowserRouter([{ path: '/m/upload', element: <MobileUploadPage /> }, {
  element: (
    <ToastProvider>
      <ShortcutProvider>
        <NavigationGuardProvider>
          <AuthProvider><SessionGate /></AuthProvider>
        </NavigationGuardProvider>
      </ShortcutProvider>
    </ToastProvider>
  ),
  children: [
    { path: '/', element: <HomeRedirect /> },
    { path: '/login', element: <LoginPage /> },
    {
      element: <RequireRole role="finance" />,
      children: [
        { path: '/finance/workbench', element: <FinanceWorkbenchPage /> },
        { path: '/finance/submissions', element: <FinanceSubmissionsPage /> },
      ],
    },
    {
      element: <RequireRole role="finance" fullHeight />,
      children: [{ path: '/finance/workbench/:id', element: <FinanceWorkbenchPage /> }],
    },
    {
      element: <RequireRole role="admin" />,
      children: [
        { path: '/admin/submissions', element: <AdminSubmissionsPage /> },
        { path: '/admin/master-data', element: <AdminMasterDataPage /> },
        { path: '/admin/users', element: <AdminUsersPage /> },
        { path: '/admin/settings', element: <AdminSettingsPage /> },
        { path: '/admin/audit-logs', element: <AdminAuditLogsPage /> },
      ],
    },
    {
      element: <RequireRole role="admin" fullHeight />,
      children: [{ path: '/admin/submissions/:id', element: <AdminReviewPage /> }],
    },
    { path: '*', element: <Guide title="404 · 页面不存在，请检查链接" /> },
  ],
}])

export function App() {
  return <RouterProvider router={router} />
}

export default App
