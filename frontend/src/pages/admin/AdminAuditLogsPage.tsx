import { Link, useSearchParams } from 'react-router-dom'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  FileJson,
  RotateCcw,
  Search,
} from 'lucide-react'
import { ApiError, displaySystemText } from '../../api/client'
import { adminApi, type AuditLogFilterParams } from '../../api/endpoints'
import type { AuditLogOut, User } from '../../api/types'
import { PageFrame } from '../../components/layout/PageFrame'
import { SortableTh } from '../../components/ui/SortableTh'
import { Badge, type BadgeTone } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { EMPTY, formatDateTimeFull, formatNumber, STATUS_META } from '../../utils/format'

const PAGE_SIZE = 20

function readFilters(params: URLSearchParams) {
  return {
    q: params.get('q') ?? '', action: params.get('action') ?? '',
    resource_type: params.get('resource_type') ?? '', resource_id: params.get('resource_id') ?? '',
    actor: params.get('actor') ?? params.get('actor_id') ?? '',
    date_from: params.get('date_from') ?? '', date_to: params.get('date_to') ?? '',
  }
}
type FilterFormState = ReturnType<typeof readFilters>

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
  { value: 'submission.upload', label: '上传工资单' },
  { value: 'submission.submit', label: '提交审核' },
  { value: 'submission.resubmit', label: '修改重提' },
  { value: 'submission.approve', label: '审核通过' },
  { value: 'submission.reject', label: '退回修改' },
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

const fields: Record<string, string> = {
  status: '状态', comment: '审核意见', reason: '原因', version: '版本', snapshot: '审核快照',
  risk_acknowledgements: '风险确认', submission_id: '单据 ID', submission_no: '单号', image_id: '图片 ID',
  username: '用户名', display_name: '显示名称', role: '角色', is_active: '是否启用', password_reset: '重置密码',
  changed_fields: '变更字段', staff_code: '工号', emp_code: '工号', staff_name: '员工姓名', name: '姓名',
  workshop: '车间', product_spec: '产品规格', process_type: '工序', quantity: '数量', unit: '单位',
  unit_price: '单价', amount: '金额', total_amount: '总金额', record_count: '记录数', format: '导出格式',
  include_non_approved: '包含未通过单据', 'ocr.api_key': '识别密钥', 'ocr.model': '识别模型',
  'ocr.provider': '识别服务', 'validation.ocr_low_confidence_threshold': '识别结果不确定的判定阈值',
  'validation.workload_high_warning_threshold': '高工作量阈值', 'reconcile.max_reasonable_price': '合理最高单价',
}
const labels = new Map(Object.entries(STATUS_META).map(([key, meta]) => [key, meta.label]))
for (const [key, label] of Object.entries({ admin: '管理员', finance: '财务', updated: '已更新', cleared: '已清除', reset_to_default: '恢复默认', mock: '模拟', vision_api: '视觉模型接口' })) labels.set(key, label)

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function businessValue(key: string, value: unknown): string {
  if (value == null) return EMPTY
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (Array.isArray(value)) return value.map(v => businessValue(key, v)).join('、') || EMPTY
  if (isObject(value)) {
    if (typeof value.action === 'string') return labels.get(value.action) ?? value.action
    return Object.entries(value).map(([k, v]) => `${fields[k] ?? k}：${businessValue(k, v)}`).join('；')
  }
  if (key === 'changed_fields') return fields[String(value)] ?? String(value)
  if (['status', 'role', 'ocr.provider'].includes(key)) return labels.get(String(value)) ?? String(value)
  return String(value) || '空'
}

export function auditDiffRows(diff: unknown) {
  const rows: { field: string; before: string; after: string }[] = []
  const add = (key: string, before: unknown, after: unknown) => rows.push({
    field: fields[key] ?? key, before: businessValue(key, before), after: businessValue(key, after),
  })
  const data = isObject(diff) ? diff : { 详情: diff }
  const { from, to, before, after, ...rest } = data
  if ('from' in data || 'to' in data) add('status', from, to)
  if (isObject(before) || isObject(after)) {
    const a = isObject(before) ? before : {}
    const b = isObject(after) ? after : {}
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) add(key, a[key], b[key])
  } else if ('before' in data || 'after' in data) add('变更', before, after)
  for (const [key, value] of Object.entries(rest)) {
    if (isObject(value) && ('from' in value || 'to' in value)) add(key, value.from, value.to)
    else if (isObject(value) && ('before' in value || 'after' in value)) add(key, value.before, value.after)
    else if (isObject(value) && ('old' in value || 'new' in value)) add(key, value.old, value.new)
    else add(key, undefined, value)
  }
  return rows
}

function actorName(log: AuditLogOut) {
  return log.actor_name_snapshot || log.actor_name || log.actor_username || '系统'
}

function Story({ id }: { id: string }) {
  const [events, setEvents] = useState<AuditLogOut[] | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    async function load() {
      const all: AuditLogOut[] = []
      for (let page = 1; active; page++) {
        const result = await adminApi.listAuditLogs({ resource_type: 'submission', resource_id: id, order: 'asc', page, page_size: 100 })
        all.push(...result.items)
        if (all.length >= result.total) break
        if (!result.items.length) throw new Error('故事线不完整')
      }
      if (active) setEvents(all)
    }
    void load().catch(err => { if (active) setError(err instanceof ApiError ? err.message : '故事线加载失败') })
    return () => { active = false }
  }, [id, attempt])
  if (error) return <EmptyState title={error} action={<Button onClick={() => { setError(''); setAttempt(attempt + 1) }}>重试</Button>} />
  if (!events) return <p>加载中…</p>
  if (!events.length) return <p>暂无审计记录</p>
  return <ol>{events.map(log => <li key={log.id} className="border-l-2 border-blue-200 pb-4 pl-4">
    <div className="text-xs text-slate-500">{formatDateTimeFull(log.created_at)} · {actorName(log)}</div>
    <strong>{ACTION_LABELS.get(log.action) ?? log.action}</strong> {displaySystemText(log.summary)}
  </li>)}</ol>
}

export function AdminAuditLogsPage() {
  const { showToast } = useToast()

  const [users, setUsers] = useState<User[]>([])
  const [params, setParams] = useSearchParams()
  const appliedFilters = useMemo(() => readFilters(params), [params])
  const [formFilters, setFormFilters] = useState(appliedFilters)
  useEffect(() => setFormFilters(appliedFilters), [appliedFilters])
  const page = Math.max(1, Number.parseInt(params.get('page') ?? '', 10) || 1)
  const [error, setError] = useState('')
  const order = params.get('order') === 'asc' ? 'asc' : 'desc'
  const hasFilters = Object.values(appliedFilters).some(Boolean)
  const extras = [
    formFilters.actor && `操作者：${users.find(u => String(u.id) === formFilters.actor)?.display_name ?? formFilters.actor}`,
    formFilters.resource_type && `对象：${RESOURCE_TYPE_LABELS[formFilters.resource_type] ?? formFilters.resource_type}`,
    formFilters.resource_id && `ID：${formFilters.resource_id}`,
  ].filter(Boolean)
  const [storyId, setStoryId] = useState('')

  const [loading, setLoading] = useState(true)
  const [logs, setLogs] = useState<AuditLogOut[]>([])
  const [total, setTotal] = useState(0)

  const [selectedLog, setSelectedLog] = useState<AuditLogOut | null>(null)
  const reqSeq = useRef(0)
  const [copiedId, setCopiedId] = useState<number | null>(null)
  useEffect(() => {
    if (copiedId === null) return
    const timer = window.setTimeout(() => setCopiedId(null), 2000)
    return () => window.clearTimeout(timer)
  }, [copiedId])

  useEffect(() => {
    let active = true
    adminApi
      .listUsers()
      .then((list) => {
        if (active) setUsers(list)
      })
      .catch(() => {
        if (active) showToast('操作者列表加载失败，仍可按姓名搜索', 'warning')
      })
    return () => {
      active = false
    }
  }, [showToast])

  const loadLogs = useCallback(
    async (filters: FilterFormState, targetPage: number) => {
      const seq = ++reqSeq.current
      setLoading(true)
      setError('')
      try {
        const params: AuditLogFilterParams = {
          order,
          page: targetPage,
          page_size: PAGE_SIZE,
        }
        if (filters.action) params.action = filters.action
        if (filters.resource_type) params.resource_type = filters.resource_type
        if (filters.q) params.q = filters.q
        if (filters.resource_id) params.resource_id = filters.resource_id
        if (filters.actor) params.actor_id = filters.actor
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
        setLogs([])
        setTotal(0)
        setError(err instanceof ApiError ? err.message : '加载审计日志失败')
      } finally {
        if (seq === reqSeq.current) setLoading(false)
      }
    },
    [order],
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
    const next = new URLSearchParams()
    if (order === 'asc') next.set('order', order)
    for (const [key, value] of Object.entries(formFilters)) if (value.trim()) next.set(key, value.trim())
    if (next.toString() === params.toString()) void loadLogs(appliedFilters, page)
    else setParams(next)
  }

  const handleReset = () => {
    setFormFilters(readFilters(new URLSearchParams()))
    setParams({})
  }

  const handleCopyDiff = async () => {
    if (!selectedLog || selectedLog.diff == null) return
    try {
      await navigator.clipboard.writeText(formatDiffJson(selectedLog.diff))
      setCopiedId(selectedLog.id)
    } catch {
      showToast('复制失败，请手动选择文本复制', 'warning')
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  return (
    <PageFrame variant="list">
      <h1 className="wl-page-title mb-5">操作日志</h1>

      {/* Filter Bar */}
      <form
        onSubmit={handleSearch}
        className="wl-panel mb-5"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <label className="text-xs font-medium text-slate-600 sm:col-span-2">单号 / 工号 / 资源 ID / 关键字
            <input type="search" value={formFilters.q} onChange={e => setFormFilters({ ...formFilters, q: e.target.value })}
              className="mt-1 block h-9 w-full rounded-md border border-slate-300 px-3 text-sm" />
          </label>
          <label className="text-xs font-medium text-slate-600">开始日期
            <input type="date" value={formFilters.date_from} onChange={e => setFormFilters({ ...formFilters, date_from: e.target.value })}
              className="mt-1 block h-9 w-full rounded-md border border-slate-300 px-3 text-sm" />
          </label>
          <label className="text-xs font-medium text-slate-600">结束日期
            <input type="date" value={formFilters.date_to} onChange={e => setFormFilters({ ...formFilters, date_to: e.target.value })}
              className="mt-1 block h-9 w-full rounded-md border border-slate-300 px-3 text-sm" />
          </label>
          <div>
            <label htmlFor="audit-action" className="mb-1 block text-xs font-medium text-slate-600">操作类型</label>
            <select
              id="audit-action"
              value={formFilters.action}
              onChange={(e) => setFormFilters((prev) => ({ ...prev, action: e.target.value }))}
              className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            >
              <option value="">全部操作</option>
              {formFilters.action && !ACTION_LABELS.has(formFilters.action) && <option value={formFilters.action}>{formFilters.action}</option>}
              {COMMON_ACTION_SUGGESTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>

        </div>
        <div className="mt-3 flex flex-wrap items-start gap-3">
          <details className="min-w-0 flex-auto">
            <summary className="cursor-pointer break-all py-2 text-slate-700">
              更多筛选{extras.length ? ` · ${extras.join(' · ')}` : '（对象、操作者）'}
            </summary>
            <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor="audit-resource" className="mb-1 block text-xs font-medium text-slate-600">对象类型</label>
            <select
              id="audit-resource"
              value={formFilters.resource_type}
              onChange={(e) =>
                setFormFilters((prev) => ({ ...prev, resource_type: e.target.value }))
              }
              className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            >
              <option value="">全部资源</option>
              {formFilters.resource_type && !Object.keys(RESOURCE_TYPE_LABELS).includes(formFilters.resource_type) && <option value={formFilters.resource_type}>{formFilters.resource_type}</option>}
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
              value={formFilters.actor}
              onChange={(e) => setFormFilters((prev) => ({ ...prev, actor: e.target.value }))}
              className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
            >
              <option value="">全部操作人</option>
              {formFilters.actor && !users.some(u => String(u.id) === formFilters.actor) && <option value={formFilters.actor}>ID {formFilters.actor}</option>}
              {users.map((u) => (
                <option key={u.id} value={String(u.id)}>
                  {u.display_name} ({u.username})
                </option>
              ))}
            </select>
          </div>

              <label className="text-xs font-medium text-slate-600">对象 ID（精确）
                <input value={formFilters.resource_id} onChange={e => setFormFilters({ ...formFilters, resource_id: e.target.value })}
                  className="mt-1 block h-9 w-full rounded-md border border-slate-300 px-3 text-sm" />
              </label>
            </div>
          </details>
          <Button type="button" size="md" variant="outline" onClick={handleReset}>
            <RotateCcw className="h-3.5 w-3.5" />
            重置
          </Button>
          <Button type="submit" size="md" loading={loading}>
            <Search className="h-3.5 w-3.5" />
            查询
          </Button>
        </div>
      </form>

      {/* Table Card */}
      <div className="overflow-hidden rounded-[10px] border border-wl-border bg-white">
        {loading && logs.length > 0 && <p role="status" className="bg-wl-soft px-4 py-2 text-wl-strong">更新中… 暂显示上次结果</p>}
        {loading && !logs.length ? (
          <div role="status" className="animate-pulse divide-y divide-slate-100">
            <span className="sr-only">正在加载操作日志…</span>
            <div className="h-10 bg-slate-50" />
            {[1, 2, 3, 4].map(i => <div key={i} className="flex h-14 items-center justify-between px-4">
              <div className="h-3 w-1/4 rounded bg-slate-100" /><div className="h-3 w-1/2 rounded bg-slate-100" />
            </div>)}
          </div>
        ) : error ? (
          <EmptyState tone="error" title={error} action={<Button variant="outline" onClick={() => void loadLogs(appliedFilters, page)}>重试</Button>} />
        ) : logs.length === 0 ? (
          <EmptyState title={hasFilters ? '没有符合条件的操作日志' : '暂无操作日志'}
            action={hasFilters && <Button variant="outline" onClick={handleReset}>重置筛选</Button>} />
        ) : (
          <div className="overflow-x-auto" aria-busy={loading} inert={loading}>
            <table className="wl-table w-full min-w-[880px] border-collapse text-left">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                <tr>
                  <SortableTh label="时间" sortKey="created_at" activeSort="created_at" order={order}
                    onSort={() => setParams({ ...Object.fromEntries(params), order: order === 'asc' ? 'desc' : 'asc', page: '1' })} />
                  <th className="px-4 py-3 whitespace-nowrap">操作者</th>
                  <th className="px-4 py-3 whitespace-nowrap">对象</th>
                  <th className="w-full px-4 py-3">动作与摘要</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">详情</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {logs.map((log) => {
                  const resourceLabel = RESOURCE_TYPE_LABELS[log.resource_type] ?? log.resource_type
                  return (
                    <tr key={log.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-mono text-slate-600 tabular-nums whitespace-nowrap">
                        {formatDateTimeFull(log.created_at)}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="font-medium text-slate-900">
                          {actorName(log)}
                        </div>
                        {log.actor_name && log.actor_username && (
                          <div className="text-xs text-slate-500">@{log.actor_username}</div>
                        )}
                        {log.ip_address && <div className="font-mono text-xs text-slate-500">IP {log.ip_address}</div>}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 text-xs">
                          <span className="font-medium text-slate-700">{resourceLabel}</span>
                          {log.resource_type === 'submission' && log.resource_id ? (
                            <Link className="text-blue-700 underline" to={`/admin/submissions/${encodeURIComponent(log.resource_id)}`}>{log.resource_id}</Link>
                          ) : log.resource_id && (
                            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono tabular-nums text-[11px] text-slate-600">
                              {log.resource_id}
                            </span>
                          )}
                        </div>
                        {log.resource_type === 'submission' && log.resource_id && (
                          <button className="text-xs text-blue-700 hover:underline" onClick={() => setStoryId(log.resource_id!)}>查看该单完整故事线</button>
                        )}
                      </td>
                      <td className="min-w-60 px-4 py-3 text-slate-700">
                        <Badge tone={actionBadgeTone(log.action)}>{ACTION_LABELS.get(log.action) ?? log.action}</Badge>
                        <p className="mt-1 wrap-anywhere">{displaySystemText(log.summary)}</p>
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
        {!loading && !error && total > 0 && <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/60 px-4 py-3 text-xs text-slate-600">
          <div className="tabular-nums">
            共 <strong className="text-slate-900">{formatNumber(total)}</strong> 条记录，第{' '}
            <strong className="text-slate-900">{formatNumber(page)}</strong> / {formatNumber(totalPages)} 页
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={loading || page <= 1}
              onClick={() => setParams({ ...Object.fromEntries(params), page: String(page - 1) })}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              上一页
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={loading || page >= totalPages}
              onClick={() => setParams({ ...Object.fromEntries(params), page: String(page + 1) })}
            >
              下一页
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>}
      </div>

      <Modal open={!!storyId} title={`单据 ${storyId} · 完整故事线`} onClose={() => setStoryId('')}>
        {storyId && <Story key={storyId} id={storyId} />}
      </Modal>
      <Modal
        open={selectedLog !== null}
        onClose={() => setSelectedLog(null)}
        title="变更详情"
        maxWidthClass="max-w-2xl"
        footer={
          <>
            <Button variant="outline" aria-live="polite" disabled={copiedId === selectedLog?.id} onClick={() => void handleCopyDiff()}>
              <Copy className="h-3.5 w-3.5" />
              {copiedId === selectedLog?.id ? '已复制' : '复制变更详情'}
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
                  {actorName(selectedLog)}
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
                <p className="mt-0.5 text-slate-700">{displaySystemText(selectedLog.summary)}</p>
              </div>
            </div>

            <table className="w-full table-fixed text-left text-sm break-words">
              <thead><tr><th>业务字段</th><th>变更前</th><th>变更后</th></tr></thead>
              <tbody>{auditDiffRows(selectedLog.diff).map(({ field, before, after }, i) => (
                <tr key={i} className="border-t border-slate-200"><th className="py-2">{field}</th><td>{before}</td><td>{after}</td></tr>
              ))}</tbody>
            </table>
            <details>
              <summary className="cursor-pointer text-xs text-slate-600">原始 JSON（已脱敏）</summary>
              <pre className="max-h-[55vh] overflow-auto rounded-lg bg-slate-900 p-4 font-mono text-xs text-slate-100">{formatDiffJson(selectedLog.diff)}</pre>
            </details>
          </div>
        )}
      </Modal>
    </PageFrame>
  )
}
