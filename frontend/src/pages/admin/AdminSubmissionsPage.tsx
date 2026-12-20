import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  FileSpreadsheet,
  Loader2,
  RotateCcw,
  Search,
  X,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { adminApi } from '../../api/endpoints'
import type {
  AdminStats,
  AdminSubmissionListItem,
  ExportFormat,
  MetricsOverviewOut,
  StatusCounts,
  User,
} from '../../api/types'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { TriageSummaryText } from '../../components/ui/TriageSummaryText'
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
  todayIsoDate,
} from '../../utils/format'
import { clearRecentlyReviewed, readRecentlyReviewed } from '../../utils/recentlyReviewed'
import {
  buildAdminFilterParams,
  buildAdminListSearch,
  parseAdminListSearch,
  type AdminListFilterState,
} from '../../utils/reviewFilters'

const PAGE_SIZE = 20

const STATUS_TABS: { key: string; label: string; countKey: keyof StatusCounts }[] = [
  { key: 'all', label: '全部', countKey: 'all' },
  { key: 'pending_review', label: '待复核', countKey: 'pending_review' },
  { key: 'approved', label: '已通过', countKey: 'approved' },
  { key: 'rejected', label: '已退回', countKey: 'rejected' },
]

const SORT_OPTIONS: { value: string; label: string }[] = [
  { value: 'submitted_at', label: '提交时间' },
  { value: 'work_date', label: '记账日期' },
  { value: 'reviewed_at', label: '复核时间' },
  { value: 'created_at', label: '创建时间' },
  { value: 'updated_at', label: '更新时间' },
]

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
        <Metric label="低置信率" value={formatPercent(quality.low_confidence_rate)} />
        <Metric label="退回率" value={formatPercent(quality.rejection_rate)} />
        <Metric label="平均复核" value={formatWait(quality.avg_review_hours)} />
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

function MetricsOverview() {
  const { showToast } = useToast()
  const [range, setRange] = useState(readMetricsRange)
  const [metrics, setMetrics] = useState<MetricsOverviewOut | null>(null)
  const [loading, setLoading] = useState(true)
  const reqSeq = useRef(0)

  useEffect(() => {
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
        showToast(err instanceof ApiError ? err.message : '加载统计失败', 'error')
      } finally {
        if (seq === reqSeq.current) setLoading(false)
      }
    }
    void loadMetrics()
    return () => { reqSeq.current++ }
  }, [range, showToast])

  const selectRange = (value: MetricsRange) => {
    setRange(value)
    try {
      localStorage.setItem(METRICS_RANGE_KEY, value)
    } catch {
      // Range changes still work if browser storage is unavailable.
    }
  }
  const pending = (
    <p className="py-6 text-center text-xs text-slate-500">{loading ? '加载中…' : '加载统计失败'}</p>
  )

  return (
    <div className="mb-4 grid gap-4 lg:grid-cols-[3fr_2fr]">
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
        {metrics?.range === range ? <UsageMetrics usage={metrics.usage} /> : pending}
      </section>
      <section className="min-w-0 rounded-lg border border-slate-200 bg-white p-4">
        <h2 className="mb-3 flex h-8 items-center text-sm font-semibold text-slate-900">质量与吞吐</h2>
        {metrics?.range === range ? (
          <QualityMetrics quality={metrics.quality} throughput={metrics.throughput} />
        ) : pending}
      </section>
    </div>
  )
}

export function AdminSubmissionsPage() {
  const { showToast } = useToast()
  const { refreshBadgeCount } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const highlightId = (location.state as { highlightId?: number } | null)?.highlightId
  const [searchParams, setSearchParams] = useSearchParams()

  const filters = useMemo(() => parseAdminListSearch(searchParams), [searchParams])

  const [keywordInput, setKeywordInput] = useState(filters.keyword)
  useEffect(() => {
    setKeywordInput(filters.keyword)
  }, [filters.keyword])

  const [stats, setStats] = useState<AdminStats>({
    pending_review: 0,
    oldest_pending_hours: null,
    ocr_failed_images: 0,
    today_submitted: 0,
    approved: 0,
    rejected: 0,
  })
  const [statusCounts, setStatusCounts] = useState<StatusCounts>({
    all: 0,
    draft: 0,
    pending_review: 0,
    approved: 0,
    rejected: 0,
  })
  const [uploaders, setUploaders] = useState<User[]>([])

  const [recent, setRecent] = useState(readRecentlyReviewed)
  const [recentOpen, setRecentOpen] = useState(true)

  const reqSeq = useRef(0)
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState<AdminSubmissionListItem[]>([])
  const [total, setTotal] = useState(0)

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
      setSearchParams(buildAdminListSearch({ ...filters, ...patch }), options)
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

  const loadStatsAndUsers = useCallback(async () => {
    try {
      const [s, u] = await Promise.all([adminApi.getStats(), adminApi.listUsers('finance')])
      setStats(s)
      setUploaders(u)
    } catch {
      // Ignore secondary errors
    }
  }, [])

  const loadList = useCallback(async (silent = false) => {
    const seq = ++reqSeq.current
    if (!silent) setLoading(true)
    try {
      const res = await adminApi.listSubmissions({
        ...buildAdminFilterParams(filters),
        sort: filters.sort,
        order: filters.order,
        page: filters.page,
        page_size: PAGE_SIZE,
      })
      if (seq !== reqSeq.current) return
      const lastPage = Math.max(1, Math.ceil(res.total / PAGE_SIZE))
      if (filters.page > lastPage) {
        updateFilters({ page: lastPage }, { replace: true })
        return
      }
      setItems(res.items)
      setTotal(res.total)
      setStatusCounts(res.status_counts)
    } catch (err) {
      if (seq !== reqSeq.current) return
      if (!silent) {
        setItems([])
        setTotal(0)
      }
      showToast(err instanceof ApiError ? err.message : '加载审核列表失败', 'error')
    } finally {
      if (seq === reqSeq.current) setLoading(false)
    }
  }, [filters, showToast, updateFilters])

  useEffect(() => {
    void loadStatsAndUsers()
    void refreshBadgeCount()
  }, [loadStatsAndUsers, refreshBadgeCount])

  useEffect(() => {
    void loadList()
    return () => { reqSeq.current++ }
  }, [loadList])

  useEffect(() => {
    if (!highlightId || loading) return
    const clearHighlight = () => {
      navigate(location.pathname + location.search, { replace: true, state: null })
    }
    if (!items.some((item) => item.id === highlightId)) {
      clearHighlight()
      return
    }
    const timer = window.setTimeout(clearHighlight, 2000)
    return () => window.clearTimeout(timer)
  }, [highlightId, loading, items, location.pathname, location.search, navigate])

  const handleReset = () => {
    setKeywordInput('')
    setSearchParams(new URLSearchParams())
  }

  const executeExportFiltered = async (format: ExportFormat, includeNonApproved: boolean) => {
    const seq = reqSeq.current
    setExportingFormat(format)
    try {
      await adminApi.exportFiltered(buildAdminFilterParams(filters), format, includeNonApproved)
      showToast(format === 'xlsx' ? '已开始导出 Excel' : '已开始导出 CSV', 'success')
      if (seq === reqSeq.current) void loadList(true)
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导出失败', 'error')
    } finally {
      setExportingFormat(null)
    }
  }

  const handleExportFilteredClick = (format: ExportFormat) => {
    if (filters.status !== 'approved') {
      setExportIncludeNonApproved(filters.status !== 'all')
      setExportConfirmFormat(format)
      return
    }
    void executeExportFiltered(format, false)
  }

  const executeExportSingle = async (item: AdminSubmissionListItem, includeNonApproved: boolean) => {
    const seq = reqSeq.current
    setExportingRowId(item.id)
    try {
      await adminApi.exportSingle(item.id, 'xlsx', item.submission_no, includeNonApproved)
      showToast('已开始导出 Excel', 'success')
      if (seq === reqSeq.current) void loadList(true)
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导出失败', 'error')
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

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const today = todayIsoDate()
  const linkState = { fromSearch: location.search }
  const submittedDates = filters.date_field === 'submitted_at'
  const statusOnly = !filters.has_ocr_failed && !filters.date_from && !filters.date_to
  const segments = [
    {
      key: 'pending_review',
      label: '待复核',
      value: `${formatNumber(stats.pending_review)} 单`,
      active: statusOnly && filters.status === 'pending_review',
    },
    {
      key: 'today',
      label: '今日提交',
      value: formatNumber(stats.today_submitted),
      active: submittedDates && filters.date_from === today && filters.date_to === today &&
        filters.status === 'all' && !filters.has_ocr_failed,
    },
    {
      key: 'rejected',
      label: '退回待修改',
      value: formatNumber(stats.rejected),
      active: statusOnly && filters.status === 'rejected',
    },
    {
      key: 'failed',
      label: '识别失败',
      value: `${formatNumber(stats.ocr_failed_images)} 张`,
      active: filters.has_ocr_failed,
    },
  ] as const

  const handleKpiClick = ({ key, active }: typeof segments[number]) => {
    const todayOnly = !active && key === 'today'
    updateFilters({
      status: !active && (key === 'pending_review' || key === 'rejected') ? key : 'all',
      date_field: todayOnly ? 'submitted_at' : 'work_date',
      date_from: todayOnly ? today : '',
      date_to: todayOnly ? today : '',
      has_ocr_failed: !active && key === 'failed',
      page: 1,
    })
  }

  return (
    <div className="mx-auto max-w-[1440px] px-6 py-6">
      <h1 className="mb-4 text-lg font-semibold text-slate-900">审核总览</h1>

      <div className="mb-4 grid grid-cols-2 divide-x divide-slate-200 rounded-lg border border-slate-200 bg-white sm:grid-cols-4">
        {segments.map((segment) => (
          <button
            key={segment.key}
            type="button"
            onClick={() => handleKpiClick(segment)}
            aria-pressed={segment.active}
            className={`flex cursor-pointer flex-wrap items-baseline gap-x-2 px-4 py-3 text-left text-sm text-slate-600 transition-colors first:rounded-l-lg last:rounded-r-lg ${
              segment.active ? 'bg-blue-50 text-blue-700' : 'hover:bg-slate-50'
            }`}
          >
            <span>{segment.label}</span>
            <strong className="text-lg font-semibold tabular-nums">{segment.value}</strong>
            {segment.key === 'failed' && <span className="text-xs text-slate-500">含草稿</span>}
            {segment.key === 'pending_review' && (
              <span className={`text-xs tabular-nums ${(stats.oldest_pending_hours ?? 0) > 24 ? 'text-amber-700' : 'text-slate-500'}`}>
                最久 {formatWait(stats.oldest_pending_hours)}
              </span>
            )}
          </button>
        ))}
      </div>

      <MetricsOverview />

      {recent.length > 0 && (
        <section className="mb-4 rounded-lg border border-slate-200 bg-white text-xs">
          <div className="flex items-center justify-between px-4 py-2.5">
            <h2>
              <button
                type="button"
                aria-expanded={recentOpen}
                onClick={() => setRecentOpen((value) => !value)}
                className="flex cursor-pointer items-center gap-2 text-sm font-semibold text-slate-900 tabular-nums hover:text-blue-700"
              >
                本次已处理 {formatNumber(recent.length)}
                {recentOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
              </button>
            </h2>
            <button
              type="button"
              className="cursor-pointer text-slate-500 hover:text-slate-900"
              onClick={() => {
                clearRecentlyReviewed()
                setRecent([])
              }}
            >
              清空
            </button>
          </div>
          {recentOpen && (
            <ul className="max-h-56 divide-y divide-slate-100 overflow-y-auto border-t border-slate-100">
              {recent.map((entry) => {
                const to = `/admin/submissions/${entry.id}`
                const meta = STATUS_META[entry.action === 'approve' ? 'approved' : 'rejected']
                return (
                  <li key={entry.id} className="flex flex-wrap items-center gap-3 px-4 py-2">
                    <span className="font-mono text-slate-800 tabular-nums">{entry.submission_no}</span>
                    <Badge tone={meta.tone}>{meta.label}</Badge>
                    <time dateTime={entry.at} className="text-slate-500 tabular-nums">{formatDateTime(entry.at)}</time>
                    <Link to={to} state={linkState} className="ml-auto text-blue-700 hover:underline">查看</Link>
                    <Link to={to} state={{ ...linkState, openReopen: true }} className="text-blue-700 hover:underline">
                      撤销重开
                    </Link>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      )}

      {/* 4-Status Tab Bar */}
      <div className="mb-3 flex flex-wrap items-center gap-1.5 border-b border-slate-200">
        {STATUS_TABS.map((tab) => {
          const active = filters.status === tab.key
          const count = statusCounts[tab.countKey] ?? 0
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => updateFilters({ status: tab.key, page: 1 })}
              className={`inline-flex items-center gap-1.5 border-b-2 px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
                active
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-slate-600 hover:border-slate-300 hover:text-slate-900'
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[11px] tabular-nums ${
                  active ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-500'
                }`}
              >
                {formatNumber(count)}
              </span>
            </button>
          )
        })}
      </div>

      {/* Filter & export bar */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white p-3.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <select
            value={filters.uploader_id}
            onChange={(e) => updateFilters({ uploader_id: e.target.value, page: 1 })}
            aria-label="上传人筛选"
            className="h-8 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500"
          >
            <option value="">全部上传人</option>
            {uploaders.map((u) => (
              <option key={u.id} value={String(u.id)}>
                {u.display_name} ({u.username})
              </option>
            ))}
          </select>

          <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
            <span>{submittedDates ? '提交日期' : '记账日期'}</span>
            <input
              type="date"
              value={filters.date_from}
              onChange={(e) => updateFilters({ date_from: e.target.value, date_field: 'work_date', page: 1 })}
              aria-label="开始日期"
              className="h-8 rounded-md border border-slate-200 px-2 text-xs text-slate-700 tabular-nums focus:border-blue-500"
            />
            <span>至</span>
            <input
              type="date"
              value={filters.date_to}
              onChange={(e) => updateFilters({ date_to: e.target.value, date_field: 'work_date', page: 1 })}
              aria-label="结束日期"
              className="h-8 rounded-md border border-slate-200 px-2 text-xs text-slate-700 tabular-nums focus:border-blue-500"
            />
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={keywordInput}
              onChange={(e) => setKeywordInput(e.target.value)}
              aria-label="搜索单号或员工"
              placeholder="搜索单号或员工"
              className="h-8 w-44 rounded-md border border-slate-200 pr-2.5 pl-8 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500"
            />
          </div>

          <div className="inline-flex items-center gap-1">
            <select
              value={filters.sort}
              onChange={(e) => updateFilters({ sort: e.target.value, page: 1 })}
              aria-label="排序字段"
              className="h-8 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 focus:border-blue-500"
            >
              {SORT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  按{opt.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() =>
                updateFilters({ order: filters.order === 'desc' ? 'asc' : 'desc', page: 1 })
              }
              title={filters.order === 'desc' ? '切换升序' : '切换降序'}
              aria-label={filters.order === 'desc' ? '切换升序' : '切换降序'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900 cursor-pointer"
            >
              {filters.order === 'desc' ? (
                <ArrowDown className="h-3.5 w-3.5" />
              ) : (
                <ArrowUp className="h-3.5 w-3.5" />
              )}
            </button>
          </div>

          {filters.has_ocr_failed && (
            <button
              type="button"
              aria-label="取消仅识别失败筛选"
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-2 py-1 text-xs text-blue-700 hover:bg-blue-100"
              onClick={() => updateFilters({ has_ocr_failed: false, page: 1 })}
            >
              仅识别失败（已提交）<X className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 cursor-pointer"
          >
            <RotateCcw className="h-3 w-3" />
            重置
          </button>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            disabled={loading || total === 0 || exportingFormat !== null}
            loading={exportingFormat === 'xlsx'}
            onClick={() => handleExportFilteredClick('xlsx')}
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            <span className="tabular-nums">导出 Excel（{formatNumber(total)} 单）</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || total === 0 || exportingFormat !== null}
            loading={exportingFormat === 'csv'}
            onClick={() => handleExportFilteredClick('csv')}
          >
            <Download className="h-3.5 w-3.5" />
            CSV
          </Button>
        </div>
      </div>

      {/* Table */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <span>加载中…</span>
          </div>
        ) : items.length === 0 ? (
          <EmptyState title="没有符合条件的提交单" />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1220px] border-collapse text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium whitespace-nowrap text-slate-500">
                  <tr>
                    <th className="px-3 py-3">提交单号</th>
                    <th className="px-2 py-3">记账日期</th>
                    <th className="px-2 py-3">上传人</th>
                    <th className="px-2 py-3">单据 / 明细</th>
                    <th className="px-2 py-3 text-right">工资总额</th>
                    <th className="px-2 py-3 text-center">人工修正</th>
                    <th className="px-2 py-3 text-center">低置信度</th>
                    <th className="px-2 py-3">状态</th>
                    <th className="px-2 py-3">提交时间</th>
                    <th className="px-2 py-3">复核人</th>
                    <th className="px-2 py-3">复核时间</th>
                    <th className="px-2 py-3">复核意见</th>
                    <th className="px-3 py-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((item) => {
                    const meta = STATUS_META[item.status]
                    return (
                      <tr
                        key={item.id}
                        className={`transition-colors ${item.id === highlightId ? 'bg-blue-50' : 'hover:bg-slate-50/70'}`}
                      >
                        <td className="px-3 py-3 font-medium tabular-nums">
                          <Link
                            to={`/admin/submissions/${item.id}`}
                            state={linkState}
                            className="font-mono text-blue-600 tabular-nums whitespace-nowrap hover:underline"
                          >
                            {item.submission_no}
                          </Link>
                          {item.remark && (
                            <p
                              className="mt-0.5 max-w-36 truncate text-[11px] font-normal text-slate-400"
                              title={item.remark}
                            >
                              {item.remark}
                            </p>
                          )}
                        </td>
                        <td className="px-2 py-3 text-slate-700 tabular-nums whitespace-nowrap">
                          {formatWorkDate(item.work_date)}
                        </td>
                        <td className="px-2 py-3 text-slate-800 whitespace-nowrap">
                          <span className="block max-w-24 truncate" title={item.uploader_name}>{item.uploader_name}</span>
                        </td>
                        <td className="px-2 py-3 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                          <div>
                            {formatNumber(item.image_count)} 图
                            {item.sheet_count > 0 && ` (${formatNumber(item.sheet_count)} 单)`} ·{' '}
                            {formatNumber(item.record_count)} 条
                          </div>
                          <TriageSummaryText summary={item.triage_summary} />
                        </td>
                        <td className="px-2 py-3 text-right font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                          {formatMoney(item.total_amount)}
                        </td>
                        <td className="px-2 py-3 text-center whitespace-nowrap">
                          {item.manually_edited_count > 0 ? (
                            <Badge tone="violet" className="tabular-nums">
                              {formatNumber(item.manually_edited_count)} 处
                            </Badge>
                          ) : (
                            <span className="text-xs text-slate-400 tabular-nums">0</span>
                          )}
                        </td>
                        <td className="px-2 py-3 text-center whitespace-nowrap">
                          {item.low_confidence_count > 0 ? (
                            <Badge tone="amber" className="tabular-nums">
                              {formatNumber(item.low_confidence_count)} 条
                            </Badge>
                          ) : (
                            <span className="text-xs text-slate-400 tabular-nums">0</span>
                          )}
                        </td>
                        <td className="px-2 py-3 whitespace-nowrap">
                          <Badge tone={meta.tone}>{meta.label}</Badge>
                        </td>
                        <td className="px-2 py-3 text-xs text-slate-500 tabular-nums whitespace-nowrap">
                          {item.submitted_at ? formatDateTime(item.submitted_at) : (
                            <span className="text-slate-300">{EMPTY}</span>
                          )}
                        </td>
                        <td className="px-2 py-3 text-xs text-slate-700 whitespace-nowrap">
                          {item.reviewer_name ? (
                            <span className="block max-w-24 truncate" title={item.reviewer_name}>{item.reviewer_name}</span>
                          ) : (
                            <span className="text-slate-300">{EMPTY}</span>
                          )}
                        </td>
                        <td className="px-2 py-3 text-xs text-slate-500 tabular-nums whitespace-nowrap">
                          {item.reviewed_at ? (
                            formatDateTime(item.reviewed_at)
                          ) : (
                            <span className="text-slate-300">{EMPTY}</span>
                          )}
                        </td>
                        <td className="px-2 py-3 text-xs text-slate-600">
                          {item.review_comment ? (
                            <span
                              className="block max-w-24 truncate min-[1400px]:max-w-36"
                              title={item.review_comment}
                            >
                              {item.review_comment}
                            </span>
                          ) : (
                            <span className="text-slate-300">{EMPTY}</span>
                          )}
                        </td>
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="ghost"
                              loading={exportingRowId === item.id}
                              disabled={exportingRowId !== null}
                              onClick={() => handleExportSingleClick(item)}
                              title="导出 Excel"
                              aria-label="导出 Excel"
                            >
                              <FileSpreadsheet className="h-3.5 w-3.5" />
                            </Button>
                            <Link
                              to={`/admin/submissions/${item.id}`}
                              state={linkState}
                              className={`inline-flex h-7 items-center rounded-md border px-2 text-xs font-medium transition-colors ${
                                item.status === 'pending_review'
                                  ? 'border-transparent bg-blue-600 text-white hover:bg-blue-700'
                                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              {item.status === 'pending_review' ? '去复验' : '查看'}
                            </Link>
                          </div>
                          {item.exported_at && (
                            <p className="mt-0.5 text-xs text-slate-400 tabular-nums">
                              已导出 {formatDateTime(item.exported_at)}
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
                  disabled={filters.page <= 1}
                  onClick={() => updateFilters({ page: filters.page - 1 })}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  上一页
                </Button>
                <span className="px-2 tabular-nums">
                  {formatNumber(filters.page)} / {formatNumber(totalPages)}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={filters.page >= totalPages}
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
              disabled={filters.status !== 'all' && !exportIncludeNonApproved}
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
            <p>当前筛选包含未通过的单据。</p>
          </div>

          <label className="flex items-start gap-2 rounded-lg border border-slate-200 p-3 text-xs text-slate-700 cursor-pointer hover:bg-slate-50">
            <input
              type="checkbox"
              checked={exportIncludeNonApproved}
              onChange={(e) => setExportIncludeNonApproved(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded-md border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span>同时导出未通过的单据</span>
          </label>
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
              <p className="mt-1">该单据未通过复核，仍要导出？</p>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
