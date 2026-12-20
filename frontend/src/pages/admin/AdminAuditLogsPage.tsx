import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  FileJson,
  Loader2,
  RotateCcw,
  Search,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { adminApi, type AuditLogFilterParams } from '../../api/endpoints'
import type { AuditLogOut, User } from '../../api/types'
import { Badge, type BadgeTone } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { EMPTY, formatDateTimeFull, formatNumber } from '../../utils/format'

const PAGE_SIZE = 20

interface FilterFormState {
  action: string
  resource_type: string
  actor_id: string
  date_from: string
  date_to: string
}

const EMPTY_FILTERS: FilterFormState = {
  action: '',
  resource_type: '',
  actor_id: '',
  date_from: '',
  date_to: '',
}

const RESOURCE_TYPE_LABELS: Record<string, string> = {
  user: '用户',
  app_setting: '系统配置',
  submission: '工资单',
  submission_image: '单据图片',
  employee: '员工',
  piece_rate: '工价',
  vocabulary: '规格词库',
  spec_vocabulary: '规格词库（历史）',
}

const COMMON_ACTION_SUGGESTIONS: Array<{ value: string; label: string }> = [
  { value: 'auth.login', label: '登录' },
  { value: 'auth.change_password', label: '修改密码' },
  { value: 'settings.update', label: '更新系统配置' },
  { value: 'submission.approve', label: '复核通过' },
  { value: 'submission.reject', label: '复核退回' },
  { value: 'submission.reopen', label: '撤销重开' },
  { value: 'ocr.reprocess', label: '重新识别' },
  { value: 'export.submission', label: '导出工资单' },
  { value: 'user.create', label: '创建用户' },
  { value: 'user.update', label: '更新用户' },
  { value: 'master.employee.create', label: '新增员工' },
  { value: 'master.employee.update', label: '更新员工' },
  { value: 'master.employee.disable', label: '停用员工' },
  { value: 'master.employee.delete', label: '删除员工' },
  { value: 'master.employee.import', label: '导入员工' },
  { value: 'master.employee.export', label: '导出员工' },
  { value: 'master.piece_rate.create', label: '新增工价' },
  { value: 'master.piece_rate.update', label: '更新工价' },
  { value: 'master.piece_rate.disable', label: '停用工价' },
  { value: 'master.piece_rate.delete', label: '删除工价' },
  { value: 'master.piece_rate.import', label: '导入工价' },
  { value: 'master.piece_rate.export', label: '导出工价' },
  { value: 'master.vocabulary.create', label: '新增规格词条' },
  { value: 'master.vocabulary.update', label: '更新规格词条' },
  { value: 'master.vocabulary.disable', label: '停用规格词条' },
  { value: 'master.vocabulary.delete', label: '删除规格词条' },
  { value: 'master.vocabulary.import', label: '导入规格词库' },
  { value: 'master.vocabulary.export', label: '导出规格词库' },
]

const ACTION_LABELS = new Map(COMMON_ACTION_SUGGESTIONS.map(({ value, label }) => [value, label]))

function actionBadgeTone(action: string): BadgeTone {
  if (action.includes('reject') || action.includes('delete') || action.includes('disable')) {
    return 'rose'
  }
  if (action.includes('approve') || action.includes('create')) {
    return 'emerald'
  }
  if (action.includes('reopen') || action.includes('update') || action.startsWith('settings.')) {
    return 'amber'
  }
  if (action.startsWith('auth.') || action.includes('export') || action.includes('import')) {
    return 'blue'
  }
  return 'slate'
}

function formatDiffJson(diff: unknown): string {
  try {
    return JSON.stringify(diff, null, 2)
  } catch {
    return String(diff)
  }
}

export function AdminAuditLogsPage() {
  const { showToast } = useToast()

  const [users, setUsers] = useState<User[]>([])
  const [formFilters, setFormFilters] = useState<FilterFormState>(EMPTY_FILTERS)
  const [appliedFilters, setAppliedFilters] = useState<FilterFormState>(EMPTY_FILTERS)
  const [page, setPage] = useState(1)

  const [loading, setLoading] = useState(true)
  const [logs, setLogs] = useState<AuditLogOut[]>([])
  const [total, setTotal] = useState(0)

  const [selectedLog, setSelectedLog] = useState<AuditLogOut | null>(null)
  const reqSeq = useRef(0)

  useEffect(() => {
    let active = true
    adminApi
      .listUsers()
      .then((list) => {
        if (active) setUsers(list)
      })
      .catch(() => {
        // Non-blocking: actor dropdown simply stays at "全部操作人"
      })
    return () => {
      active = false
    }
  }, [])

  const loadLogs = useCallback(
    async (filters: FilterFormState, targetPage: number) => {
      const seq = ++reqSeq.current
      setLoading(true)
      try {
        const params: AuditLogFilterParams = {
          page: targetPage,
          page_size: PAGE_SIZE,
        }
        if (filters.action) params.action = filters.action
        if (filters.resource_type) params.resource_type = filters.resource_type
        if (filters.actor_id) params.actor_id = Number(filters.actor_id)
        if (filters.date_from) params.date_from = filters.date_from
        if (filters.date_to) params.date_to = filters.date_to
        if (filters.date_from || filters.date_to) {
          params.tz_offset_minutes = -new Date().getTimezoneOffset()
        }

        const res = await adminApi.listAuditLogs(params)
        if (seq !== reqSeq.current) return
        setLogs(res.items)
        setTotal(res.total)
      } catch (err) {
        if (seq !== reqSeq.current) return
        showToast(err instanceof ApiError ? err.message : '加载审计日志失败', 'error')
      } finally {
        if (seq === reqSeq.current) setLoading(false)
      }
    },
    [showToast],
  )

  useEffect(() => {
    void loadLogs(appliedFilters, page)
    return () => {
      reqSeq.current++
    }
  }, [appliedFilters, page, loadLogs])

  const handleSearch = (e: FormEvent) => {
    e.preventDefault()
    if (formFilters.date_from && formFilters.date_to && formFilters.date_from > formFilters.date_to) {
      showToast('开始日期不能晚于结束日期', 'warning')
      return
    }
    setPage(1)
    setAppliedFilters({ ...formFilters })
  }

  const handleReset = () => {
    setFormFilters({ ...EMPTY_FILTERS })
    setAppliedFilters({ ...EMPTY_FILTERS })
    setPage(1)
  }

  const handleCopyDiff = async () => {
    if (!selectedLog || selectedLog.diff == null) return
    try {
      await navigator.clipboard.writeText(formatDiffJson(selectedLog.diff))
      showToast('已复制变更详情', 'success')
    } catch {
      showToast('复制失败，请手动选择文本复制', 'warning')
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  return (
    <div className="mx-auto max-w-6xl px-6 py-6">
      <h1 className="mb-5 text-lg font-semibold text-slate-900">操作日志</h1>

      {/* Filter Bar */}
      <form
        onSubmit={handleSearch}
        className="mb-5 rounded-lg border border-slate-200 bg-white p-4"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div>
            <label htmlFor="audit-action" className="mb-1 block text-xs font-medium text-slate-600">操作类型</label>
            <select
              id="audit-action"
              value={formFilters.action}
              onChange={(e) => setFormFilters((prev) => ({ ...prev, action: e.target.value }))}
              className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            >
              <option value="">全部操作</option>
              {COMMON_ACTION_SUGGESTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="audit-resource" className="mb-1 block text-xs font-medium text-slate-600">资源类型</label>
            <select
              id="audit-resource"
              value={formFilters.resource_type}
              onChange={(e) =>
                setFormFilters((prev) => ({ ...prev, resource_type: e.target.value }))
              }
              className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            >
              <option value="">全部资源</option>
              {Object.entries(RESOURCE_TYPE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="audit-actor" className="mb-1 block text-xs font-medium text-slate-600">操作人</label>
            <select
              id="audit-actor"
              value={formFilters.actor_id}
              onChange={(e) => setFormFilters((prev) => ({ ...prev, actor_id: e.target.value }))}
              className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            >
              <option value="">全部操作人</option>
              {users.map((u) => (
                <option key={u.id} value={String(u.id)}>
                  {u.display_name} ({u.username})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="audit-from" className="mb-1 block text-xs font-medium text-slate-600">开始日期</label>
            <input
              id="audit-from"
              type="date"
              value={formFilters.date_from}
              onChange={(e) => setFormFilters((prev) => ({ ...prev, date_from: e.target.value }))}
              className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 tabular-nums focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>

          <div>
            <label htmlFor="audit-to" className="mb-1 block text-xs font-medium text-slate-600">结束日期</label>
            <input
              id="audit-to"
              type="date"
              value={formFilters.date_to}
              onChange={(e) => setFormFilters((prev) => ({ ...prev, date_to: e.target.value }))}
              className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 tabular-nums focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        </div>

        <div className="mt-3 flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
          <Button type="button" variant="outline" onClick={handleReset} disabled={loading}>
            <RotateCcw className="h-3.5 w-3.5" />
            重置
          </Button>
          <Button type="submit" loading={loading}>
            <Search className="h-3.5 w-3.5" />
            查询
          </Button>
        </div>
      </form>

      {/* Table Card */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <span>加载中…</span>
          </div>
        ) : logs.length === 0 ? (
          <EmptyState title="没有符合条件的操作日志" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px] border-collapse text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                <tr>
                  <th className="px-4 py-3 whitespace-nowrap">时间</th>
                  <th className="px-4 py-3 whitespace-nowrap">操作人</th>
                  <th className="px-4 py-3 whitespace-nowrap">操作类型</th>
                  <th className="px-4 py-3 whitespace-nowrap">资源</th>
                  <th className="px-4 py-3">摘要</th>
                  <th className="px-4 py-3 whitespace-nowrap">IP</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">详情</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {logs.map((log) => {
                  const resourceLabel = RESOURCE_TYPE_LABELS[log.resource_type] ?? log.resource_type
                  return (
                    <tr key={log.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                        {formatDateTimeFull(log.created_at)}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="font-medium text-slate-900">
                          {log.actor_name || log.actor_username || '系统'}
                        </div>
                        {log.actor_name && log.actor_username && (
                          <div className="text-[11px] text-slate-400">@{log.actor_username}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <Badge tone={actionBadgeTone(log.action)}>
                          {ACTION_LABELS.get(log.action) ?? log.action}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 text-xs">
                          <span className="font-medium text-slate-700">{resourceLabel}</span>
                          {log.resource_id && (
                            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono tabular-nums text-[11px] text-slate-600">
                              {log.resource_id}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="max-w-md px-4 py-3 text-slate-700">
                        <p className="line-clamp-2 break-words text-xs leading-relaxed">
                          {log.summary}
                        </p>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-500 whitespace-nowrap">
                        {log.ip_address || <span className="text-slate-300">{EMPTY}</span>}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        {log.diff != null ? (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => setSelectedLog(log)}
                          >
                            <FileJson className="h-3.5 w-3.5" />
                            查看变更
                          </Button>
                        ) : (
                          <span className="text-xs text-slate-300">{EMPTY}</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/60 px-4 py-3 text-xs text-slate-600">
          <div className="tabular-nums">
            共 <strong className="text-slate-900">{formatNumber(total)}</strong> 条记录，第{' '}
            <strong className="text-slate-900">{formatNumber(page)}</strong> / {formatNumber(totalPages)} 页
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={loading || page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              上一页
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={loading || page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              下一页
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>

      {/* Diff Modal */}
      <Modal
        open={selectedLog !== null}
        onClose={() => setSelectedLog(null)}
        title="变更详情"
        maxWidthClass="max-w-2xl"
        footer={
          <>
            <Button variant="outline" onClick={() => void handleCopyDiff()}>
              <Copy className="h-3.5 w-3.5" />
              复制变更详情
            </Button>
            <Button variant="primary" onClick={() => setSelectedLog(null)}>
              关闭
            </Button>
          </>
        }
      >
        {selectedLog && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs sm:grid-cols-3">
              <div>
                <span className="text-slate-400">时间</span>
                <p className="mt-0.5 font-medium text-slate-800 tabular-nums">
                  {formatDateTimeFull(selectedLog.created_at)}
                </p>
              </div>
              <div>
                <span className="text-slate-400">操作人</span>
                <p className="mt-0.5 font-medium text-slate-800">
                  {selectedLog.actor_name || selectedLog.actor_username || '系统'}
                </p>
              </div>
              <div>
                <span className="text-slate-400">操作类型</span>
                <p className="mt-0.5 font-medium text-slate-800">
                  {ACTION_LABELS.get(selectedLog.action) ?? selectedLog.action}
                </p>
              </div>
              <div className="col-span-2 sm:col-span-3">
                <span className="text-slate-400">摘要</span>
                <p className="mt-0.5 text-slate-700">{selectedLog.summary}</p>
              </div>
            </div>

            <pre className="max-h-[55vh] overflow-auto rounded-lg border border-slate-200 bg-slate-900 p-4 font-mono text-xs leading-relaxed text-slate-100">
              {formatDiffJson(selectedLog.diff)}
            </pre>
          </div>
        )}
      </Modal>
    </div>
  )
}
