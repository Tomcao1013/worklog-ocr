import type { ReactNode } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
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
import { AuthProvider, useAuth } from './stores/auth'

function RequireRole({
  role,
  fullHeight = false,
  children,
}: {
  role: UserRole
  fullHeight?: boolean
  children: ReactNode
}) {
  const { user, loading } = useAuth()
  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center gap-2 text-sm text-slate-500">
        <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
        <span>加载中…</span>
      </div>
    )
  }
  if (!user) return <Navigate to="/login" replace />
  if (user.role !== role) {
    return <Navigate to={user.role === 'admin' ? '/admin/submissions' : '/finance/workbench'} replace />
  }
  return <AppShell fullHeight={fullHeight}>{children}</AppShell>
}

function HomeRedirect() {
  const { user, loading } = useAuth()
  if (loading) return null
  if (!user) return <Navigate to="/login" replace />
  return <Navigate to={user.role === 'admin' ? '/admin/submissions' : '/finance/workbench'} replace />
}

export function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <AuthProvider>
          <Routes>
            <Route path="/login" element={<LoginPage />} />

            {/* Finance routes */}
            <Route
              path="/finance/workbench"
              element={
                <RequireRole role="finance">
                  <FinanceWorkbenchPage />
                </RequireRole>
              }
            />
            <Route
              path="/finance/workbench/:id"
              element={
                <RequireRole role="finance" fullHeight>
                  <FinanceWorkbenchPage />
                </RequireRole>
              }
            />
            <Route
              path="/finance/submissions"
              element={
                <RequireRole role="finance">
                  <FinanceSubmissionsPage />
                </RequireRole>
              }
            />

            {/* Admin routes */}
            <Route
              path="/admin/submissions"
              element={
                <RequireRole role="admin">
                  <AdminSubmissionsPage />
                </RequireRole>
              }
            />
            <Route
              path="/admin/submissions/:id"
              element={
                <RequireRole role="admin" fullHeight>
                  <AdminReviewPage />
                </RequireRole>
              }
            />
            <Route
              path="/admin/master-data"
              element={
                <RequireRole role="admin">
                  <AdminMasterDataPage />
                </RequireRole>
              }
            />
            <Route
              path="/admin/users"
              element={
                <RequireRole role="admin">
                  <AdminUsersPage />
                </RequireRole>
              }
            />
            <Route
              path="/admin/settings"
              element={
                <RequireRole role="admin">
                  <AdminSettingsPage />
                </RequireRole>
              }
            />
            <Route
              path="/admin/audit-logs"
              element={
                <RequireRole role="admin">
                  <AdminAuditLogsPage />
                </RequireRole>
              }
            />

            <Route path="/" element={<HomeRedirect />} />

            <Route path="*" element={<HomeRedirect />} />
          </Routes>
        </AuthProvider>
      </ToastProvider>
    </BrowserRouter>
  )
}

export default App
