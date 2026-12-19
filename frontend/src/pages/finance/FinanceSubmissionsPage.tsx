import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { ChevronLeft, ChevronRight, FileText, Loader2, Plus } from 'lucide-react'
import { ApiError } from '../../api/client'
import { financeApi } from '../../api/endpoints'
import type { StatusCounts, SubmissionListItem, SubmissionStatus } from '../../api/types'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { useToast } from '../../components/ui/Toast'
import { useAuth } from '../../stores/auth'
import { formatDateTime, STATUS_META } from '../../utils/format'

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
  const [status, setStatus] = useState<TabValue>(
    TABS.some((t) => t.value === initialStatus) ? initialStatus : '',
  )
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState<SubmissionListItem[]>([])
  const [total, setTotal] = useState(0)
  const [counts, setCounts] = useState<StatusCounts>({
    all: 0,
    draft: 0,
    pending_review: 0,
    approved: 0,
    rejected: 0,
  })

  const fetchList = useCallback(async () => {
    setLoading(true)
    try {
      const res = await financeApi.listSubmissions({ status, page, page_size: PAGE_SIZE })
      setItems(res.items)
      setTotal(res.total)
      setCounts(res.status_counts)
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '加载提交记录失败', 'error')
    } finally {
      setLoading(false)
    }
  }, [status, page, showToast])

  useEffect(() => {
    void fetchList()
    void refreshBadgeCount()
  }, [fetchList, refreshBadgeCount])

  const handleTabChange = (next: TabValue) => {
    setStatus(next)
    setPage(1)
    if (next) setSearchParams({ status: next }, { replace: true })
    else setSearchParams({}, { replace: true })
  }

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
                  {count}
                </span>
              ) : (
                <span className="text-xs text-slate-400 tabular-nums">{count}</span>
              )}
              {active && <span className="absolute right-0 bottom-0 left-0 h-0.5 bg-blue-600" />}
            </button>
          )
        })}
      </div>

      {/* Table card */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
            <span>加载中...</span>
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<FileText className="h-6 w-6" />}
            title="暂无提交记录"
            description="点击右上角「新建上传」，上传工作量单据图片即可开始核对。"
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
              <table className="w-full min-w-[820px] border-collapse text-left text-sm">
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
                        <td className="px-4 py-3 font-medium tabular-nums">
                          <Link
                            to={`/finance/workbench/${item.id}`}
                            className="text-blue-600 hover:underline"
                          >
                            {item.submission_no}
                          </Link>
                        </td>
                        <td className="px-4 py-3 text-slate-700 tabular-nums">{item.work_date}</td>
                        <td className="px-4 py-3 text-xs text-slate-600 tabular-nums">
                          <div>
                            {item.image_count} 图
                            {item.sheet_count > 0 && ` (${item.sheet_count} 单)`} · {item.record_count} 条
                          </div>
                          {((item.triage_summary?.green ?? 0) > 0 ||
                            (item.triage_summary?.yellow ?? 0) > 0 ||
                            (item.triage_summary?.red ?? 0) > 0) && (
                            <div className="mt-0.5 flex items-center gap-1.5 text-[11px]">
                              {(item.triage_summary?.green ?? 0) > 0 && (
                                <span className="inline-flex items-center gap-1 text-emerald-700">
                                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                                  {item.triage_summary.green}
                                </span>
                              )}
                              {(item.triage_summary?.yellow ?? 0) > 0 && (
                                <span className="inline-flex items-center gap-1 text-amber-700">
                                  <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                                  {item.triage_summary.yellow}
                                </span>
                              )}
                              {(item.triage_summary?.red ?? 0) > 0 && (
                                <span className="inline-flex items-center gap-1 text-rose-700">
                                  <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
                                  {item.triage_summary.red}
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right font-semibold text-slate-900 tabular-nums">
                          ¥{Number(item.total_amount || 0).toFixed(2)}
                        </td>
                        <td className="px-4 py-3">
                          <Badge tone={meta.tone}>{meta.label}</Badge>
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-500 tabular-nums">
                          {item.status === 'draft' ? '—' : formatDateTime(item.submitted_at)}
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
                            <span className="text-xs text-slate-300">—</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {item.status === 'draft' && (
                            <Link to={`/finance/workbench/${item.id}`}>
                              <Button size="xs" variant="outline">
                                继续编辑
                              </Button>
                            </Link>
                          )}
                          {isRejected && (
                            <Link to={`/finance/workbench/${item.id}`}>
                              <Button size="xs" variant="danger">
                                修改重提
                              </Button>
                            </Link>
                          )}
                          {(item.status === 'pending_review' || item.status === 'approved') && (
                            <Link to={`/finance/workbench/${item.id}`}>
                              <Button size="xs" variant="ghost">
                                查看
                              </Button>
                            </Link>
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
            )}
          </>
        )}
      </div>
    </div>
  )
}
