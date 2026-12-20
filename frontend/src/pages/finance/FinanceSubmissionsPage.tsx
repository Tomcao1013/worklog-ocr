import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Loader2,
  Plus,
  RotateCcw,
  Search,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { financeApi } from '../../api/endpoints'
import type {
  FinanceSubmissionListItem,
  StatusCounts,
  SubmissionStatus,
} from '../../api/types'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { useToast } from '../../components/ui/Toast'
import { TriageSummaryText } from '../../components/ui/TriageSummaryText'
import { useAuth } from '../../stores/auth'
import { EMPTY, formatDateTime, formatMoney, formatNumber, formatWorkDate, STATUS_META } from '../../utils/format'

type TabValue = '' | SubmissionStatus

const TABS: { value: TabValue; label: string }[] = [
  { value: '', label: '全部' },
  { value: 'draft', label: '草稿' },
  { value: 'rejected', label: '已退回' },
  { value: 'pending_review', label: '待复核' },
  { value: 'approved', label: '已通过' },
]

const PAGE_SIZE = 20

export function FinanceSubmissionsPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const { showToast } = useToast()
  const { refreshBadgeCount } = useAuth()

  const initialStatus = (searchParams.get('status') || '') as TabValue
  const initialKeyword = searchParams.get('keyword') || ''
  const initialDateFrom = searchParams.get('date_from') || ''
  const initialDateTo = searchParams.get('date_to') || ''
  const initialPage = Math.max(1, Number.parseInt(searchParams.get('page') || '1', 10) || 1)

  const [status, setStatus] = useState<TabValue>(
    TABS.some((t) => t.value === initialStatus) ? initialStatus : '',
  )
  const [keywordInput, setKeywordInput] = useState(initialKeyword)
  const [keyword, setKeyword] = useState(initialKeyword)
  const [dateFrom, setDateFrom] = useState(initialDateFrom)
  const [dateTo, setDateTo] = useState(initialDateTo)
  const [page, setPage] = useState(initialPage)
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState<FinanceSubmissionListItem[]>([])
  const [total, setTotal] = useState(0)
  const [exportingId, setExportingId] = useState<number | null>(null)
  const [counts, setCounts] = useState<StatusCounts>({
    all: 0,
    draft: 0,
    pending_review: 0,
    approved: 0,
    rejected: 0,
  })

  const isFirstKeywordRender = useRef(true)
  const reqSeq = useRef(0)

  useEffect(() => {
    if (isFirstKeywordRender.current) {
      isFirstKeywordRender.current = false
      return
    }
    const timer = window.setTimeout(() => {
      const trimmed = keywordInput.trim()
      setKeyword(trimmed)
      setPage(1)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [keywordInput])

  useEffect(() => {
    const next = new URLSearchParams()
    if (status) next.set('status', status)
    if (keyword) next.set('keyword', keyword)
    if (dateFrom) next.set('date_from', dateFrom)
    if (dateTo) next.set('date_to', dateTo)
    if (page > 1) next.set('page', String(page))
    setSearchParams(next, { replace: true })
  }, [status, keyword, dateFrom, dateTo, page, setSearchParams])

  const fetchList = useCallback(
    async (silent = false) => {
      const seq = ++reqSeq.current
      if (!silent) setLoading(true)
      try {
        const res = await financeApi.listSubmissions({
          status,
          keyword: keyword || undefined,
          date_from: dateFrom || undefined,
          date_to: dateTo || undefined,
          page,
          page_size: PAGE_SIZE,
        })
        if (seq !== reqSeq.current) return
        setItems(res.items)
        setTotal(res.total)
        setCounts(res.status_counts)
      } catch (err) {
        if (seq !== reqSeq.current) return
        if (!silent) {
          showToast(err instanceof ApiError ? err.message : '加载提交记录失败', 'error')
        }
      } finally {
        if (seq === reqSeq.current) setLoading(false)
      }
    },
    [status, keyword, dateFrom, dateTo, page, showToast],
  )

  useEffect(() => {
    void fetchList()
    void refreshBadgeCount()
    return () => { reqSeq.current++ }
  }, [fetchList, refreshBadgeCount])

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
    setPage(1)
  }

  const handleResetFilters = () => {
    setKeywordInput('')
    setKeyword('')
    setDateFrom('')
    setDateTo('')
    setPage(1)
  }

  const handleExport = async (item: FinanceSubmissionListItem) => {
    const seq = reqSeq.current
    setExportingId(item.id)
    try {
      await financeApi.exportSubmission(item.id, 'xlsx', item.submission_no)
      if (seq === reqSeq.current) void fetchList(true)
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导出失败，请稍后重试', 'error')
    } finally {
      setExportingId((prev) => (prev === item.id ? null : prev))
    }
  }

  const hasFilters = Boolean(keywordInput || dateFrom || dateTo)
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  return (
    <div className="mx-auto max-w-7xl px-6 py-6">
      <div className="mb-5 flex items-center justify-between">
        <h1 className="text-lg font-semibold text-slate-900">我的提交</h1>
        <Button onClick={() => navigate('/finance/workbench')}>
          <Plus className="h-4 w-4" />
          新建上传
        </Button>
      </div>

      {/* Status tabs */}
      <div className="mb-4 flex items-center gap-1 border-b border-slate-200">
        {TABS.map((tab) => {
          const active = status === tab.value
          const count = tab.value === '' ? counts.all : counts[tab.value]
          return (
            <button
              key={tab.value || 'all'}
              type="button"
              onClick={() => handleTabChange(tab.value)}
              className={`relative flex items-center gap-1.5 px-3.5 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                active ? 'text-blue-600' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <span>{tab.label}</span>
              {tab.value === 'rejected' && count > 0 ? (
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
      <div className="mb-4 flex flex-wrap items-center gap-2.5">
        <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={keywordInput}
            onChange={(e) => setKeywordInput(e.target.value)}
            placeholder="搜索单号 / 备注"
            aria-label="搜索单号或备注"
            className="h-9 w-full rounded-md border border-slate-200 bg-white pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 focus:outline-none"
          />
        </div>
        <div className="flex items-center gap-1.5">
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
        <Button
          size="sm"
          variant="outline"
          disabled={!hasFilters}
          onClick={handleResetFilters}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          重置
        </Button>
      </div>

      {/* Table card */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <span>加载中…</span>
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            title="还没有提交"
            action={
              <Button size="sm" onClick={() => navigate('/finance/workbench')}>
                <Plus className="h-4 w-4" />
                新建上传
              </Button>
            }
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] border-collapse text-left text-sm whitespace-nowrap">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <tr>
                    <th className="px-4 py-3">提交单号</th>
                    <th className="px-4 py-3">记账日期</th>
                    <th className="px-4 py-3">单据 / 明细</th>
                    <th className="px-4 py-3 text-right">工资总额</th>
                    <th className="px-4 py-3">状态</th>
                    <th className="px-4 py-3">提交时间</th>
                    <th className="px-4 py-3">备注 / 退回原因</th>
                    <th className="px-4 py-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((item) => {
                    const meta = STATUS_META[item.status]
                    const isRejected = item.status === 'rejected'
                    return (
                      <tr key={item.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3 font-mono tabular-nums font-medium">
                          <Link
                            to={`/finance/workbench/${item.id}`}
                            className="text-blue-600 hover:underline"
                          >
                            {item.submission_no}
                          </Link>
                        </td>
                        <td className="px-4 py-3 text-slate-700 tabular-nums">{formatWorkDate(item.work_date)}</td>
                        <td className="px-4 py-3 text-xs text-slate-600 tabular-nums">
                          <div>
                            {formatNumber(item.image_count)} 图
                            {item.sheet_count > 0 && ` (${formatNumber(item.sheet_count)} 单)`} · {formatNumber(item.record_count)} 条
                          </div>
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
                          {isRejected && item.review_comment ? (
                            <p className="truncate text-xs font-medium text-rose-700" title={item.review_comment}>
                              退回：{item.review_comment}
                            </p>
                          ) : item.remark ? (
                            <p className="truncate text-xs text-slate-500" title={item.remark}>
                              {item.remark}
                            </p>
                          ) : (
                            <span className="text-xs text-slate-300">{EMPTY}</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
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
                              onClick={() => navigate(`/finance/workbench/${item.id}`)}
                            >
                              {isRejected ? '修改重提' : item.status === 'draft' ? '继续编辑' : '查看'}
                            </Button>
                          </div>
                          {item.status === 'approved' && item.exported_at && (
                            <div className="mt-1 text-xs text-slate-400 tabular-nums">
                              已导出 {formatDateTime(item.exported_at)}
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
                    disabled={page <= 1}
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
                    disabled={page >= totalPages}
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
    </div>
  )
}
