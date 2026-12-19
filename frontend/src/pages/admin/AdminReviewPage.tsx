import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileSpreadsheet,
  Loader2,
  XCircle,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { adminApi } from '../../api/endpoints'
import type { ExportFormat, SubmissionDetail, WorkRecord } from '../../api/types'
import { collectNavigationIssues, computePreviewAmount, type IssueTarget } from '../../api/validation'
import { SplitPane } from '../../components/layout/SplitPane'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { NarrowScreenGuard } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { ImageViewer } from '../../components/workbench/ImageViewer'
import { RecordTable, type FocusField, type FocusTarget } from '../../components/workbench/RecordTable'
import { SheetHeaderCard } from '../../components/workbench/SheetHeaderCard'
import {
  ValidationBar,
  type AdminRecordFilter,
  type ViewScope,
} from '../../components/workbench/ValidationBar'
import { useAuth } from '../../stores/auth'
import { formatDateTime, STATUS_META } from '../../utils/format'

const REJECT_PHRASES = ['数量与原图不符', '单价与工价标准不符', '存在重复记录', '图片模糊请重拍']

function mapIssueFieldToFocusField(issue: IssueTarget): FocusField | undefined {
  if (issue.code === 'ROW_SUM_MISMATCH') return 'daily_cells'
  switch (issue.field) {
    case 'staff_code':
    case 'emp_label_raw':
      return 'staff_code'
    case 'staff_name':
      return 'staff_name'
    case 'product_spec':
      return 'product_spec'
    case 'quantity':
      return 'quantity'
    case 'unit_price':
      return 'unit_price'
    case 'daily_cells':
      return 'daily_cells'
    default:
      return undefined
  }
}

function recordHasFlagIssue(record: WorkRecord): boolean {
  return (record.flags || []).some((f) => f.severity === 'error' || f.severity === 'warning')
}

export function AdminReviewPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { showToast } = useToast()
  const { refreshBadgeCount } = useAuth()

  const submissionId = Number(id)

  const [loading, setLoading] = useState(true)
  const [submission, setSubmission] = useState<SubmissionDetail | null>(null)
  const [activeImageId, setActiveImageId] = useState<number | null>(null)
  const [scope, setScope] = useState<ViewScope>('current')
  const [adminFilter, setAdminFilter] = useState<AdminRecordFilter>('all')

  const [activeIssueIndex, setActiveIssueIndex] = useState(-1)
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(null)
  const [focusedSheetField, setFocusedSheetField] = useState<string | null>(null)

  const [rejectOpen, setRejectOpen] = useState(false)
  const [rejectComment, setRejectComment] = useState('')
  const [approveOpen, setApproveOpen] = useState(false)
  const [approveComment, setApproveComment] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [exportingFormat, setExportingFormat] = useState<ExportFormat | null>(null)

  const loadDetail = useCallback(async () => {
    setLoading(true)
    try {
      const detail = await adminApi.getSubmission(submissionId)
      setSubmission(detail)
      setActiveImageId((prev) =>
        prev !== null && detail.images.some((i) => i.id === prev)
          ? prev
          : (detail.images[0]?.id ?? null),
      )
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '加载复验详情失败', 'error')
      navigate('/admin/submissions', { replace: true })
    } finally {
      setLoading(false)
    }
  }, [submissionId, navigate, showToast])

  useEffect(() => {
    void loadDetail()
  }, [loadDetail])

  const records = useMemo(() => submission?.records || [], [submission])
  const images = useMemo(() => submission?.images || [], [submission])

  const activeImage = useMemo(
    () => images.find((img) => img.id === activeImageId) || images[0] || null,
    [images, activeImageId],
  )

  const navigationIssues = useMemo(
    () => (submission ? collectNavigationIssues(submission) : []),
    [submission],
  )

  const scopedRecords = useMemo(() => {
    if (scope === 'current' && activeImage && images.length >= 2) {
      return records.filter((r) => r.image_id === activeImage.id)
    }
    const orderMap = new Map<number, number>()
    images.forEach((img, idx) => orderMap.set(img.id, idx))
    return [...records].sort((a, b) => {
      const oa = a.image_id !== null ? (orderMap.get(a.image_id) ?? 9999) : 9999
      const ob = b.image_id !== null ? (orderMap.get(b.image_id) ?? 9999) : 9999
      if (oa !== ob) return oa - ob
      return a.row_index - b.row_index
    })
  }, [records, scope, activeImage, images])

  const filterCounts = useMemo(() => {
    let edited = 0
    let issues = 0
    for (const r of scopedRecords) {
      if (r.ocr_snapshot === null || r.is_manually_edited) edited++
      if (recordHasFlagIssue(r)) issues++
    }
    return { edited, issues }
  }, [scopedRecords])

  const visibleRecords = useMemo(() => {
    if (adminFilter === 'all') return scopedRecords
    return scopedRecords.filter((r) => {
      if (adminFilter === 'edited') return r.ocr_snapshot === null || r.is_manually_edited
      if (adminFilter === 'issues') return recordHasFlagIssue(r)
      return true
    })
  }, [adminFilter, scopedRecords])

  const currentImageRecordCount = useMemo(() => {
    if (!activeImage) return records.length
    return records.filter((r) => r.image_id === activeImage.id).length
  }, [records, activeImage])

  const totalAmount = useMemo(() => {
    let sum = 0
    for (const r of records) {
      const amt = computePreviewAmount(r.quantity, r.unit_price) ?? r.amount
      if (amt !== null && Number.isFinite(amt)) sum += amt
    }
    return Number(sum.toFixed(2))
  }, [records])

  const navigateToIssue = useCallback(
    (issue: IssueTarget) => {
      if (issue.imageId !== null && issue.imageId !== activeImageId) {
        setActiveImageId(issue.imageId)
      }
      if (issue.kind === 'sheet') {
        setScope('current')
        setFocusTarget(null)
        setFocusedSheetField(issue.field)
      } else if (issue.recordId !== undefined) {
        if (adminFilter !== 'all') setAdminFilter('all')
        setFocusedSheetField(null)
        setFocusTarget({
          recordId: issue.recordId,
          field: mapIssueFieldToFocusField(issue),
          seq: Date.now(),
        })
      }
    },
    [activeImageId, adminFilter],
  )

  const handleNextIssue = () => {
    if (navigationIssues.length === 0) return
    const nextIdx = (activeIssueIndex + 1) % navigationIssues.length
    setActiveIssueIndex(nextIdx)
    navigateToIssue(navigationIssues[nextIdx])
  }

  const handlePrevIssue = () => {
    if (navigationIssues.length === 0) return
    const prevIdx =
      activeIssueIndex <= 0 ? navigationIssues.length - 1 : activeIssueIndex - 1
    setActiveIssueIndex(prevIdx)
    navigateToIssue(navigationIssues[prevIdx])
  }

  const handleReview = async (action: 'approve' | 'reject') => {
    if (!submission) return
    const comment = action === 'reject' ? rejectComment.trim() : approveComment.trim()
    if (action === 'reject' && !comment) {
      showToast('请填写退回原因', 'warning')
      return
    }
    setSubmitting(true)
    try {
      const updated = await adminApi.reviewSubmission(submission.id, action, comment)
      setSubmission(updated)
      setRejectOpen(false)
      setApproveOpen(false)
      setRejectComment('')
      setApproveComment('')
      showToast(action === 'approve' ? '已复核通过' : '已退回财务修改', 'success')
      void refreshBadgeCount()
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '操作失败', 'error')
    } finally {
      setSubmitting(false)
    }
  }

  const handleExport = async (format: ExportFormat) => {
    if (!submission) return
    setExportingFormat(format)
    try {
      await adminApi.exportSingle(submission.id, format, submission.submission_no)
      showToast(format === 'xlsx' ? 'Excel (.xlsx) 导出已开始' : 'CSV 导出已开始', 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导出失败', 'error')
    } finally {
      setExportingFormat(null)
    }
  }

  if (loading || !submission) {
    return (
      <div className="flex h-[calc(100vh-56px)] items-center justify-center gap-2 text-sm text-slate-500">
        <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
        <span>正在加载复验详情...</span>
      </div>
    )
  }

  const meta = STATUS_META[submission.status]
  const isPending = submission.status === 'pending_review'
  const currentIssue = activeIssueIndex >= 0 ? navigationIssues[activeIssueIndex] : null

  return (
    <NarrowScreenGuard backLabel="返回审核总览" onBack={() => navigate('/admin/submissions')}>
      <div className="flex h-[calc(100vh-56px)] w-full flex-col overflow-hidden">
        {/* 52px context bar */}
        <div className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => navigate('/admin/submissions')}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>返回</span>
            </button>
            <span className="h-4 w-px bg-slate-200" />
            <span className="text-sm font-semibold text-slate-900 tabular-nums whitespace-nowrap">
              {submission.submission_no}
            </span>
            <Badge tone={meta.tone}>{meta.label}</Badge>

            <div className="flex min-w-0 items-center gap-2 text-xs text-slate-500">
              <span className="whitespace-nowrap">
                上传人：<strong className="font-medium text-slate-700">{submission.uploader_name}</strong>
              </span>
              <span className="tabular-nums whitespace-nowrap">· 日期 {submission.work_date}</span>
              <span className="tabular-nums whitespace-nowrap">
                · 合计 <strong className="font-semibold text-blue-700">¥{totalAmount.toFixed(2)}</strong>
              </span>
              <span className="hidden tabular-nums whitespace-nowrap xl:inline">
                · 提交 {formatDateTime(submission.submitted_at, true)}
              </span>
              {submission.remark && (
                <span className="truncate max-w-xs" title={`财务备注：${submission.remark}`}>
                  · 备注：{submission.remark}
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant={isPending ? 'outline' : 'primary'}
              size="sm"
              loading={exportingFormat === 'xlsx'}
              disabled={exportingFormat !== null}
              onClick={() => void handleExport('xlsx')}
            >
              <FileSpreadsheet className="h-3.5 w-3.5" />
              导出 Excel (.xlsx)
            </Button>
            <Button
              variant="ghost"
              size="sm"
              loading={exportingFormat === 'csv'}
              disabled={exportingFormat !== null}
              onClick={() => void handleExport('csv')}
              title="导出 UTF-8 CSV 平面明细"
            >
              <Download className="h-3.5 w-3.5" />
              CSV
            </Button>
            {isPending && (
              <>
                <span className="h-4 w-px bg-slate-200" />
                <Button variant="danger-outline" size="sm" onClick={() => setRejectOpen(true)}>
                  <XCircle className="h-3.5 w-3.5" />
                  退回修改
                </Button>
                <Button variant="emerald" size="sm" onClick={() => setApproveOpen(true)}>
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  复核通过
                </Button>
              </>
            )}
          </div>
        </div>

        {/* Reviewed status banner */}
        {submission.status === 'approved' && (
          <div className="flex shrink-0 items-center gap-2 border-b border-emerald-200 bg-emerald-50 px-4 py-2 text-xs text-emerald-800">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
            <span className="font-semibold">复核通过</span>
            <span className="tabular-nums">
              {submission.reviewer_name || '—'} · {formatDateTime(submission.reviewed_at, true)}
            </span>
            {submission.review_comment && <span>· 意见：{submission.review_comment}</span>}
          </div>
        )}
        {submission.status === 'rejected' && (
          <div className="flex shrink-0 items-center gap-2 border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-800">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />
            <span className="font-semibold">已退回修改</span>
            <span className="tabular-nums">
              {submission.reviewer_name || '—'} · {formatDateTime(submission.reviewed_at, true)}
            </span>
            {submission.review_comment && <span>· 原因：{submission.review_comment}</span>}
          </div>
        )}

        <SplitPane
          defaultRatio={45}
          left={
            <ImageViewer
              images={images}
              activeImageId={activeImage?.id ?? null}
              onSelectImage={(imgId) => {
                setActiveImageId(imgId)
                setFocusedSheetField(null)
              }}
              records={records}
              editable={false}
            />
          }
          right={
            <>
              <ValidationBar
                validation={submission.validation}
                imageCount={images.length}
                scope={scope}
                onScopeChange={setScope}
                currentImageRecordCount={currentImageRecordCount}
                totalRecordCount={records.length}
                readOnly
                adminFilter={adminFilter}
                onAdminFilterChange={setAdminFilter}
                editedCount={filterCounts.edited}
                adminIssueCount={filterCounts.issues}
              />

              {/* Issue navigation strip for admin review */}
              {navigationIssues.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/70 px-3.5 py-1.5 text-xs">
                  <div className="flex min-w-0 items-center gap-1.5 text-amber-900">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                    <span className="shrink-0 font-medium tabular-nums">
                      未确认异常 {navigationIssues.length} 处
                    </span>
                    {currentIssue && (
                      <span className="truncate text-amber-800" title={currentIssue.message}>
                        · {currentIssue.message}
                      </span>
                    )}
                  </div>
                  <div className="inline-flex shrink-0 items-center overflow-hidden rounded-md border border-amber-300 bg-white text-xs">
                    <button
                      type="button"
                      onClick={handlePrevIssue}
                      className="inline-flex items-center gap-0.5 px-2 py-0.5 text-slate-700 hover:bg-amber-50 cursor-pointer"
                    >
                      <ChevronUp className="h-3.5 w-3.5" />
                      <span>上一处</span>
                    </button>
                    <span className="border-x border-amber-200 bg-amber-50/60 px-2 py-0.5 text-[11px] font-medium text-amber-900 tabular-nums">
                      {activeIssueIndex >= 0 ? activeIssueIndex + 1 : 0}/{navigationIssues.length}
                    </span>
                    <button
                      type="button"
                      onClick={handleNextIssue}
                      className="inline-flex items-center gap-0.5 px-2 py-0.5 text-slate-700 hover:bg-amber-50 cursor-pointer"
                    >
                      <span>下一处</span>
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {scope === 'current' && activeImage && (
                <SheetHeaderCard
                  image={activeImage}
                  readOnly
                  focusedField={focusedSheetField}
                />
              )}

              <RecordTable
                mode="readonly"
                images={images}
                activeImageId={activeImage?.id ?? null}
                scope={scope}
                records={visibleRecords}
                focusTarget={focusTarget}
                onSelectImage={(imgId) => {
                  setActiveImageId(imgId)
                  setFocusedSheetField(null)
                }}
              />
            </>
          }
        />

        {/* Reject modal */}
        <Modal
          open={rejectOpen}
          onClose={() => !submitting && setRejectOpen(false)}
          title="退回修改"
          footer={
            <>
              <Button variant="outline" onClick={() => setRejectOpen(false)} disabled={submitting}>
                取消
              </Button>
              <Button
                variant="danger"
                onClick={() => void handleReview('reject')}
                loading={submitting}
              >
                确认退回
              </Button>
            </>
          }
        >
          <div className="mb-2.5 flex flex-wrap gap-1.5">
            {REJECT_PHRASES.map((phrase) => (
              <button
                key={phrase}
                type="button"
                onClick={() =>
                  setRejectComment((prev) =>
                    prev.trim() ? `${prev.trim()}；${phrase}` : phrase,
                  )
                }
                className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 cursor-pointer"
              >
                + {phrase}
              </button>
            ))}
          </div>
          <textarea
            rows={4}
            value={rejectComment}
            onChange={(e) => setRejectComment(e.target.value)}
            placeholder="请填写退回原因，财务人员将在工作台顶部看到"
            autoFocus
            className="w-full rounded-lg border border-slate-300 p-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-rose-500 focus:outline-none focus:ring-2 focus:ring-rose-500/20"
          />
        </Modal>

        {/* Approve modal */}
        <Modal
          open={approveOpen}
          onClose={() => !submitting && setApproveOpen(false)}
          title="确认复核通过"
          footer={
            <>
              <Button variant="outline" onClick={() => setApproveOpen(false)} disabled={submitting}>
                取消
              </Button>
              <Button
                variant="emerald"
                onClick={() => void handleReview('approve')}
                loading={submitting}
              >
                确认通过
              </Button>
            </>
          }
        >
          <p className="mb-3 text-sm text-slate-600">
            确认{' '}
            <strong className="font-semibold text-slate-900 tabular-nums">
              {submission.submission_no}
            </strong>{' '}
            （共 {images.length} 张单据 · {records.length} 条明细 · 合计{' '}
            <strong className="font-semibold text-blue-700 tabular-nums">
              ¥{totalAmount.toFixed(2)}
            </strong>
            ）与原图核对无误？
          </p>
          <textarea
            rows={3}
            value={approveComment}
            onChange={(e) => setApproveComment(e.target.value)}
            placeholder="审核意见（选填）"
            className="w-full rounded-lg border border-slate-300 p-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
          />
        </Modal>
      </div>
    </NarrowScreenGuard>
  )
}
