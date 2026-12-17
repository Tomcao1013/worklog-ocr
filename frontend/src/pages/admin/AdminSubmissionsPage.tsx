import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileSearch,
  Loader2,
  RotateCcw,
  Search,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { adminApi } from '../../api/endpoints'
import type { AdminStats, AdminSubmissionListItem, User } from '../../api/types'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { useToast } from '../../components/ui/Toast'
import { useAuth } from '../../stores/auth'
import { formatDateTime, STATUS_META, todayIsoDate } from '../../utils/format'

const PAGE_SIZE = 20

export function AdminSubmissionsPage() {
  const { showToast } = useToast()
  const { refreshBadgeCount } = useAuth()

  const [stats, setStats] = useState<AdminStats>({
    pending_review: 0,
    today_submitted: 0,
    approved: 0,
    rejected: 0,
  })
  const [uploaders, setUploaders] = useState<User[]>([])

  // Filters (default: pending_review per UI_UX_DESIGN.md)
  const [status, setStatus] = useState<string>('pending_review')
  const [uploaderId, setUploaderId] = useState<string>('')
  const [dateFrom, setDateFrom] = useState<string>('')
  const [dateTo, setDateTo] = useState<string>('')
  const [keywordInput, setKeywordInput] = useState<string>('')
  const [keyword, setKeyword] = useState<string>('')
  const [page, setPage] = useState(1)

  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [items, setItems] = useState<AdminSubmissionListItem[]>([])
  const [total, setTotal] = useState(0)

  // Debounce keyword
  useEffect(() => {
    const t = window.setTimeout(() => {
      setKeyword(keywordInput.trim())
      setPage(1)
    }, 300)
    return () => window.clearTimeout(t)
  }, [keywordInput])

  const loadStatsAndUsers = useCallback(async () => {
    try {
      const [s, u] = await Promise.all([adminApi.getStats(), adminApi.listUsers('finance')])
      setStats(s)
      setUploaders(u)
    } catch {
      // Ignore secondary errors
    }
  }, [])

  const loadList = useCallback(async () => {
    setLoading(true)
    try {
      const res = await adminApi.listSubmissions({
        status,
        uploader_id: uploaderId || undefined,
        date_from: dateFrom || undefined,
        date_to: dateTo || undefined,
        keyword: keyword || undefined,
        page,
        page_size: PAGE_SIZE,
      })
      setItems(res.items)
      setTotal(res.total)
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '加载审核列表失败', 'error')
    } finally {
      setLoading(false)
    }
  }, [status, uploaderId, dateFrom, dateTo, keyword, page, showToast])

  useEffect(() => {
    void loadStatsAndUsers()
    void refreshBadgeCount()
  }, [loadStatsAndUsers, refreshBadgeCount])

  useEffect(() => {
    void loadList()
  }, [loadList])

  const handleKpiClick = (targetStatus: string | 'today') => {
    setPage(1)
    if (targetStatus === 'today') {
      const today = todayIsoDate()
      if (dateFrom === today && dateTo === today && status === 'all') {
        setDateFrom('')
        setDateTo('')
      } else {
        setStatus('all')
        setDateFrom(today)
        setDateTo(today)
      }
      return
    }
    setStatus((prev) => (prev === targetStatus ? 'all' : targetStatus))
  }

  const handleReset = () => {
    setStatus('all')
    setUploaderId('')
    setDateFrom('')
    setDateTo('')
    setKeywordInput('')
    setKeyword('')
    setPage(1)
  }

  const handleExport = async () => {
    setExporting(true)
    try {
      await adminApi.exportFiltered({
        status,
        uploader_id: uploaderId || undefined,
        date_from: dateFrom || undefined,
        date_to: dateTo || undefined,
        keyword: keyword || undefined,
      })
      showToast('CSV 导出已开始', 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导出失败', 'error')
    } finally {
      setExporting(false)
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const today = todayIsoDate()

  const kpiCards = [
    {
      key: 'pending_review',
      label: '待复核',
      value: stats.pending_review,
      active: status === 'pending_review' && !dateFrom && !dateTo,
      valueClass: 'text-blue-600',
      activeRing: 'border-blue-500 ring-2 ring-blue-500/15 bg-blue-50/30',
    },
    {
      key: 'today',
      label: '今日提交',
      value: stats.today_submitted,
      active: status === 'all' && dateFrom === today && dateTo === today,
      valueClass: 'text-slate-900',
      activeRing: 'border-slate-400 ring-2 ring-slate-400/15 bg-slate-50/60',
    },
    {
      key: 'approved',
      label: '已通过',
      value: stats.approved,
      active: status === 'approved' && !dateFrom && !dateTo,
      valueClass: 'text-emerald-600',
      activeRing: 'border-emerald-500 ring-2 ring-emerald-500/15 bg-emerald-50/30',
    },
    {
      key: 'rejected',
      label: '已退回',
      value: stats.rejected,
      active: status === 'rejected' && !dateFrom && !dateTo,
      valueClass: 'text-rose-600',
      activeRing: 'border-rose-500 ring-2 ring-rose-500/15 bg-rose-50/30',
    },
  ]

  return (
    <div className="mx-auto max-w-7xl px-6 py-6">
      <div className="mb-5">
        <h1 className="text-lg font-semibold text-slate-900">审核总览</h1>
      </div>

      {/* 4 KPI cards */}
      <div className="mb-5 grid grid-cols-2 gap-4 lg:grid-cols-4">
        {kpiCards.map((card) => (
          <button
            key={card.key}
            type="button"
            onClick={() => handleKpiClick(card.key)}
            className={`rounded-xl border bg-white p-4 text-left transition-all cursor-pointer shadow-2xs ${
              card.active ? card.activeRing : 'border-slate-200 hover:border-slate-300'
            }`}
          >
            <p className="text-xs font-medium text-slate-500">{card.label}</p>
            <p className={`mt-1.5 text-2xl font-semibold tabular-nums ${card.valueClass}`}>
              {card.value}
            </p>
          </button>
        ))}
      </div>

      {/* Filter & export bar */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value)
              setPage(1)
            }}
            aria-label="状态筛选"
            className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
          >
            <option value="all">全部状态</option>
            <option value="pending_review">待复核</option>
            <option value="approved">已通过</option>
            <option value="rejected">已退回</option>
          </select>

          <select
            value={uploaderId}
            onChange={(e) => {
              setUploaderId(e.target.value)
              setPage(1)
            }}
            aria-label="上传人筛选"
            className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
          >
            <option value="">全部上传人</option>
            {uploaders.map((u) => (
              <option key={u.id} value={u.id}>
                {u.display_name} ({u.username})
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1.5 text-xs text-slate-500">
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setDateFrom(e.target.value)
                setPage(1)
              }}
              aria-label="开始日期"
              className="h-8 rounded-lg border border-slate-200 px-2 text-xs text-slate-700 tabular-nums focus:border-blue-500 focus:outline-none"
            />
            <span>至</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => {
                setDateTo(e.target.value)
                setPage(1)
              }}
              aria-label="结束日期"
              className="h-8 rounded-lg border border-slate-200 px-2 text-xs text-slate-700 tabular-nums focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={keywordInput}
              onChange={(e) => setKeywordInput(e.target.value)}
              placeholder="搜单号 / 上传人 / 员工"
              className="h-8 w-48 rounded-lg border border-slate-200 pr-2.5 pl-8 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 cursor-pointer"
          >
            <RotateCcw className="h-3 w-3" />
            重置
          </button>
        </div>

        <Button
          variant="outline"
          size="sm"
          disabled={total === 0 || exporting}
          loading={exporting}
          onClick={handleExport}
        >
          <Download className="h-3.5 w-3.5" />
          <span className="tabular-nums">导出当前筛选 CSV（共 {total} 笔）</span>
        </Button>
      </div>

      {/* Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <span>加载中...</span>
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<FileSearch className="h-6 w-6" />}
            title="暂无符合条件的提交单"
            description="可调整上方筛选条件或重置查看全部。"
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[900px] border-collapse text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <tr>
                    <th className="px-4 py-3">单号</th>
                    <th className="px-4 py-3">工作日期</th>
                    <th className="px-4 py-3">上传人</th>
                    <th className="px-4 py-3">原图 / 明细</th>
                    <th className="px-4 py-3">人工修正</th>
                    <th className="px-4 py-3">状态</th>
                    <th className="px-4 py-3">提交时间</th>
                    <th className="px-4 py-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((item) => {
                    const meta = STATUS_META[item.status]
                    return (
                      <tr key={item.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3 font-medium tabular-nums">
                          <Link
                            to={`/admin/submissions/${item.id}`}
                            className="text-blue-600 hover:underline"
                          >
                            {item.submission_no}
                          </Link>
                        </td>
                        <td className="px-4 py-3 text-slate-700 tabular-nums">{item.work_date}</td>
                        <td className="px-4 py-3 text-slate-800">{item.uploader_name}</td>
                        <td className="px-4 py-3 text-xs text-slate-600 tabular-nums">
                          {item.image_count} 图 · {item.record_count} 条
                        </td>
                        <td className="px-4 py-3">
                          {item.manually_edited_count > 0 ? (
                            <Badge tone="violet" className="tabular-nums">
                              {item.manually_edited_count} 处修正
                            </Badge>
                          ) : (
                            <span className="text-xs text-slate-400 tabular-nums">0</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <Badge tone={meta.tone}>{meta.label}</Badge>
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-500 tabular-nums">
                          {formatDateTime(item.submitted_at)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <Link to={`/admin/submissions/${item.id}`}>
                            <Button
                              size="xs"
                              variant={item.status === 'pending_review' ? 'primary' : 'outline'}
                            >
                              {item.status === 'pending_review' ? '去复验' : '查看'}
                            </Button>
                          </Link>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3 text-xs text-slate-500">
              <span className="tabular-nums">共 {total} 条记录</span>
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
                  {page} / {totalPages}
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
          </>
        )}
      </div>
    </div>
  )
}
