import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Download,
  Loader2,
  XCircle,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { adminApi } from '../../api/endpoints'
import type { SubmissionDetail, WorkRecord } from '../../api/types'
import { apiRecordToClient, DEFAULT_THRESHOLDS, validateClientSubmission } from '../../api/validation'
import { SplitPane } from '../../components/layout/SplitPane'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { NarrowScreenGuard } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { ImageViewer } from '../../components/workbench/ImageViewer'
import { RecordTable } from '../../components/workbench/RecordTable'
import { ValidationBar, type ReviewFilter, type ViewScope } from '../../components/workbench/ValidationBar'
import { useAuth } from '../../stores/auth'
import { formatDateTime, STATUS_META } from '../../utils/format'

const REJECT_PHRASES = ['工作量与原图不符', '存在重复记录', '图片模糊请重拍']

export function AdminReviewPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { showToast } = useToast()
  const { refreshBadgeCount } = useAuth()

  const submissionId = Number(id)

  const [loading, setLoading] = useState(true)
  const [submission, setSubmission] = useState<SubmissionDetail | null>(null)
  const [records, setRecords] = useState<WorkRecord[]>([])
  const [activeImageId, setActiveImageId] = useState<number | null>(null)
  const [scope, setScope] = useState<ViewScope>('current')
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all')

  const [rejectOpen, setRejectOpen] = useState(false)
  const [rejectComment, setRejectComment] = useState('')
  const [approveOpen, setApproveOpen] = useState(false)
  const [approveComment, setApproveComment] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [exporting, setExporting] = useState(false)

  const loadDetail = useCallback(async () => {
    setLoading(true)
    try {
      const detail = await adminApi.getSubmission(submissionId)
      setSubmission(detail)
      setRecords(detail.records.map(apiRecordToClient))
      setActiveImageId((prev) =>
        prev !== null && detail.images.some((i) => i.id === prev) ? prev : detail.images[0]?.id ?? null,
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

  const validation = useMemo(
    () =>
      validateClientSubmission(
        submission?.images || [],
        records,
        submission?.validation?.thresholds || DEFAULT_THRESHOLDS,
      ),
    [submission, records],
  )

  const scopedRecords = useMemo(() => {
    const imgs = submission?.images || []
    if (scope === 'current' && activeImageId !== null && imgs.length >= 2) {
      return records.filter((r) => r.image_id === activeImageId)
    }
    const orderMap = new Map<number, number>()
    imgs.forEach((img, idx) => orderMap.set(img.id, idx))
    return [...records].sort((a, b) => {
      const oa = a.image_id !== null ? (orderMap.get(a.image_id) ?? 9999) : 9999
      const ob = b.image_id !== null ? (orderMap.get(b.image_id) ?? 9999) : 9999
      if (oa !== ob) return oa - ob
      return a.row_index - b.row_index
    })
  }, [records, scope, activeImageId, submission?.images])

  const filterCounts = useMemo(() => {
    let edited = 0
    let lowConfidence = 0
    let otherWarning = 0
    for (const r of scopedRecords) {
      if (r.ocr_snapshot === null || r.is_manually_edited) edited++
      const warnings = validation.record_issues[r.client_key]?.warnings || []
      if (warnings.some((w) => w.code === 'low_confidence')) lowConfidence++
      if (warnings.some((w) => w.code !== 'low_confidence')) otherWarning++
    }
    return { edited, lowConfidence, otherWarning }
  }, [scopedRecords, validation])

  const visibleRecords = useMemo(() => {
    if (reviewFilter === 'all') return scopedRecords
    return scopedRecords.filter((r) => {
      if (reviewFilter === 'edited') return r.ocr_snapshot === null || r.is_manually_edited
      const warnings = validation.record_issues[r.client_key]?.warnings || []
      if (reviewFilter === 'low_confidence') return warnings.some((w) => w.code === 'low_confidence')
      if (reviewFilter === 'other_warning') return warnings.some((w) => w.code !== 'low_confidence')
      return true
    })
  }, [reviewFilter, scopedRecords, validation])

  const currentImageRecordCount = useMemo(() => {
    if (activeImageId === null) return records.length
    return records.filter((r) => r.image_id === activeImageId).length
  }, [records, activeImageId])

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
      setRecords(updated.records.map(apiRecordToClient))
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

  const handleExport = async () => {
    if (!submission) return
    setExporting(true)
    try {
      await adminApi.exportSingle(submission.id, submission.submission_no)
      showToast('CSV 导出已开始', 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导出失败', 'error')
    } finally {
      setExporting(false)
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
              loading={exporting}
              onClick={handleExport}
            >
              <Download className="h-3.5 w-3.5" />
              导出 CSV
            </Button>
            {isPending && (
              <>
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
              images={submission.images}
              activeImageId={activeImageId}
              onSelectImage={setActiveImageId}
              records={records}
              validation={validation}
              editable={false}
            />
          }
          right={
            <>
              <ValidationBar
                mode="readonly"
                imageCount={submission.images.length}
                scope={scope}
                onScopeChange={setScope}
                currentImageRecordCount={currentImageRecordCount}
                totalRecordCount={records.length}
                reviewFilter={reviewFilter}
                onReviewFilterChange={setReviewFilter}
                editedCount={filterCounts.edited}
                lowConfidenceCount={filterCounts.lowConfidence}
                otherWarningCount={filterCounts.otherWarning}
              />
              <RecordTable
                mode="readonly"
                images={submission.images}
                activeImageId={activeImageId}
                scope={scope}
                records={visibleRecords}
                validation={validation}
                onSelectImage={setActiveImageId}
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
            placeholder="请填写退回原因，财务人员将在页面顶部看到"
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
            确认 <strong className="font-semibold text-slate-900 tabular-nums">{submission.submission_no}</strong> 的明细与原图核对无误？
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
