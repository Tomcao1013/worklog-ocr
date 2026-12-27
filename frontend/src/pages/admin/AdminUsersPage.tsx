import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Pencil, Plus } from 'lucide-react'
import { ApiError } from '../../api/client'
import { adminApi } from '../../api/endpoints'
import type { Role, User } from '../../api/types'
import { AccessCard } from '../../components/admin/AccessCard'
import { PageFrame } from '../../components/layout/PageFrame'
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
    <section className="rounded-md border border-amber-300 bg-amber-50/70 p-3 text-xs leading-5 text-amber-900">
      <h3 className="font-semibold">授予管理员权限</h3>
      <p>财务处理自己的单据。管理员可以：</p>
      <ul className="mb-2 list-disc pl-4">
        <li>查看所有人已提交的工单，不含草稿</li>
        <li>审核单据，决定通过或退回</li>
        <li>维护员工、工价和规格词库</li>
        <li>管理系统账号和系统设置</li>
      </ul>
      <label className="flex cursor-pointer items-center gap-2 border-t border-amber-200 pt-2">
        <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} className="h-4 w-4" />
        我确认授予该账号管理员权限
      </label>
    </section>
  )
}

function SessionWarning() {
  return (
    <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm font-medium text-amber-900">
      此操作将立即使对方当前登录失效，需重新登录
    </p>
  )
}

function PasswordFields({ initial = false }: { initial?: boolean }) {
  const { showToast } = useToast()
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [copying, setCopying] = useState(false)
  const label = initial ? '初始密码' : '新密码'

  const generate = async () => {
    setCopying(true)
    try {
      const value = 'Aa1!' + crypto.randomUUID()
      await navigator.clipboard.writeText(value)
      setPassword(value)
      setConfirmation(value)
      showToast('临时密码已复制，请安全转交并提醒对方尽快修改', 'success')
    } catch {
      showToast('无法生成并复制密码，请手动输入', 'warning')
    } finally {
      setCopying(false)
    }
  }

  return (
    <fieldset className="space-y-3" disabled={copying}>
      <div className="flex items-center justify-between">
        <label htmlFor={`password-${label}`} className="text-xs font-medium text-slate-700">{label} *</label>
        <Button type="button" variant="ghost" size="xs" loading={copying} onClick={generate}>生成并复制临时强密码</Button>
      </div>
      <input id={`password-${label}`} name="password" type="password" autoComplete="new-password"
        value={password} onChange={e => setPassword(e.target.value)} placeholder="至少 6 位"
        minLength={6} required data-autofocus={!initial || undefined}
        className="h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20" />
      <label className="block text-xs font-medium text-slate-700">确认{label} *
        <input name="confirmation" type="password" autoComplete="new-password"
          value={confirmation} onChange={e => setConfirmation(e.target.value)} placeholder={`再次输入${label}`}
          minLength={6} required
          className="mt-1 h-9 w-full rounded-md border border-slate-300 px-3 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20" />
      </label>
    </fieldset>
  )
}

export function AdminUsersPage() {
  const { user: currentUser } = useAuth()
  const { showToast } = useToast()

  const [loading, setLoading] = useState(true)
  const [users, setUsers] = useState<User[]>([])
  const [loadError, setLoadError] = useState('')
  const request = useRef(0)
  const [searchParams, setSearchParams] = useSearchParams()
  const sortParam = searchParams.get('sort')
  const sort = sortParam === 'display_name' || sortParam === 'username' || sortParam === 'last_login_at'
    ? sortParam
    : 'created_at'
  const order = searchParams.get('order') === 'desc' ? 'desc' : 'asc'
  const [search, setSearch] = useState('')
  const [roleFilter, setRoleFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const hasFilters = Boolean(search || roleFilter || statusFilter)
  const resetFilters = () => {
    setSearch('')
    setRoleFilter('')
    setStatusFilter('')
  }
  const sortedUsers = useMemo(() => {
    const query = search.trim().toLowerCase()
    const direction = order === 'asc' ? 1 : -1
    return users.filter(u =>
      (!roleFilter || u.role === roleFilter) &&
      (!statusFilter || u.is_active === (statusFilter === 'active')) &&
      (u.display_name.toLowerCase().includes(query) || u.username.toLowerCase().includes(query)),
    ).sort((a, b) => {
      if (sort === 'display_name' || sort === 'username') {
        return direction * a[sort].localeCompare(b[sort], 'zh-CN')
      }
      const left = a[sort]
      const right = b[sort]
      if (!left) return right ? 1 : 0
      if (!right) return -1
      return direction * (Date.parse(left) - Date.parse(right))
    })
  }, [users, sort, order, search, roleFilter, statusFilter])

  const handleSort = (key: string) => {
    const params = new URLSearchParams(searchParams)
    params.set('sort', key)
    params.set('order', key === sort && order === 'asc' ? 'desc' : 'asc')
    setSearchParams(params)
  }
  const sortProps = { activeSort: sort, order, onSort: handleSort } as const

  // Create modal
  const [createOpen, setCreateOpen] = useState(false)
  const [createdUsername, setCreatedUsername] = useState('')
  const [newUsername, setNewUsername] = useState('')
  const [newDisplayName, setNewDisplayName] = useState('')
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

  // Toggle active modal
  const [toggleTarget, setToggleTarget] = useState<User | null>(null)

  const loadUsers = useCallback(async () => {
    const seq = ++request.current
    setLoading(true)
    setLoadError('')
    try {
      const list = await adminApi.listUsers()
      if (seq === request.current) setUsers(list)
    } catch (err) {
      if (seq === request.current) setLoadError(err instanceof ApiError ? err.message : '加载账号列表失败')
    } finally {
      if (seq === request.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadUsers()
    return () => { request.current++ }
  }, [loadUsers])

  const openCreateModal = () => {
    setNewUsername('')
    setNewDisplayName('')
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

  const confirmedPassword = (form: HTMLFormElement) => {
    const data = new FormData(form)
    const password = data.get('password')
    if (typeof password !== 'string' || password.length < 6) {
      showToast('密码至少 6 位', 'warning')
      return
    }
    if (password !== data.get('confirmation')) {
      showToast('两次输入的密码不一致', 'warning')
      return
    }
    return password
  }

  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const newPassword = confirmedPassword(e.currentTarget)
    if (!newPassword) return
    if (!newUsername.trim() || !newDisplayName.trim()) {
      showToast('请完整填写信息，密码至少 6 位', 'warning')
      return
    }
    if (newRole === 'admin' && !confirmAdminRole) {
      showToast('请先确认授予该账号管理员权限', 'warning')
      return
    }
    setSaving(true)
    try {
      const created = await adminApi.createUser({
        username: newUsername.trim(),
        display_name: newDisplayName.trim(),
        password: newPassword,
        role: newRole,
      })
      setCreatedUsername(created.username)
      setCreateOpen(false)
      setNewUsername('')
      setNewDisplayName('')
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

  const handleResetPassword = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!resetTarget || !currentUser || resetTarget.id === currentUser.id) return
    const resetPassword = confirmedPassword(e.currentTarget)
    if (!resetPassword) return
    setSaving(true)
    try {
      await adminApi.updateUser(resetTarget.id, { password: resetPassword })
      showToast('密码已重置，该用户需重新登录', 'success')
      setResetTarget(null)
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
    <PageFrame variant="list">
      <div className="mb-5 flex items-center justify-between">
        <h1 className="wl-page-title">账号管理</h1>
        <Button size="md" onClick={openCreateModal}>
          <Plus className="h-4 w-4" />
          新建账号
        </Button>
      </div>

      <div className="mb-5 grid items-start gap-5 lg:grid-cols-2">
        <section className="space-y-2 text-slate-700">
          <h2 className="wl-section-title text-slate-900">权限与登录</h2>
          <p>财务只能处理本人的工单。管理员可审核所有已提交的工单，维护基础资料、账号和系统设置。</p>
          <p>更改角色或重置密码会使原有会话立即失效。停用会同时禁止再次登录，历史记录保留。</p>
        </section>
        {createdUsername ? (
        <section className="wl-panel min-w-0 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 role="status" className="break-all text-sm font-semibold text-emerald-900">账号创建成功：{createdUsername}</h2>
            <Button type="button" variant="ghost" onClick={() => setCreatedUsername('')}>关闭提示</Button>
          </div>
          <AccessCard compact key={createdUsername} />
        </section>
        ) : <AccessCard />}
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm text-slate-700">
        <input type="search" aria-label="搜索姓名或账号" placeholder="搜索姓名或账号" value={search}
          onChange={e => setSearch(e.target.value)} className="h-9 min-w-0 rounded-md border border-slate-300 bg-white px-3" />
        <select aria-label="筛选角色" value={roleFilter} onChange={e => setRoleFilter(e.target.value)} className="h-9 rounded-md border border-slate-300 bg-white px-2">
          <option value="">全部角色</option><option value="admin">管理员</option><option value="finance">财务</option>
        </select>
        <select aria-label="筛选状态" value={statusFilter} onChange={e => setStatusFilter(e.target.value)} className="h-9 rounded-md border border-slate-300 bg-white px-2">
          <option value="">全部状态</option><option value="active">启用</option><option value="inactive">停用</option>
        </select>
        {hasFilters && <Button size="md" variant="ghost" onClick={resetFilters}>重置筛选</Button>}
        {!loadError && <span role="status" className="ml-auto text-xs text-slate-600">
          {loading ? (users.length ? '更新中… 暂显示上次结果' : '正在加载账号…') : `共 ${sortedUsers.length} 个账号`}
        </span>}
      </div>

      <div className="overflow-hidden rounded-[10px] border border-wl-border bg-white">
        {loadError ? (
          <EmptyState title={loadError} tone="error" action={<Button variant="outline" onClick={loadUsers}>重试</Button>} />
        ) : loading && !users.length ? (
          <div aria-hidden className="animate-pulse divide-y divide-slate-100">
            <div className="h-10 bg-slate-50" />
            {[1, 2, 3].map(i => <div key={i} className="flex h-12 items-center justify-between px-4">
              <div className="h-3 w-1/4 rounded bg-slate-100" /><div className="h-3 w-1/2 rounded bg-slate-100" />
            </div>)}
          </div>
        ) : sortedUsers.length === 0 ? (
          <EmptyState title={users.length ? '没有符合条件的账号' : '暂无账号'} />
        ) : (
          <div className="overflow-x-auto" aria-busy={loading} inert={loading}>
            <table className="wl-table w-full min-w-[920px] border-collapse text-left">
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
                        {Date.now() - Date.parse(u.last_login_at ?? u.created_at) > 30 * 86400000 && (
                          <div className="mt-1"><Badge tone="slate">超过 30 天未登录</Badge></div>
                        )}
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
                          {isSelf ? (
                            <Button size="xs" variant="ghost" onClick={() => showToast('请点击右上角姓名 → 修改密码，验证当前密码后修改', 'info')}>
                              修改我的密码 ↗
                            </Button>
                          ) : (
                            <Button size="xs" variant="outline" onClick={() => setResetTarget(u)}>重置密码</Button>
                          )}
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
        dismissible={!saving}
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
          <PasswordFields initial />
        </form>
      </Modal>

      {/* Edit modal */}
      <Modal
        open={Boolean(editTarget)}
        dismissible={!saving}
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
            {editRole !== editTarget.role && <SessionWarning />}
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
        dismissible={!saving}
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
          <p className="break-words text-sm text-wl-warning">
            重置 <strong>{resetTarget?.display_name}（{resetTarget?.username}）</strong> 的密码后，旧密码和所有登录会话立即失效，对方需使用新密码登录。
          </p>
          <PasswordFields />
        </form>
      </Modal>

      {/* Toggle active modal */}
      <Modal
        open={Boolean(toggleTarget)}
        dismissible={!saving}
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
          {toggleTarget?.is_active ? '停用后所有会话立即失效，重新启用前无法登录，历史记录保留。' : '启用后将可以登录。'}
        </p>
      </Modal>
    </PageFrame>
  )
}
