import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CornerUpLeft,
  Download,
  FileSpreadsheet,
  Loader2,
  RefreshCw,
  XCircle,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { adminApi, type AdminFilterParams } from '../../api/endpoints'
import type {
  ExportFormat,
  ReviewAnnotation,
  SubmissionDetail,
  SubmissionNeighbors,
  WorkRecord,
} from '../../api/types'
import {
  collectNavigationIssues,
  computePreviewAmount,
  type IssueTarget,
} from '../../api/validation'
import { SplitPane } from '../../components/layout/SplitPane'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { NarrowScreenGuard } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { ImageViewer } from '../../components/workbench/ImageViewer'
import PriceLibraryNotice from '../../components/workbench/PriceLibraryNotice'
import {
  RecordTable,
  type FocusField,
  type FocusTarget,
} from '../../components/workbench/RecordTable'
import { ReviewTimeline } from '../../components/workbench/ReviewTimeline'
import { SheetHeaderCard } from '../../components/workbench/SheetHeaderCard'
import { ShortcutHelp } from '../../components/workbench/ShortcutHelp'
import {
  ValidationBar,
  type AdminRecordFilter,
  type ViewScope,
} from '../../components/workbench/ValidationBar'
import { useAuth } from '../../stores/auth'
import {
  EMPTY,
  formatDateTime,
  formatMoney,
  formatNumber,
  formatWorkDate,
  STATUS_META,
} from '../../utils/format'
import { bindIssueShortcuts } from '../../utils/keyboard'
import { pushRecentlyReviewed, removeRecentlyReviewed } from '../../utils/recentlyReviewed'
import { buildAdminFilterParams, buildReturnSearch, parseAdminListSearch } from '../../utils/reviewFilters'

const REJECT_PHRASES = [
  '数量与原图不符',
  '单价与工价标准不符',
  '存在重复记录',
  '图片模糊请重拍',
]

const POLL_INTERVAL_MS = 2500

interface LocationState {
  fromSearch?: string
  openReopen?: boolean
}

interface PostReviewReceipt {
  id: number
  submission_no: string
  action: 'approve' | 'reject' | 'reopen'
}

interface IssueOption {
  key: string
  issue: IssueTarget
  annotation: ReviewAnnotation
  label: ReactNode
}

function mapFieldNameToFocusField(field?: string | null, code?: string): FocusField | undefined {
  if (code === 'ROW_SUM_MISMATCH') return 'daily_cells'
  switch (field) {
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

function parseNeighborParams(
  fromSearch?: string,
): Omit<AdminFilterParams, 'page' | 'page_size'> {
  if (!fromSearch) return {}
  const parsed = parseAdminListSearch(new URLSearchParams(fromSearch))
  return {
    ...buildAdminFilterParams(parsed),
    sort: parsed.sort,
    order: parsed.order,
  }
}

export function AdminReviewPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const { showToast } = useToast()
  const { refreshBadgeCount } = useAuth()

  const submissionId = Number(id)
  const locationState = (location.state as LocationState | null) ?? null
  const fromSearch = locationState?.fromSearch

  const [loading, setLoading] = useState(true)
  const [submission, setSubmission] = useState<SubmissionDetail | null>(null)
  const [neighbors, setNeighbors] = useState<SubmissionNeighbors | null>(null)
  const [activeImageId, setActiveImageId] = useState<number | null>(null)
  const [selectedRecordId, setSelectedRecordId] = useState<number | null>(null)
  const [flashSeq, setFlashSeq] = useState(0)
  const [scope, setScope] = useState<ViewScope>('current')
  const [adminFilter, setAdminFilter] = useState<AdminRecordFilter>('all')

  const [activeIssueIndex, setActiveIssueIndex] = useState(-1)
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(null)
  const [focusedSheetField, setFocusedSheetField] = useState<string | null>(null)

  const [timelineOpen, setTimelineOpen] = useState(false)
  const [rejectModalOpen, setRejectModalOpen] = useState(false)
  const [reviewComment, setReviewComment] = useState('')
  const [selectedAnnotationKeys, setSelectedAnnotationKeys] = useState<string[]>([])
  const [approveModalOpen, setApproveModalOpen] = useState(false)
  const [approveComment, setApproveComment] = useState('')
  const [reopenModalOpen, setReopenModalOpen] = useState(false)
  const [reopenReason, setReopenReason] = useState('')

  const [submitting, setSubmitting] = useState(false)
  const [reprocessingImageId, setReprocessingImageId] = useState<number | null>(null)
  const [exportingFormat, setExportingFormat] = useState<ExportFormat | null>(null)
  const [exportConfirmFormat, setExportConfirmFormat] = useState<ExportFormat | null>(null)
  const [postReviewReceipt, setPostReviewReceipt] = useState<PostReviewReceipt | null>(null)
  const [conflictError, setConflictError] = useState<string | null>(null)

  const pollTimerRef = useRef<number | null>(null)
  const neighborParams = useMemo(() => parseNeighborParams(fromSearch), [fromSearch])

  // Reset ALL local state whenever submissionId changes
  useEffect(() => {
    setSubmission(null)
    setNeighbors(null)
    setActiveImageId(null)
    setSelectedRecordId(null)
    setScope('current')
    setAdminFilter('all')
    setActiveIssueIndex(-1)
    setFocusTarget(null)
    setFocusedSheetField(null)
    setTimelineOpen(false)
    setRejectModalOpen(false)
    setReviewComment('')
    setSelectedAnnotationKeys([])
    setApproveModalOpen(false)
    setApproveComment('')
    setReopenModalOpen(false)
    setReopenReason('')
    setSubmitting(false)
    setReprocessingImageId(null)
    setExportingFormat(null)
    setExportConfirmFormat(null)
    setPostReviewReceipt(null)
    setConflictError(null)
  }, [submissionId])

  const loadNeighbors = useCallback(async () => {
    if (!Number.isFinite(submissionId) || submissionId <= 0) return
    try {
      const res = await adminApi.getNeighbors(submissionId, neighborParams)
      setNeighbors(res)
    } catch {
      // Non-blocking secondary request
    }
  }, [submissionId, neighborParams])

  const loadDetail = useCallback(
    async (options: { silent?: boolean } = {}) => {
      if (!Number.isFinite(submissionId) || submissionId <= 0) {
        navigate('/admin/submissions', { replace: true })
        return
      }
      if (!options.silent) setLoading(true)
      try {
        const detail = await adminApi.getSubmission(submissionId)
        setSubmission(detail)
        setConflictError(null)
        setActiveImageId((prev) =>
          prev !== null && detail.images.some((i) => i.id === prev)
            ? prev
            : (detail.images[0]?.id ?? null),
        )
      } catch (err) {
        if (!options.silent) {
          showToast(err instanceof ApiError ? err.message : '加载复验详情失败', 'error')
          navigate('/admin/submissions', { replace: true })
        }
      } finally {
        if (!options.silent) setLoading(false)
      }
    },
    [submissionId, navigate, showToast],
  )

  useEffect(() => {
    void loadDetail()
    void loadNeighbors()
  }, [loadDetail, loadNeighbors])

  useEffect(() => {
    if (!locationState?.openReopen || submission?.id !== submissionId) return
    if (submission.status === 'approved' || submission.status === 'rejected') {
      setReopenModalOpen(true)
    } else {
      removeRecentlyReviewed(submissionId)
      showToast('单据已不在可撤销状态', 'info')
    }
    navigate(location.pathname, { replace: true, state: { fromSearch } })
  }, [
    locationState?.openReopen,
    submission?.id,
    submission?.status,
    submissionId,
    location.pathname,
    navigate,
    fromSearch,
    showToast,
  ])

  // Poll submission while any image is pending/processing (e.g. after Admin reprocess)
  const hasProcessingImages = useMemo(
    () =>
      Boolean(
        submission?.images.some(
          (img) => img.ocr_status === 'pending' || img.ocr_status === 'processing',
        ),
      ),
    [submission],
  )

  useEffect(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
    if (!hasProcessingImages) return
    pollTimerRef.current = window.setInterval(() => {
      void loadDetail({ silent: true })
    }, POLL_INTERVAL_MS)
    return () => {
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current)
        pollTimerRef.current = null
      }
    }
  }, [hasProcessingImages, loadDetail])

  const records = useMemo(() => submission?.records || [], [submission])
  const images = useMemo(() => submission?.images || [], [submission])
  const reviewEvents = useMemo(() => submission?.review_events || [], [submission])

  const activeImage = useMemo(
    () => images.find((img) => img.id === activeImageId) || images[0] || null,
    [images, activeImageId],
  )

  const navigationIssues = useMemo(
    () => (submission ? collectNavigationIssues(submission) : []),
    [submission],
  )

  const issueOptions = useMemo<IssueOption[]>(() => {
    const imageIndexMap = new Map<number, number>()
    images.forEach((img, idx) => imageIndexMap.set(img.id, idx + 1))
    const recordMap = new Map<number, WorkRecord>()
    records.forEach((rec) => recordMap.set(rec.id, rec))

    return navigationIssues.map((issue, idx) => {
      const key = `${issue.kind}:${issue.imageId ?? 'none'}:${issue.recordId ?? 'none'}:${issue.field}:${issue.code}:${idx}`
      const imgNum = issue.imageId !== null ? imageIndexMap.get(issue.imageId) : undefined
      const rec = issue.recordId !== undefined ? recordMap.get(issue.recordId) : undefined
      return {
        key,
        issue,
        annotation: {
          image_id: issue.imageId,
          record_id: issue.recordId ?? null,
          field: issue.field || null,
          message: issue.message,
        },
        label: (
          <>
            {imgNum !== undefined && `图 ${formatNumber(imgNum)} · `}
            {rec && (
              <>
                第 {formatNumber(rec.row_index + 1)} 行{' '}
                {rec.staff_code && <span className="font-mono tabular-nums">{rec.staff_code} </span>}
                {rec.staff_name} ·{' '}
              </>
            )}
            {issue.kind === 'sheet' && '单据表头 · '}
            {issue.message}
          </>
        ),
      }
    })
  }, [images, records, navigationIssues])

  const selectedAnnotations = useMemo<ReviewAnnotation[]>(() => {
    const selectedSet = new Set(selectedAnnotationKeys)
    return issueOptions.filter((opt) => selectedSet.has(opt.key)).map((opt) => opt.annotation)
  }, [issueOptions, selectedAnnotationKeys])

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

  const focusImage = useCallback((imageId: number | null) => {
    if (imageId !== null && imageId !== activeImageId) {
      setActiveImageId(imageId)
      setFlashSeq((seq) => seq + 1)
    }
  }, [activeImageId])

  const handleSelectImage = (imageId: number) => {
    setActiveImageId(imageId)
    setSelectedRecordId(null)
    setFocusTarget(null)
    setFocusedSheetField(null)
  }

  const handleRowFocus = useCallback((recordId: number, imageId: number | null) => {
    setSelectedRecordId(recordId)
    setFocusedSheetField(null)
    focusImage(imageId)
  }, [focusImage])

  const handleFocusAnnotation = useCallback(
    (ann: ReviewAnnotation, code?: string) => {
      focusImage(ann.image_id ?? null)
      setSelectedRecordId(ann.record_id ?? null)
      if (ann.record_id != null) {
        setAdminFilter('all')
        if (ann.image_id == null) setScope('all')
        setFocusedSheetField(null)
        setFocusTarget({
          recordId: ann.record_id,
          field: mapFieldNameToFocusField(ann.field, code),
          seq: Date.now(),
        })
      } else {
        setScope('current')
        setFocusTarget(null)
        setFocusedSheetField(ann.field ?? null)
      }
    },
    [focusImage],
  )

  const moveToIssue = useCallback((step: 1 | -1) => {
    if (!issueOptions.length) return
    const index = activeIssueIndex < 0 && step < 0
      ? issueOptions.length - 1
      : (activeIssueIndex + step + issueOptions.length) % issueOptions.length
    setActiveIssueIndex(index)
    const { annotation, issue } = issueOptions[index]
    handleFocusAnnotation(annotation, issue.code)
  }, [activeIssueIndex, issueOptions, handleFocusAnnotation])

  const handleNextIssue = useCallback(() => moveToIssue(1), [moveToIssue])
  const handlePrevIssue = useCallback(() => moveToIssue(-1), [moveToIssue])

  useEffect(
    () => bindIssueShortcuts(handleNextIssue, handlePrevIssue),
    [handleNextIssue, handlePrevIssue],
  )

  const handleBackToList = () => {
    navigate('/admin/submissions' + buildReturnSearch(fromSearch), {
      state: { highlightId: submissionId },
    })
  }

  const handleReview = async (action: 'approve' | 'reject') => {
    if (!submission) return
    const comment = action === 'reject' ? reviewComment.trim() : approveComment.trim()
    if (action === 'reject' && !comment) {
      showToast('请填写退回原因', 'warning')
      return
    }
    setSubmitting(true)
    try {
      const updated = await adminApi.reviewSubmission(submission.id, {
        action,
        review_comment: comment || undefined,
        version: submission.version,
        annotations: action === 'reject' && selectedAnnotations.length > 0 ? selectedAnnotations : undefined,
      })
      setSubmission(updated)
      setConflictError(null)
      setRejectModalOpen(false)
      setApproveModalOpen(false)
      setReviewComment('')
      setApproveComment('')
      setSelectedAnnotationKeys([])
      const receipt = { id: updated.id, submission_no: updated.submission_no, action }
      pushRecentlyReviewed({ ...receipt, at: new Date().toISOString() })
      setPostReviewReceipt(receipt)
      showToast(action === 'approve' ? '已复核通过' : '已退回财务修改', 'success')
      void refreshBadgeCount()
      void loadNeighbors()
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflictError(err.message || '该单据已被其他人修改，请重新加载最新版本后再提交')
        showToast('版本冲突，请先重新加载最新版本', 'warning')
      } else {
        showToast(err instanceof ApiError ? err.message : '操作失败', 'error')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleReopen = async () => {
    if (!submission) return
    const reason = reopenReason.trim()
    if (!reason) {
      showToast('请填写撤销复核原因', 'warning')
      return
    }
    setSubmitting(true)
    try {
      const updated = await adminApi.reopenSubmission(submission.id, {
        reason,
        version: submission.version,
      })
      setSubmission(updated)
      setConflictError(null)
      setReopenModalOpen(false)
      setReopenReason('')
      removeRecentlyReviewed(updated.id)
      setPostReviewReceipt({
        id: updated.id,
        submission_no: updated.submission_no,
        action: 'reopen',
      })
      showToast('已撤销复核，单据恢复为待复核状态', 'success')
      void refreshBadgeCount()
      void loadNeighbors()
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflictError(err.message || '该单据已被其他人修改，请重新加载最新版本后再操作')
        showToast('版本冲突，请先重新加载最新版本', 'warning')
      } else {
        showToast(err instanceof ApiError ? err.message : '撤销复核失败', 'error')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleReprocessImage = async (imageId: number) => {
    if (!submission || submission.status === 'approved') return
    setReprocessingImageId(imageId)
    try {
      const updated = await adminApi.reprocessImage(submission.id, imageId)
      setSubmission(updated)
      showToast('已开始重新识别', 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '重新识别失败', 'error')
    } finally {
      setReprocessingImageId(null)
    }
  }

  const executeExport = async (format: ExportFormat, includeNonApproved: boolean) => {
    if (!submission) return
    setExportingFormat(format)
    try {
      await adminApi.exportSingle(
        submission.id,
        format,
        submission.submission_no,
        includeNonApproved,
      )
      showToast(format === 'xlsx' ? '已开始导出 Excel' : '已开始导出 CSV', 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导出失败', 'error')
    } finally {
      setExportingFormat(null)
    }
  }

  const handleExportClick = (format: ExportFormat) => {
    if (!submission) return
    if (submission.status !== 'approved') {
      setExportConfirmFormat(format)
      return
    }
    void executeExport(format, false)
  }

  const handleReloadLatest = async () => {
    await Promise.all([loadDetail({ silent: true }), loadNeighbors()])
    showToast('已加载最新版本数据', 'info')
  }

  if (loading || !submission) {
    return (
      <div className="flex h-[calc(100vh-56px)] items-center justify-center gap-2 text-sm text-slate-500">
        <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
        <span>加载中…</span>
      </div>
    )
  }

  const meta = STATUS_META[submission.status]
  const isPending = submission.status === 'pending_review'
  const canReopen = submission.status === 'approved' || submission.status === 'rejected'
  const canReprocess = submission.status !== 'approved'
  const currentIssue = activeIssueIndex >= 0 ? navigationIssues[activeIssueIndex] : null

  return (
    <NarrowScreenGuard backLabel="返回审核总览" onBack={handleBackToList}>
      <div className="flex h-[calc(100vh-56px)] w-full flex-col overflow-hidden">
        {/* 52px context bar */}
        <div className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-1.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleBackToList}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 cursor-pointer shrink-0"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>返回</span>
            </button>

            {/* Prev / Next submission navigation */}
            <div className="inline-flex shrink-0 items-center rounded-md border border-slate-200 bg-slate-50/60 text-xs">
              <button
                type="button"
                disabled={!neighbors?.prev_id}
                onClick={() =>
                  neighbors?.prev_id &&
                  navigate(`/admin/submissions/${neighbors.prev_id}`, { state: { fromSearch } })
                }
                className="inline-flex items-center gap-0.5 px-2 py-1 text-slate-700 hover:bg-white disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>上一单</span>
              </button>
              <span className="h-4 w-px bg-slate-200" />
              <button
                type="button"
                disabled={!neighbors?.next_id}
                onClick={() =>
                  neighbors?.next_id &&
                  navigate(`/admin/submissions/${neighbors.next_id}`, { state: { fromSearch } })
                }
                className="inline-flex items-center gap-0.5 px-2 py-1 text-slate-700 hover:bg-white disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
              >
                <span>下一单</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>

            <span className="h-4 w-px bg-slate-200" />
            <span className="font-mono text-sm font-semibold text-slate-900 tabular-nums whitespace-nowrap">
              {submission.submission_no}
            </span>
            <Badge tone={meta.tone}>{meta.label}</Badge>

            <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-slate-500">
              <span className="whitespace-nowrap">
                上传人：
                <strong className="font-medium text-slate-700">{submission.uploader_name}</strong>
              </span>
              <span className="tabular-nums whitespace-nowrap">· 日期 {formatWorkDate(submission.work_date, 'full')}</span>
              <span className="tabular-nums whitespace-nowrap">
                · 合计{' '}
                <strong className="font-semibold text-blue-700">{formatMoney(totalAmount)}</strong>
              </span>
              <span className="hidden tabular-nums whitespace-nowrap xl:inline">
                · 提交 {formatDateTime(submission.submitted_at)}
              </span>
              {submission.remark && (
                <span className="max-w-[180px] truncate" title={`财务备注：${submission.remark}`}>
                  · 备注：{submission.remark}
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <ShortcutHelp showHistory={false} />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setTimelineOpen((v) => !v)}
              aria-expanded={timelineOpen}
            >
              <span className="tabular-nums">审核记录 ({formatNumber(reviewEvents.length)})</span>
              {timelineOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </Button>

            <Button
              variant={isPending ? 'outline' : 'primary'}
              size="sm"
              loading={exportingFormat === 'xlsx'}
              disabled={exportingFormat !== null}
              onClick={() => handleExportClick('xlsx')}
            >
              <FileSpreadsheet className="h-3.5 w-3.5" />
              导出 Excel
            </Button>
            <Button
              variant="ghost"
              size="sm"
              loading={exportingFormat === 'csv'}
              disabled={exportingFormat !== null}
              onClick={() => handleExportClick('csv')}
            >
              <Download className="h-3.5 w-3.5" />
              CSV
            </Button>

            {canReopen && (
              <>
                <span className="h-4 w-px bg-slate-200" />
                <Button variant="outline" size="sm" onClick={() => setReopenModalOpen(true)}>
                  <CornerUpLeft className="h-3.5 w-3.5" />
                  撤销复核
                </Button>
              </>
            )}

            {isPending && (
              <>
                <span className="h-4 w-px bg-slate-200" />
                <Button variant="danger-outline" size="sm" onClick={() => setRejectModalOpen(true)}>
                  <XCircle className="h-3.5 w-3.5" />
                  退回修改
                </Button>
                <Button variant="emerald" size="sm" onClick={() => setApproveModalOpen(true)}>
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  复核通过
                </Button>
              </>
            )}
          </div>
        </div>

        {/* Conflict banner (HTTP 409) */}
        {conflictError && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs text-amber-950">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
              <span className="font-semibold">数据版本冲突</span>
              <span>{conflictError}（审核意见已保留）</span>
            </div>
            <Button variant="outline" size="xs" onClick={() => void handleReloadLatest()}>
              <RefreshCw className="h-3.5 w-3.5" />
              重新加载最新版本
            </Button>
          </div>
        )}

        {/* Post-review receipt banner */}
        {postReviewReceipt && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-blue-200 bg-blue-50/90 px-4 py-2 text-xs text-blue-950">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-blue-600" />
              <span className="font-semibold">
                单据 <span className="font-mono tabular-nums">{postReviewReceipt.submission_no}</span>{' '}
                {postReviewReceipt.action === 'approve'
                  ? '已通过'
                  : postReviewReceipt.action === 'reject'
                    ? '已退回'
                    : '已撤销重开'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {neighbors?.next_pending_id != null && (
                <Button
                  variant="primary"
                  size="xs"
                  onClick={() =>
                    navigate(`/admin/submissions/${neighbors.next_pending_id!}`, {
                      state: { fromSearch },
                    })
                  }
                >
                  <span>
                    继续复核下一待审（剩余 {formatNumber(neighbors.remaining_pending_count)} 单）
                  </span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button variant="outline" size="xs" onClick={handleBackToList}>
                返回列表
              </Button>
            </div>
          </div>
        )}

        {/* Reviewed status banner */}
        {submission.status === 'approved' && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-emerald-200 bg-emerald-50 px-4 py-2 text-xs text-emerald-800">
            <div className="flex flex-wrap items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
              <span className="font-semibold">复核通过</span>
              <span className="tabular-nums">
                {submission.reviewer_name || EMPTY} · {formatDateTime(submission.reviewed_at)}
              </span>
              {submission.review_comment && <span>· 意见：{submission.review_comment}</span>}
              {submission.exported_at && (
                <Badge tone="emerald" size="xs" className="tabular-nums">
                  已导出 {formatDateTime(submission.exported_at)}
                </Badge>
              )}
            </div>
          </div>
        )}
        {submission.status === 'rejected' && (
          <div className="flex shrink-0 items-center gap-2 border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-800">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />
            <span className="font-semibold">已退回修改</span>
            <span className="tabular-nums">
              {submission.reviewer_name || EMPTY} · {formatDateTime(submission.reviewed_at)}
            </span>
            {submission.review_comment && <span>· 原因：{submission.review_comment}</span>}
          </div>
        )}

        {/* Collapsible ReviewTimeline */}
        {timelineOpen && (
          <div className="max-h-56 shrink-0 overflow-y-auto border-b border-slate-200 bg-slate-50/90 px-4 py-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">审核记录</span>
              <button
                type="button"
                onClick={() => setTimelineOpen(false)}
                className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                收起
              </button>
            </div>
            <ReviewTimeline
              events={reviewEvents}
              images={images}
              records={records}
              onFocusAnnotation={handleFocusAnnotation}
            />
          </div>
        )}

        <SplitPane
          defaultRatio={45}
          left={
            <ImageViewer
              images={images}
              activeImageId={activeImage?.id ?? null}
              onSelectImage={handleSelectImage}
              flashSeq={flashSeq}
              records={records}
              editable={false}
              onReprocessImage={canReprocess ? handleReprocessImage : undefined}
              reprocessingImageId={reprocessingImageId}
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
              <PriceLibraryNotice recordIssues={submission.validation?.record_issues} />

              {/* Issue navigation strip for admin review */}
              {navigationIssues.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/70 px-3.5 py-1.5 text-xs">
                  <div className="flex min-w-0 items-center gap-1.5 text-amber-900">
                    <span className="shrink-0 font-medium tabular-nums">
                      待处理 {formatNumber(navigationIssues.length)} 处
                    </span>
                    {currentIssue && (
                      <span className="truncate text-amber-800" title={currentIssue.message}>
                        · {currentIssue.message}
                      </span>
                    )}
                  </div>
                  <div className="inline-flex shrink-0 items-center rounded-md border border-amber-300 bg-white text-xs">
                    <button
                      type="button"
                      onClick={handlePrevIssue}
                      aria-label="上一处"
                      title="上一处 (Alt+↑)"
                      className="inline-flex items-center gap-0.5 px-2 py-0.5 text-slate-700 hover:bg-amber-50 cursor-pointer"
                    >
                      <ChevronUp className="h-3.5 w-3.5" />
                    </button>
                    <span className="border-x border-amber-200 bg-amber-50/60 px-2 py-0.5 text-[11px] font-medium text-amber-900 tabular-nums">
                      {formatNumber(currentIssue ? activeIssueIndex + 1 : 0)}/{formatNumber(navigationIssues.length)}
                    </span>
                    <button
                      type="button"
                      onClick={handleNextIssue}
                      aria-label="下一处"
                      title="下一处 (Alt+↓)"
                      className="inline-flex items-center gap-0.5 px-2 py-0.5 text-slate-700 hover:bg-amber-50 cursor-pointer"
                    >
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
                lowConfidenceThreshold={submission.validation.thresholds.ocr_low_confidence}
                images={images}
                activeImageId={activeImage?.id ?? null}
                scope={scope}
                records={visibleRecords}
                focusTarget={focusTarget}
                onSelectImage={focusImage}
                selectedRecordId={selectedRecordId}
                onRowFocus={handleRowFocus}
              />
            </>
          }
        />

        {/* Reject modal with structured issue annotations */}
        <Modal
          open={rejectModalOpen}
          onClose={() => !submitting && setRejectModalOpen(false)}
          title="退回修改"
          maxWidthClass="max-w-lg"
          footer={
            <>
              <Button
                variant="outline"
                onClick={() => setRejectModalOpen(false)}
                disabled={submitting}
              >
                取消
              </Button>
              <Button
                variant="danger"
                onClick={() => void handleReview('reject')}
                disabled={!reviewComment.trim()}
                loading={submitting}
              >
                确认退回
              </Button>
            </>
          }
        >
          {conflictError && (
            <div className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900">
              <span>{conflictError}</span>
              <Button variant="outline" size="xs" onClick={() => void handleReloadLatest()}>
                重新加载最新版本
              </Button>
            </div>
          )}

          <div className="mb-2.5 flex flex-wrap gap-1.5">
            {REJECT_PHRASES.map((phrase) => (
              <button
                key={phrase}
                type="button"
                onClick={() =>
                  setReviewComment((prev) =>
                    prev.trim() ? `${prev.trim()}；${phrase}` : phrase,
                  )
                }
                className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 cursor-pointer"
              >
                + {phrase}
              </button>
            ))}
          </div>

          <textarea
            rows={4}
            value={reviewComment}
            onChange={(e) => setReviewComment(e.target.value)}
            placeholder="退回原因（必填）"
            data-autofocus
            className="w-full rounded-md border border-slate-300 p-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/20"
          />

          {issueOptions.length > 0 && (
            <div className="mt-3">
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span className="font-medium text-slate-700">
                  定位批注（可选）
                </span>
                <span className="text-slate-400 tabular-nums">
                  已选 {formatNumber(selectedAnnotationKeys.length)} / {formatNumber(issueOptions.length)}
                </span>
              </div>
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50/60 p-2">
                {issueOptions.map((opt) => {
                  const checked = selectedAnnotationKeys.includes(opt.key)
                  return (
                    <label
                      key={opt.key}
                      className={`flex items-start gap-2 rounded-md px-2 py-1.5 text-xs cursor-pointer transition-colors ${
                        checked ? 'bg-rose-50 text-rose-900' : 'text-slate-700 hover:bg-white'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setSelectedAnnotationKeys((prev) =>
                            prev.includes(opt.key)
                              ? prev.filter((k) => k !== opt.key)
                              : [...prev, opt.key],
                          )
                        }
                        className="mt-0.5 h-3.5 w-3.5 rounded-md border-slate-300 text-rose-600 focus:ring-rose-500"
                      />
                      <span className="leading-snug">{opt.label}</span>
                    </label>
                  )
                })}
              </div>
            </div>
          )}
        </Modal>

        {/* Approve modal */}
        <Modal
          open={approveModalOpen}
          onClose={() => !submitting && setApproveModalOpen(false)}
          title="确认复核通过"
          footer={
            <>
              <Button
                variant="outline"
                onClick={() => setApproveModalOpen(false)}
                disabled={submitting}
              >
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
          {conflictError && (
            <div className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900">
              <span>{conflictError}</span>
              <Button variant="outline" size="xs" onClick={() => void handleReloadLatest()}>
                重新加载最新版本
              </Button>
            </div>
          )}

          <p className="mb-3 text-sm text-slate-600">
            确认{' '}
            <strong className="font-mono font-semibold text-slate-900 tabular-nums">
              {submission.submission_no}
            </strong>{' '}
            （共 {formatNumber(images.length)} 张单据 · {formatNumber(records.length)} 条明细 · 合计{' '}
            <strong className="font-semibold text-blue-700 tabular-nums">
              {formatMoney(totalAmount)}
            </strong>
            ）与原图核对无误？
          </p>
          <textarea
            rows={3}
            value={approveComment}
            onChange={(e) => setApproveComment(e.target.value)}
            placeholder="审核意见（选填）"
            className="w-full rounded-md border border-slate-300 p-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20"
          />
        </Modal>

        {/* Reopen modal */}
        <Modal
          open={reopenModalOpen}
          onClose={() => !submitting && setReopenModalOpen(false)}
          title="撤销复核（重开待审）"
          footer={
            <>
              <Button
                variant="outline"
                onClick={() => setReopenModalOpen(false)}
                disabled={submitting}
              >
                取消
              </Button>
              <Button
                variant="danger"
                onClick={() => void handleReopen()}
                disabled={!reopenReason.trim()}
                loading={submitting}
              >
                确认撤销复核
              </Button>
            </>
          }
        >
          {conflictError && (
            <div className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900">
              <span>{conflictError}</span>
              <Button variant="outline" size="xs" onClick={() => void handleReloadLatest()}>
                重新加载最新版本
              </Button>
            </div>
          )}

          {submission.exported_at && (
            <div className="mb-3 flex items-start gap-2 rounded-lg border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
              <div>
                <p className="font-semibold">该单据已导出</p>
                <p className="mt-0.5">撤销后请通知财务重新导出。</p>
              </div>
            </div>
          )}

          <p className="mb-2.5 text-xs text-slate-600">
            撤销后，单据 <strong className="font-mono text-slate-900 tabular-nums">{submission.submission_no}</strong>{' '}
            将恢复为待复核。
          </p>
          <textarea
            rows={3}
            value={reopenReason}
            onChange={(e) => setReopenReason(e.target.value)}
            placeholder="撤销复核原因（必填）"
            data-autofocus
            className="w-full rounded-md border border-slate-300 p-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20"
          />
        </Modal>

        {/* Non-approved single export confirmation modal */}
        <Modal
          open={exportConfirmFormat !== null}
          onClose={() => setExportConfirmFormat(null)}
          title="确认导出未通过单据"
          footer={
            <>
              <Button variant="outline" onClick={() => setExportConfirmFormat(null)}>
                取消
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  const fmt = exportConfirmFormat
                  setExportConfirmFormat(null)
                  if (fmt) {
                    void executeExport(fmt, true)
                  }
                }}
              >
                确认导出
              </Button>
            </>
          }
        >
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div>
              <p className="font-mono font-semibold tabular-nums">{submission.submission_no}</p>
              <p className="mt-1">该单据未通过复核，仍要导出？</p>
            </div>
          </div>
        </Modal>
      </div>
    </NarrowScreenGuard>
  )
}
