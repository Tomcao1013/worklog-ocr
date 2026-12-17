import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Loader2, Plus, Users } from 'lucide-react'
import { ApiError } from '../../api/client'
import { adminApi } from '../../api/endpoints'
import type { User } from '../../api/types'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { useAuth } from '../../stores/auth'
import { formatDateTime } from '../../utils/format'

export function AdminUsersPage() {
  const { user: currentUser } = useAuth()
  const { showToast } = useToast()

  const [loading, setLoading] = useState(true)
  const [users, setUsers] = useState<User[]>([])

  // Create modal
  const [createOpen, setCreateOpen] = useState(false)
  const [newUsername, setNewUsername] = useState('')
  const [newDisplayName, setNewDisplayName] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [saving, setSaving] = useState(false)

  // Reset password modal
  const [resetTarget, setResetTarget] = useState<User | null>(null)
  const [resetPassword, setResetPassword] = useState('')

  // Toggle active modal
  const [toggleTarget, setToggleTarget] = useState<User | null>(null)

  const loadUsers = useCallback(async () => {
    setLoading(true)
    try {
      const list = await adminApi.listUsers()
      setUsers(list)
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '加载账号列表失败', 'error')
    } finally {
      setLoading(false)
    }
  }, [showToast])

  useEffect(() => {
    void loadUsers()
  }, [loadUsers])

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault()
    if (!newUsername.trim() || !newDisplayName.trim() || newPassword.length < 6) {
      showToast('请完整填写信息，密码至少 6 位', 'warning')
      return
    }
    setSaving(true)
    try {
      await adminApi.createUser({
        username: newUsername.trim(),
        display_name: newDisplayName.trim(),
        password: newPassword,
        role: 'finance',
      })
      showToast('财务账号已创建', 'success')
      setCreateOpen(false)
      setNewUsername('')
      setNewDisplayName('')
      setNewPassword('')
      void loadUsers()
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '创建失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleResetPassword = async (e: FormEvent) => {
    e.preventDefault()
    if (!resetTarget) return
    if (resetPassword.length < 6) {
      showToast('新密码至少 6 位', 'warning')
      return
    }
    setSaving(true)
    try {
      await adminApi.updateUser(resetTarget.id, { password: resetPassword })
      showToast(`已重置 ${resetTarget.username} 的密码`, 'success')
      setResetTarget(null)
      setResetPassword('')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '重置密码失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleToggleActive = async () => {
    if (!toggleTarget) return
    setSaving(true)
    try {
      const nextActive = !toggleTarget.is_active
      await adminApi.updateUser(toggleTarget.id, { is_active: nextActive })
      showToast(nextActive ? '账号已启用' : '账号已停用', 'success')
      setToggleTarget(null)
      void loadUsers()
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '操作失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mx-auto max-w-5xl px-6 py-6">
      <div className="mb-5 flex items-center justify-between">
        <h1 className="text-lg font-semibold text-slate-900">财务账号管理</h1>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus className="h-4 w-4" />
          新建财务账号
        </Button>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <span>加载中...</span>
          </div>
        ) : users.length === 0 ? (
          <EmptyState icon={<Users className="h-6 w-6" />} title="暂无账号" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] border-collapse text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                <tr>
                  <th className="px-4 py-3">显示姓名</th>
                  <th className="px-4 py-3">登录账号</th>
                  <th className="px-4 py-3">角色</th>
                  <th className="px-4 py-3">状态</th>
                  <th className="px-4 py-3">创建时间</th>
                  <th className="px-4 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {users.map((u) => {
                  const isSelf = currentUser?.id === u.id
                  return (
                    <tr key={u.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-medium text-slate-900">
                        {u.display_name}
                        {isSelf && <span className="ml-1.5 text-xs font-normal text-slate-400">（当前）</span>}
                      </td>
                      <td className="px-4 py-3 text-slate-700 tabular-nums">{u.username}</td>
                      <td className="px-4 py-3">
                        <Badge tone={u.role === 'admin' ? 'blue' : 'slate'}>
                          {u.role === 'admin' ? '管理员' : '财务'}
                        </Badge>
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone={u.is_active ? 'emerald' : 'slate'}>
                          {u.is_active ? '已启用' : '已停用'}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-500 tabular-nums">
                        {formatDateTime(u.created_at)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              setResetTarget(u)
                              setResetPassword('')
                            }}
                          >
                            重置密码
                          </Button>
                          {!isSelf && (
                            <Button
                              size="xs"
                              variant={u.is_active ? 'danger-outline' : 'outline'}
                              onClick={() => setToggleTarget(u)}
                            >
                              {u.is_active ? '停用' : '启用'}
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Create modal */}
      <Modal
        open={createOpen}
        onClose={() => !saving && setCreateOpen(false)}
        title="新建财务账号"
        footer={
          <>
            <Button variant="outline" onClick={() => setCreateOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button type="submit" form="create-user-form" loading={saving}>
              创建账号
            </Button>
          </>
        }
      >
        <form id="create-user-form" onSubmit={handleCreate} className="space-y-3.5">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">登录账号 *</label>
            <input
              type="text"
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder="字母、数字、下划线（如 finance3）"
              required
              autoFocus
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">显示姓名 *</label>
            <input
              type="text"
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
              placeholder="如 王芳-财务"
              required
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">初始密码 *</label>
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="至少 6 位"
              minLength={6}
              required
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        </form>
      </Modal>

      {/* Reset password modal */}
      <Modal
        open={Boolean(resetTarget)}
        onClose={() => !saving && setResetTarget(null)}
        title="重置密码"
        footer={
          <>
            <Button variant="outline" onClick={() => setResetTarget(null)} disabled={saving}>
              取消
            </Button>
            <Button type="submit" form="reset-pwd-form" loading={saving}>
              确认重置
            </Button>
          </>
        }
      >
        <form id="reset-pwd-form" onSubmit={handleResetPassword} className="space-y-3">
          <p className="text-xs text-slate-600">
            目标账号：<strong className="font-semibold text-slate-900">{resetTarget?.display_name}</strong>（{resetTarget?.username}）
          </p>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">新密码 *</label>
            <input
              type="password"
              value={resetPassword}
              onChange={(e) => setResetPassword(e.target.value)}
              placeholder="至少 6 位"
              minLength={6}
              required
              autoFocus
              className="h-9 w-full rounded-lg border border-slate-300 px-3 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        </form>
      </Modal>

      {/* Toggle active modal */}
      <Modal
        open={Boolean(toggleTarget)}
        onClose={() => !saving && setToggleTarget(null)}
        title={toggleTarget?.is_active ? '确认停用账号' : '确认启用账号'}
        footer={
          <>
            <Button variant="outline" onClick={() => setToggleTarget(null)} disabled={saving}>
              取消
            </Button>
            <Button
              variant={toggleTarget?.is_active ? 'danger' : 'emerald'}
              onClick={handleToggleActive}
              loading={saving}
            >
              {toggleTarget?.is_active ? '确认停用' : '确认启用'}
            </Button>
          </>
        }
      >
        <p className="text-sm leading-relaxed text-slate-600">
          确定{toggleTarget?.is_active ? '停用' : '启用'}账号{' '}
          <strong className="font-semibold text-slate-900">{toggleTarget?.display_name}</strong>（{toggleTarget?.username}）吗？
          {toggleTarget?.is_active && ' 停用后该账号将无法继续登录。'}
        </p>
      </Modal>
    </div>
  )
}
