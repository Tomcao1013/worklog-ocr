import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  FileSpreadsheet,
  X,
} from 'lucide-react'
import { translateError } from '../../api/client'
import { adminApi, confirmMockExport, formatExportReceipt } from '../../api/endpoints'
import type {
  AdminStats,
  AdminSubmissionListItem,
  ExportFormat,
  MetricsOverviewOut,
  StatusCounts,
  User,
} from '../../api/types'
import { PageFrame } from '../../components/layout/PageFrame'
import { Badge } from '../../components/ui/Badge'
import { BackupPanel } from '../../components/admin/BackupPanel'
import { OnboardingCard } from '../../components/admin/OnboardingCard'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { useAuth } from '../../stores/auth'
import {
  EMPTY,
  formatDateTime,
  formatLatency,
  formatMoney,
  formatNumber,
  formatPercent,
  formatTokens,
  formatWait,
  formatWorkDate,
  hoursSince,
  STATUS_META,
} from '../../utils/format'
import { clearRecentlyReviewed, readRecentlyReviewed } from '../../utils/recentlyReviewed'
import {
  applyOverviewPreset,
  clearFilterKey,
  getActiveFilterChips,
  resetAdminFilters,
  SORT_LABELS,
  type OverviewPreset,
  buildAdminFilterParams,
  buildAdminListSearch,
  parseAdminListSearch,
  saveListPosition,
  takeListPosition,
  type AdminListFilterState,
} from '../../utils/reviewFilters'

const PAGE_SIZE = 20

const STATUS_TABS: { key: string; label: string; countKey: keyof StatusCounts }[] = [
  { key: 'all', label: '全部', countKey: 'all' },
  { key: 'pending_review', label: '待审核', countKey: 'pending_review' },
  { key: 'approved', label: '已通过', countKey: 'approved' },
  { key: 'rejected', label: '已退回', countKey: 'rejected' },
]

const control = 'h-9 max-w-full rounded-md border border-slate-300 bg-white px-2 text-sm text-slate-700'
// Auth keeps this callback stable across detail routes, but replaces it on account changes.
const lastWorkload = new WeakMap<ReturnType<typeof useAuth>['refreshBadgeCount'], number>()

const METRICS_RANGE_KEY = 'admin.metrics.range'
type MetricsRange = MetricsOverviewOut['range']
const METRICS_RANGES: { value: MetricsRange; label: string }[] = [
  { value: '1d', label: '今天' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
]

function readMetricsRange(): MetricsRange {
  try {
    const saved = localStorage.getItem(METRICS_RANGE_KEY)
    return saved === '1d' || saved === '30d' ? saved : '7d'
  } catch {
    return '7d'
  }
}

function Metric({ label, value, detail }: { label: string; value: ReactNode; detail?: string }) {
  return (
    <div className="min-w-0 tabular-nums">
      <dt className="text-xs text-slate-500">{label}</dt>
      <dd className={`text-lg font-semibold ${value === EMPTY ? 'text-slate-300' : 'text-slate-900'}`}>
        {value}
      </dd>
      {detail && <dd className="text-xs wrap-anywhere text-slate-500">{detail}</dd>}
    </div>
  )
}

function UsageMetrics({ usage }: Pick<MetricsOverviewOut, 'usage'>) {
  const { prompt_tokens, completion_tokens, last_success_at } = usage
  const stale = (hoursSince(last_success_at) ?? 0) > 24
  const errors = usage.top_errors
    .slice(0, 3)
    .map(({ error_code, count }) => `${error_code} ×${formatNumber(count)}`)
    .join(' · ')

  return (
    <>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Metric label="调用" value={formatNumber(usage.calls)} />
        <Metric
          label="Token"
          value={formatTokens(prompt_tokens + completion_tokens)}
          detail={`入 ${formatTokens(prompt_tokens)} · 出 ${formatTokens(completion_tokens)}`}
        />
        <Metric
          label="估算费用"
          value={usage.estimated_cost === null ? (
            <Link to="/admin/settings" className="text-sm text-blue-700 hover:underline">未设单价</Link>
          ) : formatMoney(usage.estimated_cost)}
          detail={usage.estimated_cost === null ? undefined : '按当前单价'}
        />
        <Metric label="每单" value={formatMoney(usage.cost_per_submission)} />
        <Metric
          label="失败率"
          value={formatPercent(usage.calls ? usage.failed_calls / usage.calls : null)}
          detail={errors}
        />
        <Metric
          label="耗时"
          value={`P50 ${formatLatency(usage.latency_p50_ms)}`}
          detail={`P95 ${formatLatency(usage.latency_p95_ms)}`}
        />
      </dl>
      {usage.by_model.length > 1 && (
        <div className="mt-3 overflow-x-auto border-t border-slate-100 pt-2">
          <table className="w-full text-right text-xs tabular-nums">
            <thead className="text-slate-500">
              <tr>
                <th className="text-left font-medium">模型</th>
                <th className="font-medium">调用</th>
                <th className="font-medium">Token</th>
                <th className="font-medium">费用</th>
              </tr>
            </thead>
            <tbody className="text-slate-700">
              {usage.by_model.map((item) => (
                <tr key={`${item.provider}:${item.model}`}>
                  <td className="py-1 text-left wrap-anywhere">
                    {item.model || <span className="text-slate-300">{EMPTY}</span>}
                  </td>
                  <td>{formatNumber(item.calls)}</td>
                  <td>{formatTokens(item.prompt_tokens + item.completion_tokens)}</td>
                  <td className={item.estimated_cost === null ? 'text-slate-300' : ''}>
                    {formatMoney(item.estimated_cost)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-3 flex flex-wrap justify-between gap-2 border-t border-slate-100 pt-2 text-xs tabular-nums">
        {last_success_at ? (
          <span className={stale ? 'text-amber-700' : 'text-slate-500'}>
            最近成功调用 {formatDateTime(last_success_at)}
          </span>
        ) : (
          <span className="text-rose-700">从未成功</span>
        )}
        {usage.calls_missing_usage > 0 && (
          <span className="text-slate-400">{formatNumber(usage.calls_missing_usage)} 次调用缺少用量数据</span>
        )}
      </div>
    </>
  )
}

function QualityMetrics({ quality, throughput }: Pick<MetricsOverviewOut, 'quality' | 'throughput'>) {
  const { uploaders, reviewers } = throughput
  return (
    <>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Metric label="人工修正率" value={formatPercent(quality.manual_edit_rate)} />
        <Metric label="识别结果不确定占比" value={formatPercent(quality.low_confidence_rate)} />
        <Metric label="退回率" value={formatPercent(quality.rejection_rate)} />
        <Metric label="平均审核" value={formatWait(quality.avg_review_hours)} />
      </dl>
      <div className="mt-3 grid gap-5 border-t border-slate-100 pt-3 text-xs text-slate-700 tabular-nums sm:grid-cols-[2fr_3fr]">
        {uploaders.length === 0 && reviewers.length === 0 && (
          <span className="text-slate-300">{EMPTY}</span>
        )}
        {uploaders.length > 0 && (
          <div>
            <h3 className="mb-1 font-medium text-slate-500">提交</h3>
            <ul className="space-y-1">
              {uploaders.slice(0, 5).map((user) => (
                <li key={user.user_id} className="flex justify-between gap-2">
                  <span className="truncate" title={user.display_name}>{user.display_name}</span>
                  <span>{formatNumber(user.submitted_count)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {reviewers.length > 0 && (
          <div className={uploaders.length ? '' : 'sm:col-span-2'}>
            <h3 className="mb-1 font-medium text-slate-500">审核</h3>
            <ul className="space-y-1">
              {reviewers.slice(0, 5).map((user) => (
                <li key={user.user_id} className="flex justify-between gap-2">
                  <span className="truncate" title={user.display_name}>{user.display_name}</span>
                  <span className="whitespace-nowrap">
                    {formatNumber(user.approved_count)} 通过 · {formatNumber(user.rejected_count)} 退回
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </>
  )
}

function Retry({ onClick }: { onClick: () => void }) {
  return <button type="button" className="ml-2 cursor-pointer text-xs text-blue-700 underline" onClick={onClick}>重试</button>
}

function MetricsOverview({ stats, onFailed }: { stats: AdminStats | null; onFailed: () => void }) {
  const { showToast } = useToast()
  const [expanded, setExpanded] = useState(false)
  const [range, setRange] = useState(readMetricsRange)
  const [attempt, setAttempt] = useState(0)
  const [metrics, setMetrics] = useState<MetricsOverviewOut | null>(null)
  const [loading, setLoading] = useState(true)
  const reqSeq = useRef(0)

  useEffect(() => {
    if (!expanded) return
    const seq = ++reqSeq.current
    const loadMetrics = async () => {
      setLoading(true)
      try {
        const res = await adminApi.getMetricsOverview(range)
        if (seq !== reqSeq.current) return
        setMetrics(res)
      } catch (err) {
        if (seq !== reqSeq.current) return
        setMetrics(null)
        showToast(translateError(err), 'error')
      } finally {
        if (seq === reqSeq.current) setLoading(false)
      }
    }
    void loadMetrics()
    return () => { reqSeq.current++ }
  }, [range, showToast, attempt, expanded])

  const selectRange = (value: MetricsRange) => {
    setRange(value)
    try {
      localStorage.setItem(METRICS_RANGE_KEY, value)
    } catch {
      // Range changes still work if browser storage is unavailable.
    }
  }
  const pending = (
    <p className="py-6 text-center text-xs text-slate-500">{loading ? '加载中…' : <>— 统计加载失败<Retry onClick={() => setAttempt(n => n + 1)} /></>}</p>
  )

  const current = metrics?.range === range ? metrics : null
  const header = (
      <div className="flex items-center">
          <button type="button" aria-expanded={expanded} aria-controls="ocr-diagnostics"
            onClick={() => setExpanded(!expanded)}
            className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-600 tabular-nums hover:border-slate-400">
            <span className="shrink-0">{expanded ? '收起' : '展开'}诊断</span>
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
      </div>
  )
  const diagnostics = (
    <div className="grid gap-4 pb-4 lg:grid-cols-[3fr_2fr]">
      <section className="min-w-0 rounded-lg border border-slate-200 bg-white p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900">识别用量</h2>
          <div className="inline-flex rounded-md border border-slate-200 p-0.5 text-xs" role="group" aria-label="统计区间">
            {METRICS_RANGES.map(({ value, label }) => (
              <button
                type="button"
                key={value}
                aria-pressed={range === value}
                onClick={() => selectRange(value)}
                className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
                  range === value ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {current ? <UsageMetrics usage={current.usage} /> : pending}
      </section>
      <section className="min-w-0 rounded-lg border border-slate-200 bg-white p-4">
        <h2 className="mb-3 flex h-8 items-center text-sm font-semibold text-slate-900">质量与吞吐</h2>
        {current ? <QualityMetrics quality={current.quality} throughput={current.throughput} /> : pending}
      </section>
    </div>
  )
  return (
    <>
      {header}
      <div id="ocr-diagnostics" inert={!expanded}
        className={`grid transition-[grid-template-rows] duration-200 motion-reduce:transition-none ${expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
        <div className="overflow-hidden">
          <div className="flex flex-wrap items-center gap-2 py-3 text-slate-700">
            <strong>识别失败图片总数：{formatNumber(stats?.ocr_failed_images)} 张</strong>
            <span className="text-xs">含草稿图片，与已提交工单列表口径不同</span>
            <Button variant="outline" onClick={onFailed}>筛选已提交含识别失败工单</Button>
          </div>
          {diagnostics}
        </div>
      </div>
    </>
  )
}

function RecentDrawer({ userId }: { userId: number }) {
  const { search, key } = useLocation()
  const dialog = useRef<HTMLDialogElement>(null)
  const clearDialog = useRef<HTMLDialogElement>(null)
  const [recent, setRecent] = useState(() => readRecentlyReviewed(userId))
  return (
    <>
      <Button size="sm" variant="outline" className="ml-auto" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>
        本次已审 ({recent.length})
      </Button>
      <dialog ref={dialog} aria-labelledby="recent-title" onClick={e => {
        if (e.target === e.currentTarget) dialog.current?.close()
      }} className="fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-none w-sm max-w-full bg-white text-xs text-slate-700 shadow-xl backdrop:bg-slate-900/20">
        <div className="min-h-full">
          <header className="sticky top-0 flex items-center gap-2 border-b border-slate-200 bg-white p-4">
            <h2 id="recent-title" className="mr-auto text-sm font-semibold">本次已审 ({recent.length})</h2>
            <Button size="xs" variant="ghost" disabled={!recent.length} onClick={() => clearDialog.current?.showModal()}>清空</Button>
            <Button size="xs" variant="ghost" aria-label="关闭已审抽屉" onClick={() => dialog.current?.close()}><X size={16} /></Button>
          </header>
          {!recent.length && <EmptyState title="本次还没有审核记录" />}
          <ul className="divide-y divide-slate-100 tabular-nums">
            {recent.map(entry => {
              const to = `/admin/submissions/${entry.id}`
              const meta = STATUS_META[entry.action === 'approve' ? 'approved' : entry.action === 'reject' ? 'rejected' : 'pending_review']
              return (
                <li key={entry.id} className="space-y-2 p-4">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-mono">{entry.submission_no}</span>
                    <Badge tone={meta.tone}>{entry.action === 'reopen' ? '已撤销重开' : meta.label}</Badge>
                    <strong className="ml-auto">{formatMoney(entry.totalAmount)}</strong>
                  </div>
                  <p className="wrap-anywhere">上传人 {entry.uploaderName || EMPTY} · 记账日期 {formatWorkDate(entry.workDate, 'full')}</p>
                  <div className="flex items-center gap-3 text-blue-700">
                    <time dateTime={entry.at} className="mr-auto text-slate-500">{formatDateTime(entry.at)}</time>
                    <Link to={to} state={{ fromSearch: search, fromKey: key }} onClick={() => saveListPosition(userId, `admin:${key}`, window.scrollY, entry.id)} className="hover:underline">查看</Link>
                    {entry.action !== 'reopen' && <Link to={to} state={{ fromSearch: search, fromKey: key, openReopen: true }} onClick={() => saveListPosition(userId, `admin:${key}`, window.scrollY, entry.id)} className="hover:underline">撤销重开</Link>}
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      </dialog>
      <dialog ref={clearDialog} aria-labelledby="clear-recent-title" className="m-auto max-w-sm rounded-[10px] p-5 text-sm backdrop:bg-slate-900/30">
        <h2 id="clear-recent-title" className="mb-2 text-base font-semibold">确认清空本次已审列表？</h2>
        仅移除本账号本次已审的 {recent.length} 条快捷记录，不会删除工单或改变审核结果。
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" onClick={() => clearDialog.current?.close()}>取消</Button>
          <Button variant="danger" onClick={() => {
            clearRecentlyReviewed(userId)
            clearDialog.current?.close()
            setRecent([])
          }}>确认清空</Button>
        </div>
      </dialog>
    </>
  )
}

export function AdminSubmissionsPage() {
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const { user } = useAuth()
  if (!location.search) {
    return <Navigate replace to={location.state ? '?status=all' : '?status=pending_review'} state={location.state} />
  }
  const scope = params.get('export_scope')
  if (scope && scope !== 'due' && scope !== 'stale' && !parseAdminListSearch(params).export_stale_only) {
    return (
      <p role="alert" className="p-6 text-sm">
        无法识别导出范围，未加载列表。
        <Button variant="outline" onClick={() => {
          const next = new URLSearchParams(params)
          next.delete('export_scope')
          next.delete('page')
          setParams(next.size ? next : { status: 'all' })
        }}>清除导出筛选</Button>
      </p>
    )
  }
  const field = params.get('date_field')
  if (field && field !== 'work_date' && field !== 'submitted_at') {
    return (
      <p role="alert" className="p-6 text-sm">
        当前接口不支持此日期维度，未加载列表。
        <Button variant="outline" size="sm" onClick={() => {
          const next = new URLSearchParams(params)
          for (const key of ['date_field', 'date_from', 'date_to', 'page']) next.delete(key)
          setParams(next.size ? next : { status: 'all' })
        }}>清除日期筛选</Button>
      </p>
    )
  }
  return <SubmissionsList key={user?.id} />
}

function SubmissionsList() {
  const { showToast } = useToast()
  const { refreshBadgeCount, refreshUser, user } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const [highlightId, setHighlightId] = useState<number>()
  const [moved, setMoved] = useState<{ id: number; message: string }>()
  const restoredKey = useRef<string | null>(null)
  const [searchParams, setSearchParams] = useSearchParams()

  const filters = useMemo(() => parseAdminListSearch(searchParams), [searchParams])
  const query = useMemo(() => buildAdminFilterParams(filters), [filters])

  const [keywordInput, setKeywordInput] = useState(filters.keyword)
  useEffect(() => {
    setKeywordInput(filters.keyword)
  }, [filters.keyword])

  const [starting, setStarting] = useState(false)
  const [more, setMore] = useState(false)
  const statsSeq = useRef(0)
  const expectedCount = useRef<number | null>(null)
  const [revision, setRevision] = useState(0)
  const refresh = () => setRevision(n => n + 1)
  const [stats, setStats] = useState<AdminStats | null>(null)
  const [statsFailed, setStatsFailed] = useState(false)
  const [usersFailed, setUsersFailed] = useState(false)
  const [statusCounts, setStatusCounts] = useState<StatusCounts | null>(null)
  const [uploaders, setUploaders] = useState<User[]>([])

  const reqSeq = useRef(0)
  const [loadedFilters, setLoadedFilters] = useState<AdminListFilterState | null>(null)
  const [fetching, setFetching] = useState(true)
  const loading = fetching || loadedFilters !== filters
  const [items, setItems] = useState<AdminSubmissionListItem[]>([])
  const [total, setTotal] = useState<number | null>(null)
  const approvedCount = !statusCounts || loading ? null :
    filters.status === 'all' || filters.status === 'approved' ? statusCounts.approved : 0

  // Export state
  const [exportingFormat, setExportingFormat] = useState<ExportFormat | null>(null)
  const [exportingRowId, setExportingRowId] = useState<number | null>(null)
  const [exportConfirmFormat, setExportConfirmFormat] = useState<ExportFormat | null>(null)
  const [exportIncludeNonApproved, setExportIncludeNonApproved] = useState(false)
  const [rowExportConfirmItem, setRowExportConfirmItem] = useState<AdminSubmissionListItem | null>(
    null,
  )

  const updateFilters = useCallback(
    (patch: Partial<AdminListFilterState>, options: { replace?: boolean } = {}) => {
      const next = buildAdminListSearch({ ...filters, ...patch })
      if (!next.size) next.set('status', 'all')
      setSearchParams(next, options)
    },
    [filters, setSearchParams],
  )

  // Debounce keyword input -> URL search param
  useEffect(() => {
    const trimmed = keywordInput.trim()
    if (trimmed === filters.keyword) return
    const t = window.setTimeout(() => {
      updateFilters({ keyword: trimmed, page: 1 }, { replace: true })
    }, 300)
    return () => window.clearTimeout(t)
  }, [keywordInput, filters.keyword, updateFilters])

  const loadStats = useCallback(async () => {
    const seq = ++statsSeq.current
    setStatsFailed(false)
    try {
      const next = await adminApi.getStats()
      if (seq !== statsSeq.current) return
      setStats(next)
      const workload = next.pending_review + next.export_due_count
      if (workload === 0 && (lastWorkload.get(refreshBadgeCount) ?? 0) > 0) {
        showToast('待审核和待导出都已处理完毕', 'success')
      }
      lastWorkload.set(refreshBadgeCount, workload)
    } catch (err) {
      if (seq !== statsSeq.current) return
      setStats(null)
      setStatsFailed(true)
      showToast(translateError(err), 'error')
    }
  }, [refreshBadgeCount, showToast])

  const loadUsers = useCallback(async () => {
    setUsersFailed(false)
    try {
      setUploaders(await adminApi.listUsers('finance'))
    } catch (err) {
      setUsersFailed(true)
      showToast(translateError(err), 'error')
    }
  }, [showToast])

  const loadList = useCallback(async () => {
    const seq = ++reqSeq.current
    const expected = expectedCount.current
    expectedCount.current = null
    setFetching(true)
    try {
      const res = await adminApi.listSubmissions({
        ...query,
        page: filters.page,
        page_size: PAGE_SIZE,
      })
      if (seq !== reqSeq.current) return
      if (expected !== null && expected !== res.total) {
        showToast('工单数量有变化，列表已更新', 'info')
        void loadStats()
        void refreshBadgeCount()
      }
      const lastPage = Math.max(1, Math.ceil(res.total / PAGE_SIZE))
      if (filters.page > lastPage) {
        const next = new URLSearchParams(location.search)
        next.set('page', String(lastPage))
        setSearchParams(next, { replace: true, state: { ...location.state, fromKey: location.state?.fromKey ?? location.key } })
        return
      }
      setItems(res.items)
      setTotal(res.total)
      setStatusCounts(res.status_counts)
    } catch (err) {
      if (seq !== reqSeq.current) return
      setItems([])
      setTotal(null)
      setStatusCounts(null)
      showToast(translateError(err), 'error')
    } finally {
      if (seq === reqSeq.current) {
        setLoadedFilters(filters)
        setFetching(false)
      }
    }
  }, [filters, query, showToast, location, setSearchParams, loadStats, refreshBadgeCount])

  useEffect(() => {
    void loadUsers()
    void refreshBadgeCount()
  }, [loadUsers, refreshBadgeCount])

  useEffect(() => {
    setExportConfirmFormat(null)
    setRowExportConfirmItem(null)
    void loadList()
    void loadStats()
    return () => { reqSeq.current++; statsSeq.current++ }
  }, [loadList, loadStats, revision])

  useEffect(() => {
    if (!user || loading || total === null || restoredKey.current === location.key) return
    restoredKey.current = location.key
    setMoved(undefined)
    setHighlightId(undefined)
    const state = location.state?.returnUserId === user.id ? location.state : null
    const direct = takeListPosition(user.id, `admin:${location.key}`)
    const saved = direct ?? (location.state?.fromKey && takeListPosition(user.id, `admin:${location.state.fromKey}`))
    const id = direct?.targetId ?? state?.returnTargetId ?? saved?.targetId
    if (!id) return
    if (saved) window.scrollTo(0, saved.scrollY)
    const row = document.getElementById(`submission-${id}`)
    if (row) {
      setHighlightId(id)
      const rect = row.getBoundingClientRect()
      if (!saved || rect.bottom < 56 || rect.top >= window.innerHeight) row.scrollIntoView({ block: 'center' })
      return
    }
    const recent = readRecentlyReviewed(user.id).find(entry => entry.id === id)
    const receipt = direct ? null : state
    const action = receipt?.returnOutcome ?? recent?.action
    const number = receipt?.returnNumber ?? recent?.submission_no ?? `#${id}`
    const result = action === 'approve' ? '已审核通过' : action === 'reject' ? '已退回财务修改' : action === 'reopen' ? '已撤销重开，回到待审核状态' : ''
    const destination = filters.status === 'pending_review' && (action === 'approve' || action === 'reject')
      ? '并移出待审核队列' : result ? '，不在当前页' : '不在当前页'
    setMoved({ id, message: `工单 ${number} ${result}${destination}。` })
  }, [user, loading, total, location, filters.status])

  useEffect(() => {
    if (!highlightId) return
    const timer = window.setTimeout(() => setHighlightId(undefined), 2000)
    return () => window.clearTimeout(timer)
  }, [highlightId])

  const handleReset = () => {
    setKeywordInput('')
    updateFilters(resetAdminFilters())
  }

  const executeExportFiltered = async (format: ExportFormat, includeNonApproved: boolean) => {
    setExportingFormat(format)
    try {
      if (user?.is_mock_mode && !confirmMockExport()) return
      const receipt = await adminApi.exportFiltered(query, format, includeNonApproved, user?.is_mock_mode || undefined, refreshUser)
      showToast(formatExportReceipt(receipt), 'success', { duration: 6000 })
      refresh()
    } catch (err) {
      showToast(translateError(err), 'error')
    } finally {
      setExportingFormat(null)
    }
  }

  const handleExportFilteredClick = (format: ExportFormat) => {
    setExportIncludeNonApproved(false)
    setExportConfirmFormat(format)
  }

  const executeExportSingle = async (item: AdminSubmissionListItem, includeNonApproved: boolean) => {
    setExportingRowId(item.id)
    try {
      if (user?.is_mock_mode && !confirmMockExport()) return
      const receipt = await adminApi.exportSubmission(item.id, 'xlsx', item.submission_no, includeNonApproved, user?.is_mock_mode || undefined, refreshUser)
      showToast(formatExportReceipt(receipt), 'success', { duration: 6000 })
      refresh()
    } catch (err) {
      showToast(translateError(err), 'error')
    } finally {
      setExportingRowId(null)
    }
  }

  const handleExportSingleClick = (item: AdminSubmissionListItem) => {
    if (item.status !== 'approved') {
      setRowExportConfirmItem(item)
      return
    }
    void executeExportSingle(item, false)
  }

  const totalPages = Math.max(1, Math.ceil((total ?? 0) / PAGE_SIZE))
  const linkState = { fromSearch: location.search, fromKey: location.key }
  function remember(id: number) {
    if (user) saveListPosition(user.id, `admin:${location.key}`, window.scrollY, id)
  }
  const submittedDates = loadedFilters?.date_field === 'submitted_at'
  const chips = getActiveFilterChips(filters, uploaders.find(u => String(u.id) === filters.uploader_id)?.display_name)
  const pending = filters.status === 'pending_review'
  const rejected = filters.status === 'rejected'
  const pendingClear = pending && chips.every(c => ['status', 'date_field', 'sort', 'order'].includes(c.key))
  const busy = starting || loading || exportingFormat !== null || exportingRowId !== null || keywordInput.trim() !== filters.keyword
  const exportLabel = filters.export_scope === 'stale' ? '重新导出' : filters.export_scope || filters.status === 'approved'
    ? '导出工资表' : `导出已通过（${formatNumber(approvedCount)} 单）`
  const segments = stats ? [
    ['pending_review', '待审核', stats.pending_review, `最久等待 ${formatWait(stats.oldest_pending_hours)}`],
    ['due', '待导出', stats.export_due_count, '全日期 · 已通过'],
    ['rejected', '已退回', stats.rejected, '等待财务修改'],
    ['today_submitted', '今日提交', stats.today_submitted, `按提交日 ${stats.business_date}`],
  ] as const : []

  async function openFirst() {
    const seq = reqSeq.current
    setStarting(true)
    try {
      const id = pending ? (await adminApi.getNextPending(query)).submission_id : items[0].id
      if (seq !== reqSeq.current) return
      if (id == null) {
        showToast('待审队列有变化，正在刷新列表', 'info')
        refresh()
        return
      }
      remember(id)
      navigate(`/admin/submissions/${id}`, { state: linkState })
    } catch (err) {
      if (seq === reqSeq.current) showToast(translateError(err), 'error')
    } finally {
      setStarting(false)
    }
  }

  function selectOverview(preset: OverviewPreset, expected: number | null = null) {
    const next = applyOverviewPreset(filters, preset, stats?.business_date ?? '')
    setKeywordInput('')
    expectedCount.current = expected
    if (buildAdminListSearch(next).toString() === searchParams.toString()) refresh()
    else updateFilters(next)
  }

  return (
    <PageFrame variant="list">
      <BackupPanel reminderOnly />
      <OnboardingCard />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h1 className="wl-page-title">审核总览 <span className="text-xs font-normal text-slate-500">全局统计 · 不受列表筛选影响</span></h1>
        <Button variant="outline" disabled={loading} onClick={refresh}>刷新</Button>
      </div>
      <section className="mb-5" aria-label="全局业务概览">
        {stats ? <>
          <div className="grid grid-cols-2 divide-x divide-slate-200 rounded-[10px] border border-slate-200 bg-white md:grid-cols-4">
            {segments.map(([key, label, count, detail]) => (
              <div key={key} className="relative rounded-lg px-4 py-3 hover:bg-slate-50">
                <button className="cursor-pointer text-left after:absolute after:inset-0 hover:text-blue-700" onClick={() => selectOverview(key, count)}>
                  {label} <strong className="ml-2 text-xl font-semibold tabular-nums">{formatNumber(count)}</strong> 单
                </button>
                {key === 'due' && stats.reexport_due_count > 0 ? (
                  <button className="relative block cursor-pointer py-1 text-xs text-amber-800 underline" onClick={() => selectOverview('stale', stats.reexport_due_count)}>
                    含需重导 {formatNumber(stats.reexport_due_count)} 单
                  </button>
                ) : <p className={`mt-1 text-xs ${key === 'pending_review' && (stats.oldest_pending_hours ?? 0) > 24 ? 'text-amber-700' : 'text-slate-500'}`}>{detail}</p>}
              </div>
            ))}
          </div>
          <details className="mt-2 text-slate-600">
            <summary className="cursor-pointer py-1 text-[13px]">今日记账汇总（按记账日 {stats.business_date}）</summary>
            <div className="flex flex-wrap items-center gap-3 py-2">
              草稿 {formatNumber(stats.today_drafts)} 单（明细仅财务本人可见）
              <Button variant="outline" onClick={() => selectOverview('today_pending', stats.today_pending)}>待审核 {formatNumber(stats.today_pending)} 单</Button>
              <Button variant="outline" onClick={() => selectOverview('today_unexported', stats.today_unexported)}>待导出 {formatNumber(stats.today_unexported)} 单</Button>
            </div>
          </details>
        </> : statsFailed ? <p role="alert">概览加载失败<Retry onClick={loadStats} /></p> : (
          <div role="status" className="grid grid-cols-4 gap-2"><span className="sr-only">概览加载中…</span>
            {STATUS_TABS.map(tab => <div key={tab.key} className="h-20 rounded-lg bg-slate-200 motion-safe:animate-pulse" />)}
          </div>
        )}
        <MetricsOverview stats={stats} onFailed={() => selectOverview('failed')} />
      </section>

      {/* 4-Status Tab Bar */}
      <div className="mb-3 flex flex-wrap items-center gap-1.5 border-b border-slate-200">
        {STATUS_TABS.map((tab) => {
          const active = filters.status === tab.key
          const count = loading ? null : statusCounts?.[tab.countKey]
          return (
            <button
              key={tab.key}
              type="button"
              aria-pressed={active}
              onClick={() => updateFilters({ status: tab.key, page: 1, export_scope: tab.key === 'approved' || tab.key === 'all' ? filters.export_scope : '' })}
              className={`inline-flex items-center gap-1.5 border-b-2 px-3.5 py-2 text-sm font-medium transition-colors cursor-pointer ${
                active
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-slate-600 hover:border-slate-300 hover:text-slate-900'
              }`}
            >
              <span>{tab.label}</span>
              {!filters.export_scope && <span className="text-xs tabular-nums">{formatNumber(count)}</span>}
            </button>
          )
        })}
        {user?.id != null && <RecentDrawer key={user.id} userId={user.id} />}
      </div>

      {/* Filter & export bar */}
      <div className="wl-panel mb-5 space-y-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <input type="search" value={keywordInput} onChange={e => setKeywordInput(e.target.value)}
            aria-label="搜索单号或员工" placeholder="搜索单号或员工" className={`${control} w-44 grow`} />
          <select
            value={filters.uploader_id}
            onChange={(e) => updateFilters({ uploader_id: e.target.value, page: 1 })}
            aria-label="上传人筛选"
            className={`${control} w-44`}
          >
            <option value="">全部上传人</option>
            {uploaders.map((u) => (
              <option key={u.id} value={String(u.id)}>
                {u.display_name} ({u.username})
              </option>
            ))}
          </select>

          <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
            <select aria-label="日期维度" value={filters.date_field}
              className={control}
              onChange={e => updateFilters({ date_field: e.target.value as AdminListFilterState['date_field'], page: 1 })}>
              <option value="submitted_at">提交日期</option>
              <option value="work_date">记账日期</option>
            </select>
            <input
              type="date"
              value={filters.date_from}
              onChange={(e) => updateFilters({ date_from: e.target.value, page: 1 })}
              aria-label="开始日期"
              className={control}
            />
            <span>至</span>
            <input
              type="date"
              value={filters.date_to}
              onChange={(e) => updateFilters({ date_to: e.target.value, page: 1 })}
              aria-label="结束日期"
              className={control}
            />
          </div>

          <Button variant="outline" size="md" aria-expanded={more} onClick={() => setMore(!more)}>
            更多筛选 {more ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </Button>
          {usersFailed && <span className="text-xs">上传人加载失败<Retry onClick={loadUsers} /></span>}
        </div>
        {more && <div className="flex flex-wrap items-center gap-2" role="group" aria-label="更多筛选">
          <select value={filters.sort} onChange={e => updateFilters({ sort: e.target.value, page: 1 })} aria-label="排序字段" className={control}>
            {Object.entries(SORT_LABELS).map(([value, label]) => <option key={value} value={value}>按{label}</option>)}
          </select>
          <Button variant="outline" size="md" onClick={() => updateFilters({ order: filters.order === 'desc' ? 'asc' : 'desc', page: 1 })}>
            {filters.order === 'desc' ? '↓ 降序' : '↑ 升序'}
          </Button>
          <select aria-label="导出范围" className={control} value={filters.export_scope || (filters.export_stale_only ? 'legacy' : '')}
            onChange={e => {
              const scope = e.target.value as AdminListFilterState['export_scope']
              updateFilters({ export_scope: scope, export_stale_only: false, status: scope ? 'approved' : filters.status, page: 1 })
            }}>
            <option value="">不限导出状态</option>
            <option value="due">待导出</option>
            <option value="stale">需重导</option>
            {filters.export_stale_only && <option disabled value="legacy">旧导出失效（含未通过）</option>}
          </select>
          {([
            ['red', '含红单', 'bg-rose-500'],
            ['yellow', '含黄单', 'bg-amber-500'],
            ['green', '含绿单', 'bg-emerald-500'],
            ['low_confidence_only', '识别结果不确定', ''],
            ['has_ocr_failed', '仅识别失败', ''],
          ] as const).map(([key, label, dot]) => {
            const flag = key === 'low_confidence_only' || key === 'has_ocr_failed'
            const active = flag ? filters[key] : filters.triage === key
            return (
              <button key={key} type="button" aria-pressed={active}
                onClick={() => updateFilters(flag ? { [key]: !active, page: 1 } : { triage: active ? '' : key, page: 1 })}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-xs ${active ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
                {dot && <span className={`size-2 rounded-full ${dot}`} />}{label}
              </button>
            )
          })}
        </div>}
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-slate-600">
          <span role="status">当前筛选 · {loading ? (items.length ? '更新中…' : '加载中…') : total === null ? '加载失败' : `${formatNumber(total)} 单`}</span>
          {!filters.date_from && !filters.date_to && <span>全日期</span>}
          {chips.map(({ key, label }) => (
            <button key={key} aria-label={`清除${label}`} className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md bg-blue-50 px-2 py-1 text-blue-700 hover:bg-blue-100"
              onClick={() => updateFilters(clearFilterKey(filters, key))}>
              <span className="truncate">{label}</span><X size={14} />
            </button>
          ))}
          {chips.length > 0 && <Button variant="ghost" onClick={handleReset}>清除全部</Button>}
          {items.length > 0 && <div className="ml-auto flex flex-wrap items-center gap-2">
            {(pending || rejected) && <Button size="md" disabled={busy} loading={starting} onClick={openFirst}>
              {pending ? '开始审核' : '查看退回原因'}
            </Button>}
            {!!approvedCount && (filters.export_scope || filters.status === 'approved') && <span>当前筛选已通过 {formatNumber(approvedCount)} 单</span>}
            <Button variant={approvedCount ? 'primary' : 'outline'} size="md" disabled={busy} loading={exportingFormat === 'xlsx'}
              onClick={() => handleExportFilteredClick('xlsx')}>
              <FileSpreadsheet size={16} />{approvedCount ? exportLabel : '批量导出'} · Excel
            </Button>
            <Button variant="outline" size="md" disabled={busy} loading={exportingFormat === 'csv'} onClick={() => handleExportFilteredClick('csv')}>
              <Download size={16} />CSV
            </Button>
          </div>}
        </div>
      </div>

      {moved && !loading && <div role="status" className="sticky top-[var(--app-header-height)] z-10 mb-3 flex flex-wrap items-center gap-2 rounded-md bg-blue-50 px-4 py-2 text-sm text-blue-950">
        {moved.message}
        <Link to={`/admin/submissions/${moved.id}`} state={linkState} onClick={() => remember(moved.id)} className="text-blue-700 underline">查看该单据</Link>
        <Button className="ml-auto" variant="ghost" aria-label="关闭提示" onClick={() => setMoved(undefined)}><X size={16} /></Button>
      </div>}
      {/* Table */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        {loading && !items.length ? (
          <div className="space-y-4 p-4 motion-safe:animate-pulse" aria-hidden="true">
            {[1, 2, 3, 4].map(n => <div key={n} className="h-9 rounded bg-slate-100" />)}
          </div>
        ) : total === null ? (
          <EmptyState tone="error" title="无法加载工单列表" action={<Button onClick={refresh}>重试</Button>} />
        ) : items.length === 0 ? (
          <EmptyState title={pendingClear ? '待审核队列已清空' : chips.length ? '没有匹配的工单' : '暂无已提交工单'}
            action={chips.length > 0 && <Button onClick={handleReset}>{pendingClear ? '查看全部单据' : '清除筛选'}</Button>} />
        ) : (
          <>
            <div className="overflow-x-auto" aria-busy={loading} inert={loading}>
              <table className="wl-table w-full min-w-[1024px] table-fixed border-collapse text-left tabular-nums">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium whitespace-nowrap text-slate-500">
                  <tr>
                    <th className="w-[20%] px-3 py-3">单号 / 批次备注</th>
                    <th className="w-[13%] px-2 py-3">上传人 / 规模</th>
                    <th className="w-[17%] px-2 py-3">风险 / 人工变动</th>
                    <th className="w-36 px-2 py-3 text-right">工资总额</th>
                    <th className="px-2 py-3">状态 / 审核意见</th>
                    <th className="w-28 px-2 py-3">{submittedDates ? '提交时间' : '记账日期'}</th>
                    <th className="sticky right-0 w-32 bg-slate-50 px-3 py-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((item) => {
                    const meta = STATUS_META[item.status]
                    const { red = 0, yellow = 0, green = 0 } = item.triage_summary
                    const anomalies = red + yellow
                    const stale = item.export_stale || loadedFilters?.export_scope === 'stale'
                    const oldExport = item.exported_at && item.reviewed_at && item.exported_at < item.reviewed_at
                    return (
                      <tr
                        key={item.id}
                        id={`submission-${item.id}`}
                        className={`transition-colors ${item.id === highlightId ? 'bg-blue-50' : 'hover:bg-slate-50/70'}`}
                      >
                        <td className="px-3 py-3 font-medium tabular-nums">
                          <Link
                            to={`/admin/submissions/${item.id}`}
                            state={linkState}
                            onClick={() => remember(item.id)}
                            className="font-mono text-xs wrap-anywhere text-blue-700 hover:underline"
                          >
                            {item.submission_no}
                          </Link>
                          {item.remark && (
                            <p
                              className="mt-0.5 truncate text-xs font-normal text-slate-500"
                              title={item.remark}
                            >
                              {item.remark}
                            </p>
                          )}
                        </td>
                        <td className="px-2 py-3 text-slate-800">
                          <p className="truncate" title={item.uploader_name}>{item.uploader_name}</p>
                          <p className="text-xs text-slate-500">{formatNumber(item.image_count)} 图 · {formatNumber(item.record_count)} 条</p>
                        </td>
                        <td className="px-2 py-3 text-xs text-slate-600">
                          {anomalies || green ? (
                            <Badge tone={red ? 'rose' : yellow ? 'amber' : 'emerald'} title={`红 ${red} · 黄 ${yellow} · 绿 ${green}`}>
                              {red ? '高风险' : yellow ? '需关注' : '正常'} · 异常 {formatNumber(anomalies)}
                            </Badge>
                          ) : <Badge>未分级</Badge>}
                          <p className="mt-1">人工 {formatNumber(item.manually_edited_count)} · 识别结果不确定 {formatNumber(item.low_confidence_count)}</p>
                        </td>
                        <td className="px-2 py-3 text-right font-semibold wrap-anywhere text-slate-900 tabular-nums">
                          {formatMoney(item.total_amount)}
                        </td>
                        <td className="px-2 py-3 text-xs text-slate-600">
                          <div className="flex flex-wrap gap-1" title={item.reviewed_at ? `${item.reviewer_name || EMPTY} · ${formatDateTime(item.reviewed_at)}` : undefined}>
                            <Badge tone={meta.tone}>{meta.label}</Badge>
                            {stale && <Badge tone="amber">{item.status === 'approved' ? '需重导' : '旧表已失效，不可发薪'}</Badge>}
                          </div>
                          {item.review_comment && <p className="mt-1 truncate" title={item.review_comment}>{item.review_comment}</p>}
                        </td>
                        <td className="px-2 py-3 text-xs text-slate-600">
                          {submittedDates ? formatDateTime(item.submitted_at) : formatWorkDate(item.work_date, 'full')}
                        </td>
                        <td className={`sticky right-0 px-3 py-3 text-right ${item.id === highlightId ? 'bg-blue-50' : 'bg-white'}`}>
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="ghost"
                              loading={exportingRowId === item.id}
                              disabled={busy}
                              onClick={() => handleExportSingleClick(item)}
                              title="导出 Excel"
                              aria-label="导出 Excel"
                            >
                              导出
                            </Button>
                            <Link
                              to={`/admin/submissions/${item.id}`}
                              state={linkState}
                              onClick={() => remember(item.id)}
                              className={`inline-flex h-7 items-center rounded-md border px-2 text-xs font-medium transition-colors ${
                                item.status === 'pending_review'
                                  ? 'border-blue-200 text-blue-700 hover:bg-blue-50'
                                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              {item.status === 'pending_review' ? '审核' : '查看'}
                            </Link>
                          </div>
                          {item.exported_at && !stale && (
                            <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
                              {item.status !== 'approved' ? '非正式导出' : oldExport || loadedFilters?.export_scope === 'due' ? '待正式导出 · 上次' : '已导出'} {formatDateTime(item.exported_at)}
                            </p>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3 text-xs text-slate-500">
              <span className="tabular-nums">共 {formatNumber(total)} 条记录</span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={loading || filters.page <= 1}
                  onClick={() => updateFilters({ page: filters.page - 1 })}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  上一页
                </Button>
                <span className="px-2 tabular-nums">
                  {formatNumber(loadedFilters?.page)} / {formatNumber(totalPages)}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={loading || filters.page >= totalPages}
                  onClick={() => updateFilters({ page: filters.page + 1 })}
                >
                  下一页
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Filtered Export Confirmation Modal (non-approved filter) */}
      <Modal
        open={exportConfirmFormat !== null}
        onClose={() => setExportConfirmFormat(null)}
        title="确认批量导出范围"
        footer={
          <>
            <Button variant="outline" onClick={() => setExportConfirmFormat(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={busy || !(exportIncludeNonApproved ? total : approvedCount)}
              onClick={() => {
                const fmt = exportConfirmFormat
                setExportConfirmFormat(null)
                if (fmt) {
                  void executeExportFiltered(fmt, exportIncludeNonApproved)
                }
              }}
            >
              确认导出
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm text-slate-700">
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div className="min-w-0 space-y-1 wrap-anywhere">
              <p>范围：{chips.map(c => c.label).join(' · ') || '全部已提交工单'}（跨页）</p>
              <p>当前筛选共 {formatNumber(total)} 单，已通过 {formatNumber(approvedCount)} 单。本次将导出 {formatNumber(exportIncludeNonApproved ? total : approvedCount)} 单。</p>
            </div>
          </div>

          {total !== approvedCount && <label className="flex items-start gap-2 rounded-lg border border-slate-200 p-3 text-xs text-slate-700 cursor-pointer hover:bg-slate-50">
            <input
              type="checkbox"
              checked={exportIncludeNonApproved}
              onChange={(e) => setExportIncludeNonApproved(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded-md border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span>同时导出未通过的单据</span>
          </label>}
        </div>
      </Modal>

      {/* Single-Row Non-Approved Export Confirmation Modal */}
      <Modal
        open={rowExportConfirmItem !== null}
        onClose={() => setRowExportConfirmItem(null)}
        title="确认导出未通过单据"
        footer={
          <>
            <Button variant="outline" onClick={() => setRowExportConfirmItem(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => {
                const target = rowExportConfirmItem
                setRowExportConfirmItem(null)
                if (target) {
                  void executeExportSingle(target, true)
                }
              }}
            >
              仍要导出
            </Button>
          </>
        }
      >
        {rowExportConfirmItem && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div>
              <p className="font-mono font-semibold tabular-nums">{rowExportConfirmItem.submission_no}</p>
              <p className="mt-1">该单据未通过审核，仍要导出？</p>
            </div>
          </div>
        )}
      </Modal>
    </PageFrame>
  )
}
