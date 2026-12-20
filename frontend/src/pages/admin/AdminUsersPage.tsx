import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Loader2, Pencil, Plus } from 'lucide-react'
import { ApiError } from '../../api/client'
import { adminApi } from '../../api/endpoints'
import type { Role, User } from '../../api/types'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { SortableTh } from '../../components/ui/SortableTh'
import { useToast } from '../../components/ui/Toast'
import { useAuth } from '../../stores/auth'
import { formatDateTime } from '../../utils/format'

function AdminRoleConfirmation({ checked, onChange }: {
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900 cursor-pointer">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 rounded-md border-amber-300 text-blue-600 focus:ring-blue-500"
      />
      <span>我确认授予该账号管理员权限</span>
    </label>
  )
}

export function AdminUsersPage() {
  const { user: currentUser } = useAuth()
  const { showToast } = useToast()

  const [loading, setLoading] = useState(true)
  const [users, setUsers] = useState<User[]>([])
  const [searchParams, setSearchParams] = useSearchParams()
  const sortParam = searchParams.get('sort')
  const sort = sortParam === 'display_name' || sortParam === 'username' || sortParam === 'last_login_at'
    ? sortParam
    : 'created_at'
  const order = searchParams.get('order') === 'desc' ? 'desc' : 'asc'
  const sortedUsers = useMemo(() => {
    const direction = order === 'asc' ? 1 : -1
    return [...users].sort((a, b) => {
      if (sort === 'display_name' || sort === 'username') {
        return direction * a[sort].localeCompare(b[sort], 'zh-CN')
      }
      const left = a[sort]
      const right = b[sort]
      if (!left) return right ? 1 : 0
      if (!right) return -1
      return direction * (Date.parse(left) - Date.parse(right))
    })
  }, [users, sort, order])

  const handleSort = (key: string) => {
    const params = new URLSearchParams(searchParams)
    params.set('sort', key)
    params.set('order', key === sort && order === 'asc' ? 'desc' : 'asc')
    setSearchParams(params)
  }
  const sortProps = { activeSort: sort, order, onSort: handleSort } as const

  // Create modal
  const [createOpen, setCreateOpen] = useState(false)
  const [newUsername, setNewUsername] = useState('')
  const [newDisplayName, setNewDisplayName] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newRole, setNewRole] = useState<Role>('finance')
  const [confirmAdminRole, setConfirmAdminRole] = useState(false)
  const [saving, setSaving] = useState(false)

  // Edit modal
  const [editTarget, setEditTarget] = useState<User | null>(null)
  const [editDisplayName, setEditDisplayName] = useState('')
  const [editRole, setEditRole] = useState<Role>('finance')
  const [confirmEditAdmin, setConfirmEditAdmin] = useState(false)
  const promotingAdmin = editRole === 'admin' && editTarget?.role !== 'admin'

  // Reset password modal
  const [resetTarget, setResetTarget] = useState<User | null>(null)
  const [resetPassword, setResetPassword] = useState('')
  const [resetPasswordConfirm, setResetPasswordConfirm] = useState('')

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

  const openCreateModal = () => {
    setNewUsername('')
    setNewDisplayName('')
    setNewPassword('')
    setNewRole('finance')
    setConfirmAdminRole(false)
    setCreateOpen(true)
  }

  const openEditModal = (u: User) => {
    setEditTarget(u)
    setEditDisplayName(u.display_name)
    setEditRole(u.role)
    setConfirmEditAdmin(false)
  }

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault()
    if (!newUsername.trim() || !newDisplayName.trim() || newPassword.length < 6) {
      showToast('请完整填写信息，密码至少 6 位', 'warning')
      return
    }
    if (newRole === 'admin' && !confirmAdminRole) {
      showToast('请先确认授予该账号管理员权限', 'warning')
      return
    }
    setSaving(true)
    try {
      await adminApi.createUser({
        username: newUsername.trim(),
        display_name: newDisplayName.trim(),
        password: newPassword,
        role: newRole,
      })
      showToast(newRole === 'admin' ? '管理员账号已创建' : '财务账号已创建', 'success')
      setCreateOpen(false)
      setNewUsername('')
      setNewDisplayName('')
      setNewPassword('')
      setNewRole('finance')
      setConfirmAdminRole(false)
      void loadUsers()
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '创建失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleEdit = async (e: FormEvent) => {
    e.preventDefault()
    if (!editTarget) return
    if (promotingAdmin && !confirmEditAdmin) {
      showToast('请先确认授予该账号管理员权限', 'warning')
      return
    }
    if (!editDisplayName.trim()) {
      showToast('显示姓名不能为空', 'warning')
      return
    }
    const isEditingSelf = currentUser?.id === editTarget.id
    setSaving(true)
    try {
      await adminApi.updateUser(editTarget.id, {
        display_name: editDisplayName.trim(),
        ...(isEditingSelf ? {} : { role: editRole }),
      })
      showToast('账号信息已更新', 'success')
      setEditTarget(null)
      void loadUsers()
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '更新失败', 'error')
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
    if (resetPassword !== resetPasswordConfirm) {
      showToast('两次输入的新密码不一致', 'warning')
      return
    }
    setSaving(true)
    try {
      await adminApi.updateUser(resetTarget.id, { password: resetPassword })
      showToast('密码已重置，该用户需重新登录', 'success')
      setResetTarget(null)
      setResetPassword('')
      setResetPasswordConfirm('')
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
        <h1 className="text-lg font-semibold text-slate-900">账号管理</h1>
        <Button onClick={openCreateModal}>
          <Plus className="h-4 w-4" />
          新建账号
        </Button>
      </div>

      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <span>加载中…</span>
          </div>
        ) : users.length === 0 ? (
          <EmptyState title="暂无账号" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                <tr>
                  <SortableTh label="显示姓名" sortKey="display_name" {...sortProps} />
                  <SortableTh label="登录账号" sortKey="username" {...sortProps} />
                  <th className="px-4 py-3">角色</th>
                  <th className="px-4 py-3">状态</th>
                  <SortableTh label="最后登录" sortKey="last_login_at" {...sortProps} />
                  <SortableTh label="创建时间" sortKey="created_at" {...sortProps} />
                  <th className="px-4 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sortedUsers.map((u) => {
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
                        {u.last_login_at ? formatDateTime(u.last_login_at) : '从未登录'}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-500 tabular-nums">
                        {formatDateTime(u.created_at)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <Button size="xs" variant="outline" onClick={() => openEditModal(u)}>
                            <Pencil className="h-3 w-3" />
                            编辑
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              setResetTarget(u)
                              setResetPassword('')
                              setResetPasswordConfirm('')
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
        title="新建账号"
        footer={
          <>
            <Button variant="outline" onClick={() => setCreateOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button
              type="submit"
              form="create-user-form"
              loading={saving}
              disabled={newRole === 'admin' && !confirmAdminRole}
            >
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
              data-autofocus
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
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
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">角色 *</label>
            <select
              value={newRole}
              onChange={(e) => {
                const role = e.target.value as Role
                setNewRole(role)
                if (role !== 'admin') setConfirmAdminRole(false)
              }}
              className="h-9 w-full rounded-md border border-slate-300 bg-white px-2.5 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            >
              <option value="finance">财务</option>
              <option value="admin">管理员</option>
            </select>
          </div>
          {newRole === 'admin' && (
            <AdminRoleConfirmation checked={confirmAdminRole} onChange={setConfirmAdminRole} />
          )}
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">初始密码 *</label>
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="至少 6 位"
              minLength={6}
              required
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        </form>
      </Modal>

      {/* Edit modal */}
      <Modal
        open={Boolean(editTarget)}
        onClose={() => !saving && setEditTarget(null)}
        title="编辑账号"
        footer={
          <>
            <Button variant="outline" onClick={() => setEditTarget(null)} disabled={saving}>
              取消
            </Button>
            <Button
              type="submit"
              form="edit-user-form"
              loading={saving}
              disabled={promotingAdmin && !confirmEditAdmin}
            >
              保存
            </Button>
          </>
        }
      >
        {editTarget && (
          <form id="edit-user-form" onSubmit={handleEdit} className="space-y-3.5">
            <p className="text-xs text-slate-600">
              登录账号：<strong className="font-semibold text-slate-900 tabular-nums">{editTarget.username}</strong>
            </p>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">显示姓名 *</label>
              <input
                type="text"
                value={editDisplayName}
                onChange={(e) => setEditDisplayName(e.target.value)}
                required
                data-autofocus
                className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">角色 *</label>
              <select
                value={editRole}
                disabled={editTarget.id === currentUser?.id}
                onChange={(e) => {
                  setEditRole(e.target.value as Role)
                  setConfirmEditAdmin(false)
                }}
                className="h-9 w-full rounded-md border border-slate-300 bg-white px-2.5 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500"
              >
                <option value="finance">财务</option>
                <option value="admin">管理员</option>
              </select>
              {editTarget.id === currentUser?.id && (
                <p className="mt-1 text-xs text-slate-500">不能修改自己的角色</p>
              )}
            </div>
            {promotingAdmin && (
              <AdminRoleConfirmation checked={confirmEditAdmin} onChange={setConfirmEditAdmin} />
            )}
          </form>
        )}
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
              data-autofocus
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">确认新密码 *</label>
            <input
              type="password"
              value={resetPasswordConfirm}
              onChange={(e) => setResetPasswordConfirm(e.target.value)}
              placeholder="再次输入新密码"
              minLength={6}
              required
              className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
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
          <strong className="font-semibold text-slate-900">{toggleTarget?.display_name}</strong>（{toggleTarget?.username}）
          {toggleTarget?.is_active ? '停用后将无法登录。' : '启用后将可以登录。'}
        </p>
      </Modal>
    </div>
  )
}
