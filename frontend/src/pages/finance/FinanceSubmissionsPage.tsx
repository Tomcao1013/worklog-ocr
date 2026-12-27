import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Plus,
  X,
  Search,
} from 'lucide-react'
import { fetchAuthenticatedBlobUrl, translateError } from '../../api/client'
import { confirmMockExport, filesApi, financeApi, formatExportReceipt } from '../../api/endpoints'
import type {
  FinanceSubmissionListItem,
  StatusCounts,
  SubmissionStatus,
} from '../../api/types'
import { PageFrame } from '../../components/layout/PageFrame'
import { saveListPosition, takeListPosition, SORT_LABELS } from '../../utils/reviewFilters'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { SortableTh } from '../../components/ui/SortableTh'
import { useToast } from '../../components/ui/Toast'
import { TriageSummaryText } from '../../components/ui/TriageSummaryText'
import { useAuth } from '../../stores/auth'
import { EMPTY, formatDateTime, formatMoney, formatNumber, formatWorkDate, STATUS_META } from '../../utils/format'

type TabValue = '' | SubmissionStatus

const TABS: { value: TabValue; label: string }[] = [
  { value: '', label: '全部' },
  { value: 'draft', label: '草稿' },
  { value: 'rejected', label: '已退回' },
  { value: 'pending_review', label: '待审核' },
  { value: 'approved', label: '已通过' },
]

const PAGE_SIZE = 20
const SORT_KEYS = ['submission_no', 'work_date', 'submitted_at', 'total_amount'] as const

function FirstImagePreview({ imageId, rev, anchor }: { imageId: number; rev: number; anchor: DOMRect }) {
  const [src, setSrc] = useState<string | null>(null)
  const [variant, setVariant] = useState<'thumb' | 'proc' | 'error'>('thumb')
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (variant === 'error') return
    const controller = new AbortController()
    const { signal } = controller
    let url: string | undefined
    const timer = window.setTimeout(async () => {
      setVisible(true)
      try {
        url = await fetchAuthenticatedBlobUrl(`${filesApi.imageUrl(imageId, variant)}&v=${rev}`, signal)
        if (signal.aborted) URL.revokeObjectURL(url)
        else setSrc(url)
      } catch {
        if (!signal.aborted) setVariant(variant === 'thumb' ? 'proc' : 'error')
      }
    }, variant === 'thumb' ? 250 : 0)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [imageId, rev, variant])

  if (!visible) return null
  return <div className="pointer-events-none fixed z-50 w-52 rounded-lg border border-slate-200 bg-white p-1.5 text-center font-sans text-xs text-slate-500 shadow-lg"
    style={{ left: Math.max(8, Math.min(anchor.right + 8, window.innerWidth - 216)), top: Math.max(8, Math.min(anchor.top, window.innerHeight - 264)) }}>
    {src ? <img src={src} alt="首张单据预览" className="max-h-60 w-full rounded object-contain"
      onError={() => { setSrc(null); setVariant(variant === 'thumb' ? 'proc' : 'error') }} />
      : variant === 'error' ? '暂无预览' : '加载中…'}
  </div>
}

export function FinanceSubmissionsPage() {
  const { user } = useAuth()
  return user && <FinanceList key={user.id} userId={user.id} />
}

function FinanceList({ userId }: { userId: number }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const location = useLocation()
  // 工作台的返回按钮只回传 listSearch；浏览器后退则使用原历史键。
  const [returnKey] = useState(() => searchParams.get('returnKey') || location.key)
  const [highlightId, setHighlightId] = useState<number>()
  const navigate = useNavigate()
  const { showToast } = useToast()
  const { refreshBadgeCount, refreshUser, user } = useAuth()
  const uploadLabel = user?.is_mock_mode ? '新建工单（模拟数据）' : '新建工单'

  const initialStatus = (searchParams.get('status') || '') as TabValue
  const initialKeyword = searchParams.get('keyword') || ''
  const initialDateFrom = searchParams.get('date_from') || ''
  const initialDateTo = searchParams.get('date_to') || ''
  const initialPage = Math.max(1, Number.parseInt(searchParams.get('page') || '1', 10) || 1)

  const [status, setStatus] = useState<TabValue>(
    TABS.some((t) => t.value === initialStatus) ? initialStatus : '',
  )
  const [unexported, setUnexported] = useState(initialStatus === 'approved' && searchParams.get('exported') === 'false')
  const [issues, setIssues] = useState(searchParams.get('issues') === 'true')
  const [incomplete, setIncomplete] = useState(searchParams.get('incomplete') === 'true')
  const [sort, setSort] = useState(SORT_KEYS.find(key => key === searchParams.get('sort')))
  const [order, setOrder] = useState<'asc' | 'desc'>(searchParams.get('order') === 'desc' ? 'desc' : 'asc')
  const [loadError, setLoadError] = useState('')
  const [keywordInput, setKeywordInput] = useState(initialKeyword)
  const [keyword, setKeyword] = useState(initialKeyword)
  const [dateFrom, setDateFrom] = useState(initialDateFrom)
  const [dateTo, setDateTo] = useState(initialDateTo)
  const [page, setPage] = useState(initialPage)
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState<FinanceSubmissionListItem[]>([])
  const [total, setTotal] = useState(0)
  const [preview, setPreview] = useState<{ item: FinanceSubmissionListItem; anchor: DOMRect } | null>(null)
  const [exportRevision, setExportRevision] = useState(0)
  const [exportingId, setExportingId] = useState<number | null>(null)
  const [counts, setCounts] = useState<StatusCounts>({
    all: 0,
    draft: 0,
    pending_review: 0,
    approved: 0,
    rejected: 0,
  })

  const returnParams = new URLSearchParams(searchParams)
  returnParams.set('returnKey', location.key)
  const listState = {
    listSearch: `?${returnParams}`,
    queueIds: items.filter(item => item.status === 'draft' || item.status === 'rejected').map(item => item.id),
  }
  const reqSeq = useRef(0)
  function remember(id: number) {
    saveListPosition(userId, `finance:${location.key}`, window.scrollY, id)
  }

  useEffect(() => {
    if (loading || loadError) return
    const saved = takeListPosition(userId, `finance:${returnKey}`)
    if (!saved) return
    window.scrollTo(0, saved.scrollY)
    if (document.getElementById(`submission-${saved.targetId}`)) setHighlightId(saved.targetId)
  }, [loading, loadError, userId, returnKey])

  useEffect(() => {
    if (!highlightId) return
    const timer = window.setTimeout(() => setHighlightId(undefined), 2000)
    return () => window.clearTimeout(timer)
  }, [highlightId])

  useEffect(() => {
    if (keywordInput.trim() === keyword) return
    const timer = window.setTimeout(() => {
      const trimmed = keywordInput.trim()
      setKeyword(trimmed)
      setPage(1)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [keywordInput, keyword])

  useEffect(() => {
    const next = new URLSearchParams()
    if (status) next.set('status', status)
    if (unexported) next.set('exported', 'false')
    if (issues) next.set('issues', 'true')
    if (incomplete) next.set('incomplete', 'true')
    if (sort) {
      next.set('sort', sort)
      next.set('order', order)
    }
    if (keyword) next.set('keyword', keyword)
    if (dateFrom) next.set('date_from', dateFrom)
    if (dateTo) next.set('date_to', dateTo)
    if (page > 1) next.set('page', String(page))
    if (next.toString() !== searchParams.toString()) setSearchParams(next, { replace: true })
  }, [status, unexported, issues, incomplete, sort, order, keyword, dateFrom, dateTo, page, searchParams, setSearchParams])

  const fetchList = useCallback(
    async (silent = false) => {
      const seq = ++reqSeq.current
      if (!silent) setLoading(true)
      try {
        // The API only supports status, keyword and date filters. Apply the rest before pagination.
        const local = unexported || issues || incomplete || !!sort
        const params = {
          status, keyword: keyword || undefined,
          date_from: dateFrom || undefined, date_to: dateTo || undefined,
          page_size: local ? 100 : PAGE_SIZE,
        }
        const res = await financeApi.listSubmissions({ ...params, page: local ? 1 : page })
        if (seq !== reqSeq.current) return
        let rows = res.items
        let count = res.total
        if (local) {
          const matchesFilter = (item: FinanceSubmissionListItem) =>
            (!unexported || !item.exported_at) &&
            (!issues || item.ocr_failed_count > 0 || (item.triage_summary.red ?? 0) > 0 || (item.triage_summary.yellow ?? 0) > 0) &&
            (!incomplete || item.verified_count < item.record_count)
          const matches = rows.filter(matchesFilter)
          for (let p = 2; (p - 1) * params.page_size < res.total; p++) {
            const next = await financeApi.listSubmissions({ ...params, page: p })
            if (seq !== reqSeq.current) return
            matches.push(...next.items.filter(matchesFilter))
          }
          if (sort) {
            matches.sort((a, b) => {
              const left = a[sort], right = b[sort]
              if (left === right) return 0
              if (left == null) return 1
              if (right == null) return -1
              return (left < right ? -1 : 1) * (order === 'asc' ? 1 : -1)
            })
          }
          count = matches.length
          rows = matches.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
        }
        const lastPage = Math.max(1, Math.ceil(count / PAGE_SIZE))
        if (page > lastPage) {
          reqSeq.current++
          setLoading(true)
          setPage(lastPage)
          return
        }
        setLoadError('')
        setItems(rows)
        setTotal(count)
        setCounts(res.status_counts)
      } catch (err) {
        if (seq !== reqSeq.current) return
        setLoadError(translateError(err) || '请检查网络连接后重试。')
      } finally {
        if (seq === reqSeq.current) setLoading(false)
      }
    },
    [status, unexported, issues, incomplete, sort, order, keyword, dateFrom, dateTo, page],
  )

  useEffect(() => {
    void fetchList()
    void refreshBadgeCount()
    return () => { reqSeq.current++ }
  }, [fetchList, refreshBadgeCount, exportRevision])

  useEffect(() => {
    const onFocus = () => {
      if (!document.hidden) {
        void fetchList(true)
        void refreshBadgeCount()
      }
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [fetchList, refreshBadgeCount])

  const shouldPoll = items.some(
    (item) => item.status === 'pending_review' || item.ocr_processing_count > 0,
  )

  useEffect(() => {
    if (!shouldPoll) return
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void fetchList(true)
        void refreshBadgeCount()
      }
    }, 15_000)
    return () => window.clearInterval(timer)
  }, [shouldPoll, fetchList, refreshBadgeCount])

  const handleTabChange = (next: TabValue) => {
    setStatus(next)
    if (next !== 'approved') setUnexported(false)
    setPage(1)
  }

  const handleResetFilters = () => {
    setStatus('')
    setUnexported(false)
    setIssues(false)
    setIncomplete(false)
    setSort(undefined)
    setKeywordInput('')
    setKeyword('')
    setDateFrom('')
    setDateTo('')
    setPage(1)
  }

  const handleExport = async (item: FinanceSubmissionListItem) => {
    setExportingId(item.id)
    try {
      if (user?.is_mock_mode && !confirmMockExport()) return
      const receipt = await financeApi.exportSubmission(item.id, 'xlsx', item.submission_no, user?.is_mock_mode || undefined, refreshUser)
      showToast(formatExportReceipt(receipt), 'success', { duration: 6000 })
      setExportRevision(n => n + 1)
    } catch (err) {
      showToast(translateError(err), 'error')
    } finally {
      setExportingId((prev) => (prev === item.id ? null : prev))
    }
  }

  const sortable = {
    activeSort: sort ?? '', order,
    onSort(key: string) {
      setSort(SORT_KEYS.find(value => value === key))
      setOrder(sort === key && order === 'asc' ? 'desc' : 'asc')
      setPage(1)
    },
  }
  const hasConditions = Boolean(keyword || dateFrom || dateTo || unexported || issues || incomplete)
  const chips: [string, () => void][] = []
  if (status) chips.push([STATUS_META[status].label, () => handleTabChange('')])
  if (keyword) chips.push([`搜索：${keyword}`, () => { setKeywordInput(''); setKeyword('') }])
  if (dateFrom) chips.push([`记账自 ${dateFrom}`, () => setDateFrom('')])
  if (dateTo) chips.push([`记账至 ${dateTo}`, () => setDateTo('')])
  if (unexported) chips.push(['未导出', () => setUnexported(false)])
  if (issues) chips.push(['有异常或失败', () => setIssues(false)])
  if (incomplete) chips.push(['未核对完', () => setIncomplete(false)])
  if (sort) {
    const label = sort === 'submission_no' ? '单号' : sort === 'total_amount' ? '工资总额' : SORT_LABELS[sort]
    chips.push([`${label} · ${order === 'asc' ? '升序' : '降序'}`, () => setSort(undefined)])
  }
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  return (
    <PageFrame variant="list">
      <div className="mb-5 flex items-center justify-between">
        <h1 className="wl-page-title">我的提交</h1>
        <Button onClick={() => navigate('/finance/workbench', { state: listState })}>
          <Plus className="h-4 w-4" />
          {uploadLabel}
        </Button>
      </div>

      {/* Status tabs */}
      <div className="mb-3 flex flex-wrap items-center gap-1.5 border-b border-slate-200">
        {TABS.map((tab) => {
          const active = status === tab.value
          const count = tab.value === '' ? counts.all : counts[tab.value]
          return (
            <button
              key={tab.value || 'all'}
              type="button"
              aria-pressed={active}
              onClick={() => handleTabChange(tab.value)}
              className={`relative flex items-center gap-1.5 px-3.5 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                active ? 'text-blue-600' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <span>{tab.label}</span>
              {loading || loadError ? <span className="text-xs text-slate-400">—</span> : tab.value === 'rejected' && count > 0 ? (
                <span className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-rose-600 px-1 text-[11px] font-semibold text-white tabular-nums">
                  {formatNumber(count)}
                </span>
              ) : (
                <span className="text-xs text-slate-400 tabular-nums">{formatNumber(count)}</span>
              )}
              {active && <span className="absolute right-0 bottom-0 left-0 h-0.5 bg-blue-600" />}
            </button>
          )
        })}
      </div>

      {/* Search & date range filter bar */}
      <div className="wl-panel mb-5 flex flex-wrap items-center gap-2.5">
        <div className="relative min-w-[150px] flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            value={keywordInput}
            onChange={(e) => setKeywordInput(e.target.value)}
            placeholder="搜索单号、备注、工号、姓名、品名或原始单号…"
            aria-label="搜索单号、备注、工号、姓名、品名或原始单号"
            className="h-9 w-full rounded-md border border-slate-200 bg-white pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 focus:outline-none"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm text-slate-700">记账日期</span>
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => {
              setDateFrom(e.target.value)
              setPage(1)
            }}
            aria-label="开始日期"
            className="h-9 rounded-md border border-slate-200 bg-white px-2.5 text-sm text-slate-700 tabular-nums focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 focus:outline-none"
          />
          <span className="text-xs text-slate-400">至</span>
          <input
            type="date"
            value={dateTo}
            onChange={(e) => {
              setDateTo(e.target.value)
              setPage(1)
            }}
            aria-label="结束日期"
            className="h-9 rounded-md border border-slate-200 bg-white px-2.5 text-sm text-slate-700 tabular-nums focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 focus:outline-none"
          />
        </div>
        {([
          ['未导出', unexported, setUnexported],
          ['有异常或失败', issues, setIssues],
          ['未核对完', incomplete, setIncomplete],
        ] as const).map(([label, active, toggle]) => (
          <button
            key={label}
            type="button"
            aria-pressed={active}
            onClick={() => {
              toggle(!active)
              if (toggle === setUnexported && !active) setStatus('approved')
              setPage(1)
            }}
            className={`cursor-pointer rounded-full border px-2.5 py-1.5 text-xs ${active
              ? 'border-blue-200 bg-blue-50 text-blue-700'
              : 'border-slate-200 bg-white text-slate-600 hover:border-blue-300'}`}
          >{label}</button>
        ))}
        <div className="flex w-full flex-wrap items-center gap-2 text-[13px] text-slate-600">
          <span role="status">当前筛选 · {loading ? (items.length ? '更新中…' : '加载中…') : loadError ? '加载失败' : `${formatNumber(total)} 单`}</span>
          {!dateFrom && !dateTo && <span>全日期</span>}
          {chips.map(([label, clear]) => (
            <button key={label} aria-label={`清除${label}`} className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md bg-blue-50 px-2 py-1 text-blue-700 hover:bg-blue-100"
              onClick={() => { clear(); setPage(1) }}>
              <span className="truncate">{label}</span><X size={14} />
            </button>
          ))}
          {chips.length > 0 && <Button variant="ghost" onClick={handleResetFilters}>清除全部</Button>}
        </div>
      </div>

      {/* Table card */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        {loading && !items.length ? (
          <div className="space-y-4 p-4 motion-safe:animate-pulse" aria-hidden="true">
            {[1, 2, 3, 4].map(n => <div key={n} className="h-9 rounded bg-slate-100" />)}
          </div>
        ) : loadError && !loading ? (
          <EmptyState tone="error" title="无法加载工单列表" description={loadError} action={<Button size="sm" onClick={() => void fetchList()}>重试</Button>} />
        ) : !items.length && status === 'rejected' && !hasConditions ? (
          <EmptyState title="当前没有被退回的工单" />
        ) : !items.length && (status || hasConditions) ? (
          <EmptyState title="没有符合条件的工单" action={<Button size="sm" onClick={handleResetFilters}>清除筛选</Button>} />
        ) : items.length === 0 ? (
          <EmptyState
            title="还没有工单记录"
            action={
              <Button size="sm" onClick={() => navigate('/finance/workbench', { state: listState })}>
                <Plus className="h-4 w-4" />
                {uploadLabel}
              </Button>
            }
          />
        ) : (
          <>
            <div className="overflow-x-auto" aria-busy={loading} inert={loading}>
              <table className="wl-table w-full min-w-[820px] border-collapse text-left whitespace-nowrap tabular-nums">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <tr>
                    <SortableTh {...sortable} label="提交单号" sortKey="submission_no" />
                    <SortableTh {...sortable} label="记账日期" sortKey="work_date" />
                    <th className="px-4 py-3">单据 / 明细</th>
                    <SortableTh {...sortable} label="工资总额" sortKey="total_amount" align="right" />
                    <th className="px-4 py-3">状态</th>
                    <SortableTh {...sortable} label="提交时间" sortKey="submitted_at" />
                    <th className="px-4 py-3">备注</th>
                    <th className="px-4 py-3 text-right">退回原因 / 操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((item) => {
                    const meta = STATUS_META[item.status]
                    const isRejected = item.status === 'rejected'
                    return (
                      <tr
                        key={item.id}
                        id={`submission-${item.id}`}
                        className={`cursor-pointer ${item.id === highlightId ? 'bg-blue-50' : 'hover:bg-slate-50/70'}`}
                        onClick={event => {
                          if ((event.target as Element).closest('button, a')) return
                          remember(item.id)
                          navigate(`/finance/workbench/${item.id}`, { state: listState })
                        }}
                      >
                        <td className="px-4 py-3 font-mono tabular-nums font-medium">
                          <Link
                            to={`/finance/workbench/${item.id}`}
                            state={listState}
                            onClick={() => remember(item.id)}
                            className="text-blue-600 hover:underline"
                            onMouseEnter={e => {
                              if (item.first_image_id != null) setPreview({ item, anchor: e.currentTarget.getBoundingClientRect() })
                            }}
                            onMouseLeave={() => setPreview(null)}
                          >
                            {item.submission_no}
                          </Link>
                          {preview?.item === item && item.first_image_id != null && (
                            <FirstImagePreview imageId={item.first_image_id} rev={item.first_image_rev ?? 1} anchor={preview.anchor} />
                          )}
                        </td>
                        <td className="px-4 py-3 text-slate-700 tabular-nums">{formatWorkDate(item.work_date)}</td>
                        <td className="px-4 py-3 text-xs text-slate-600 tabular-nums">
                          <div>
                            {formatNumber(item.image_count)} 图
                            {item.sheet_count > 0 && ` (${formatNumber(item.sheet_count)} 单)`} · {formatNumber(item.record_count)} 条
                          </div>
                          {item.record_count > 0 && (
                            <div className="mt-1 flex items-center gap-2">
                              <div className="h-1 w-16 overflow-hidden rounded-full bg-slate-200">
                                <div
                                  className={`h-full ${item.verified_count === item.record_count ? 'bg-emerald-500' : 'bg-blue-500'}`}
                                  style={{ width: `${100 * item.verified_count / item.record_count}%` }}
                                />
                              </div>
                              已核 {item.verified_count}/{item.record_count}
                            </div>
                          )}
                          <TriageSummaryText summary={item.triage_summary} />
                        </td>
                        <td className="px-4 py-3 text-right font-semibold text-slate-900 tabular-nums">
                          {formatMoney(item.total_amount)}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone={meta.tone}>{meta.label}</Badge>
                            {item.ocr_failed_count > 0 && (
                              <Badge tone="rose" size="xs">
                                识别失败 {formatNumber(item.ocr_failed_count)}
                              </Badge>
                            )}
                            {item.ocr_processing_count > 0 && (
                              <Badge tone="blue" size="xs">
                                识别中 {formatNumber(item.ocr_processing_count)}
                              </Badge>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-500 tabular-nums">
                          {item.status === 'draft' || !item.submitted_at
                            ? <span className="text-slate-300">{EMPTY}</span>
                            : formatDateTime(item.submitted_at)}
                        </td>
                        <td className="max-w-xs px-4 py-3">
                          {item.remark ? (
                            <p className="truncate text-xs text-slate-500" title={item.remark}>
                              {item.remark}
                            </p>
                          ) : (
                            <span className="text-xs text-slate-300">{EMPTY}</span>
                          )}
                        </td>
                        <td className="max-w-xs px-4 py-3 text-right">
                          {isRejected && item.review_comment && <p className="mb-1 min-w-40 text-xs font-medium whitespace-normal wrap-anywhere text-rose-700">
                            退回原因：{item.review_comment}
                          </p>}
                          <div className="flex items-center justify-end gap-1.5">
                            {item.status === 'approved' && (
                              <Button
                                size="xs"
                                variant="outline"
                                loading={exportingId === item.id}
                                onClick={() => void handleExport(item)}
                              >
                                <Download className="h-3.5 w-3.5" />
                                导出
                              </Button>
                            )}
                            <Button
                              size="xs"
                              variant={isRejected ? 'danger' : item.status === 'draft' ? 'outline' : 'ghost'}
                              onClick={() => { remember(item.id); navigate(`/finance/workbench/${item.id}`, { state: listState }) }}
                            >
                              {isRejected ? '修改重提' : item.status === 'draft' ? '继续编辑' : '查看'}
                            </Button>
                          </div>
                          {item.status === 'approved' && (
                            <div className="mt-1 text-xs text-slate-600 tabular-nums">
                              {item.export_stale || (item.exported_at && item.reviewed_at && item.exported_at < item.reviewed_at)
                                ? '数据已变更，请重新导出' : item.exported_at ? `已导出 ${formatDateTime(item.exported_at)}` : '未导出'}
                            </div>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            {totalPages > 1 && (
              <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3 text-xs text-slate-500">
                <span className="tabular-nums">共 {formatNumber(total)} 条记录</span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={loading || page <= 1}
                    onClick={() => setPage((p) => p - 1)}
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    上一页
                  </Button>
                  <span className="px-2 tabular-nums">
                    {formatNumber(page)} / {formatNumber(totalPages)}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={loading || page >= totalPages}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    下一页
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </PageFrame>
  )
}
