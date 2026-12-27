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
import { ApiError, displaySystemText, translateError } from '../../api/client'
import { adminApi, confirmMockExport, formatExportReceipt } from '../../api/endpoints'
import type {
  ExportFormat,
  ReviewAnnotation,
  SubmissionDetail,
  SubmissionNeighbors,
  WorkRecord,
} from '../../api/types'
import {
  collectNavigationIssues,
  computeRecordAmountCentsBigInt,
  formatCentsBigInt,
  parseAmountToCentsBigInt,
  sumRecordAmountsExact,
  type IssueTarget,
} from '../../api/validation'
import { MasterDataQuickDrawer, processLabels, type RateReference } from '../../components/admin/MasterDataQuickDrawer'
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
  dailyColumn,
  mapFieldNameToFocusField,
  reviewCellValue,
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
import { useGuide } from '../../stores/guide'
import {
  EMPTY,
  formatDateTime,
  formatNumber,
  formatWorkDate,
  STATUS_META,
} from '../../utils/format'
import { resolveLowConfidenceCellCol } from '../../utils/imageCacheLru'
import { bindIssueShortcuts, useRegisterShortcuts } from '../../utils/keyboard'
import { pushRecentlyReviewed, removeRecentlyReviewed } from '../../utils/recentlyReviewed'
import { buildReturnSearch, parseNeighborParams } from '../../utils/reviewFilters'

const REJECT_PHRASES = [
  '数量与原图不符',
  '单价与工价标准不符',
  '存在重复记录',
  '图片模糊请重拍',
]

const POLL_INTERVAL_MS = 2500

interface LocationState {
  fromSearch?: string
  fromKey?: string
  openReopen?: boolean
}

interface PostReviewReceipt {
  id: number
  submission_no: string
  action: 'approve' | 'reject' | 'reopen'
}

interface PinnedCellAnnotation {
  key: string
  label: string
  annotation: ReviewAnnotation
}

interface IssueOption {
  key: string
  issue: IssueTarget
  annotation: ReviewAnnotation
  label: ReactNode
}

function makeCellPin(record: WorkRecord, field: string, fieldLabel: string): PinnedCellAnnotation {
  const value = String(reviewCellValue(record, field) ?? record[field as keyof WorkRecord] ?? EMPTY).slice(0, 160) || EMPTY
  const staff = record.staff_code ? ` · 工号 ${record.staff_code.slice(0, 80)}` : ''
  const label = `第 ${record.row_index + 1} 行${staff} · ${fieldLabel}（当前 ${value}）`
  return {
    key: `${record.id}:${field}`, label,
    annotation: { record_id: record.id, image_id: record.image_id, field, message: `${label}：请核对${fieldLabel}` },
  }
}

function cents(row: Pick<WorkRecord, 'quantity' | 'unit_price'> & { amount?: number | null }) {
  return computeRecordAmountCentsBigInt(row.quantity, row.unit_price) ?? parseAmountToCentsBigInt(row.amount) ?? 0n
}

const abs = (value: bigint) => value < 0n ? -value : value

function money(value: bigint, signed = false) {
  return formatCentsBigInt(value, { signed })
}

function summarize(records: WorkRecord[], images: SubmissionDetail['images'] = []) {
  let original = 0n, current = 0n, edited = 0, largest = 0n
  const covered = new Set<number>()
  for (const img of images) {
    const baseline = parseAmountToCentsBigInt(img.ocr_original_amount)
    if (baseline === null) continue
    original += baseline
    covered.add(img.id)
  }
  let target: WorkRecord | undefined
  for (const row of records) {
    const before = row.ocr_snapshot ? cents(row.ocr_snapshot) : 0n
    const after = cents(row)
    if (row.image_id === null || !covered.has(row.image_id)) original += before
    current += after
    if (!row.ocr_snapshot || row.is_manually_edited) edited++
    if (abs(after - before) > abs(largest)) {
      largest = after - before
      target = row
    }
  }
  return { original, current, net: current - original, edited, largest, target }
}

function approvalRisks(detail: SubmissionDetail, net: bigint) {
  const risks: string[] = []
  const keys = new Set<string>()
  const { record_issues, sheet_issues } = detail.validation
  const imageLabels = new Map(detail.images.map((img, i) => [img.id, `图 ${i + 1}`]))
  function add(label: string, flags: WorkRecord['flags']) {
    for (const flag of flags) {
      if (flag.resolved || flag.severity !== 'warning') continue
      keys.add(flag.code)
      risks.push(`${label}：${flag.message}`)
    }
  }
  for (const img of detail.images) add(imageLabels.get(img.id)!, sheet_issues[img.id] ?? img.flags)
  for (const row of detail.records) {
    add(`${imageLabels.get(row.image_id ?? -1) ?? '无图'} · 第 ${row.row_index + 1} 行 ${row.staff_name}`, record_issues[row.id] ?? row.flags)
  }
  // 未配置大额阈值，所有非零净变动均需签收。
  if (net !== 0n) {
    keys.add('MANUAL_AMOUNT_DELTA')
    risks.push(`整单人工净变动 ${money(net, true)}`)
  }
  return { risks, requiredRiskKeys: [...keys].sort() }
}

function ExportStatus({ submission }: { submission: SubmissionDetail }) {
  if (submission.export_stale === true) return <Badge tone="rose">旧导出已失效（需重导）</Badge>
  if (!submission.exported_at) return null
  return <Badge tone="emerald" size="xs" className="tabular-nums">已导出 {formatDateTime(submission.exported_at)}</Badge>
}

function recordHasFlagIssue(record: WorkRecord): boolean {
  return (record.flags || []).some((f) => f.severity === 'error' || f.severity === 'warning')
}

const CONFLICT_MESSAGE = '这张工单已被其他人修改，已保留您填写的意见。请重新加载最新数据并重新核实风险项后再决定。'

export function AdminReviewPage() {
  const { id } = useParams<{ id: string }>()
  const [readonlyFilter, setReadonlyFilter] = useState<AdminRecordFilter>('all')
  return <ReviewDetail key={id} submissionId={Number(id)} readonlyFilter={readonlyFilter} onFilterChange={setReadonlyFilter} />
}

function ReviewDetail({ submissionId, readonlyFilter, onFilterChange }: {
  submissionId: number
  readonlyFilter: AdminRecordFilter
  onFilterChange: (filter: AdminRecordFilter) => void
}) {
  const navigate = useNavigate()
  const location = useLocation()
  const { showToast } = useToast()
  const { refreshBadgeCount, refreshUser, user } = useAuth()
  const guide = useGuide()

  const locationState = (location.state as LocationState | null) ?? null
  const fromSearch = locationState?.fromSearch
  const fromKey = locationState?.fromKey

  const [loading, setLoading] = useState(true)
  const [submission, setSubmission] = useState<SubmissionDetail | null>(null)
  const [neighbors, setNeighbors] = useState<SubmissionNeighbors | null>(null)
  const [activeImageId, setActiveImageId] = useState<number | null>(null)
  const [selectedRecordId, setSelectedRecordId] = useState<number | null>(null)
  const [activeCellColIndex, setActiveCellColIndex] = useState<number | null>(null)
  const [spotlightAutoZoomSeq, setSpotlightAutoZoomSeq] = useState(0)
  const [pinnedCellAnnotations, setPinnedCellAnnotations] = useState<PinnedCellAnnotation[]>([])
  const [flashSeq, setFlashSeq] = useState(0)
  const [scope, setScope] = useState<ViewScope>('current')
  const [adminFilter, setAdminFilter] = useState(readonlyFilter)
  const [acceptedRiskList, setAcceptedRiskList] = useState<string | null>(null)
  const [rateReference, setRateReference] = useState<RateReference | null>(null)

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
  const [queueFailed, setQueueFailed] = useState(false)
  const queueRequest = useRef(0)
  const detailRequest = useRef(0)
  const [exportingFormat, setExportingFormat] = useState<ExportFormat | null>(null)
  const [exportConfirmFormat, setExportConfirmFormat] = useState<ExportFormat | null>(null)
  const [postReviewReceipt, setPostReviewReceipt] = useState<PostReviewReceipt | null>(null)
  const [conflictError, setConflictError] = useState<string | null>(null)

  const pollTimerRef = useRef<number | null>(null)
  const neighborParams = useMemo(() => parseNeighborParams(fromSearch), [fromSearch])

  const loadNeighbors = useCallback(async () => {
    if (!Number.isFinite(submissionId) || submissionId <= 0) return
    const seq = ++queueRequest.current
    setNeighbors(null)
    setQueueFailed(false)
    try {
      const res = await adminApi.getNeighbors(submissionId, neighborParams)
      if (seq !== queueRequest.current) return
      setNeighbors(res)
      return true
    } catch (err) {
      if (seq !== queueRequest.current) return
      setQueueFailed(true)
      showToast(`审核队列加载失败：${translateError(err)}`, 'error')
      return false
    }
  }, [submissionId, neighborParams, showToast])

  // ReviewDetail 按单据 ID 挂载；同一单据的插旗与签收只对当前版本有效。
  const reviewVersion = useRef<SubmissionDetail['version'] | null>(null)
  const applySubmission = useCallback((detail: SubmissionDetail, resetDecision = false) => {
    if (resetDecision || (reviewVersion.current !== null && reviewVersion.current !== detail.version)) {
      if (reviewVersion.current !== detail.version) setPostReviewReceipt(null)
      setPinnedCellAnnotations([])
      setSelectedAnnotationKeys([])
      setAcceptedRiskList(null)
      setRejectModalOpen(false)
      setApproveModalOpen(false)
      setReopenModalOpen(false)
    }
    reviewVersion.current = detail.version
    setSubmission(detail)
  }, [])

  const loadDetail = useCallback(
    async (mode: 'initial' | 'poll' | 'reload' | 'conflict' = 'initial') => {
      if (!Number.isFinite(submissionId) || submissionId <= 0) {
        navigate('/admin/submissions', { replace: true })
        return
      }
      const seq = ++detailRequest.current
      if (mode === 'initial') setLoading(true)
      try {
        const detail = await adminApi.getSubmission(submissionId)
        if (seq !== detailRequest.current) return
        applySubmission(detail, mode === 'conflict')
        if (!detail.images.length) setScope('all')
        if (mode === 'initial' || mode === 'conflict') setConflictError(null)
        setActiveImageId((prev) =>
          prev !== null && detail.images.some((i) => i.id === prev)
            ? prev
            : (detail.images[0]?.id ?? null),
        )
        return true
      } catch (err) {
        if (seq !== detailRequest.current) return
        if (mode !== 'poll') showToast(`审核详情加载失败：${translateError(err)}`, 'error')
        if (mode === 'initial') navigate('/admin/submissions', { replace: true })
        return false
      } finally {
        if (mode === 'initial' && seq === detailRequest.current) setLoading(false)
      }
    },
    [submissionId, navigate, showToast, applySubmission],
  )

  useEffect(() => {
    void loadDetail()
    void loadNeighbors()
    return () => { detailRequest.current++; queueRequest.current++ }
  }, [loadDetail, loadNeighbors])

  useEffect(() => {
    if (!locationState?.openReopen || submission?.id !== submissionId) return
    if (submission.status === 'approved' || submission.status === 'rejected') {
      setReopenModalOpen(true)
    } else {
      removeRecentlyReviewed(submissionId, user?.id)
      showToast('单据已不在可撤销状态', 'info')
    }
    navigate(location.pathname, { replace: true, state: { fromSearch, fromKey } })
  }, [
    user?.id,
    locationState?.openReopen,
    submission?.id,
    submission?.status,
    submissionId,
    location.pathname,
    navigate,
    fromSearch,
    fromKey,
    showToast,
  ])

  // Keep the read-only view current while OCR is running.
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
    if (!hasProcessingImages || submitting || conflictError) return
    pollTimerRef.current = window.setInterval(() => {
      void loadDetail('poll')
    }, POLL_INTERVAL_MS)
    return () => {
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current)
        pollTimerRef.current = null
      }
    }
  }, [hasProcessingImages, loadDetail, submitting, conflictError])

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

  const pinnedCellKeys = useMemo(() => new Set(pinnedCellAnnotations.map(pin => pin.key)), [pinnedCellAnnotations])
  const handlePinCellIssue = useCallback((record: WorkRecord, field: string, fieldLabel: string) => {
    const pin = makeCellPin(record, field, fieldLabel)
    const { key } = pin
    if (pinnedCellKeys.has(key)) {
      setPinnedCellAnnotations(prev => prev.filter(pin => pin.key !== key))
      setSelectedAnnotationKeys(prev => prev.filter(k => k !== key))
      return
    }
    setPinnedCellAnnotations(prev => [...prev, pin])
    setSelectedAnnotationKeys(prev => [...prev, key])
  }, [pinnedCellKeys])

  const annotationOptions = useMemo(() => [
    ...pinnedCellAnnotations,
    ...issueOptions,
  ], [pinnedCellAnnotations, issueOptions])
  const selectedAnnotations = useMemo<ReviewAnnotation[]>(() => {
    const selectedSet = new Set(selectedAnnotationKeys)
    return annotationOptions.filter((opt) => selectedSet.has(opt.key)).map((opt) => opt.annotation)
  }, [annotationOptions, selectedAnnotationKeys])

  const scopedRecords = useMemo(() => {
    if (scope === 'current' && activeImage) {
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

  const { rateNotices, missingRate } = useMemo(() => {
    let missingKey: string | undefined
    const groups = new Map<string, RateReference>()
    const products = new Map(images.map(img => [img.id, img.normalized_product?.trim()]))
    for (const row of scopedRecords) {
      const flags = submission?.validation.record_issues[row.id] ?? row.flags
      const flag = flags.find(f => ['PRICE_CONFLICT', 'RATE_NOT_IN_MASTER', 'MISSING_UNIT_PRICE'].includes(f.code))
      if (!flag && row.unit_price != null) continue
      const product_key = (row.image_id != null && products.get(row.image_id)) || row.product_spec.trim()
      if (!product_key) continue
      const workshop = row.workshop.trim()
      const key = JSON.stringify([product_key, row.process_type, workshop])
      if (row.unit_price == null || flags.some(f => !f.resolved && ['RATE_NOT_IN_MASTER', 'MISSING_UNIT_PRICE'].includes(f.code))) missingKey ??= key
      if (!groups.get(key)?.unit_price) groups.set(key, { product_key, process_type: row.process_type, workshop, unit_price: row.unit_price })
    }
    return { rateNotices: [...groups.values()], missingRate: missingKey ? groups.get(missingKey) : undefined }
  }, [scopedRecords, submission, images])

  const whole = useMemo(() => summarize(records, images), [records, images])
  const summary = useMemo(() => scope === 'current' && activeImage
    ? summarize(scopedRecords, [activeImage]) : whole, [scope, activeImage, scopedRecords, whole])
  const { risks, requiredRiskKeys } = useMemo(() => submission
    ? approvalRisks(submission, whole.net)
    : { risks: [], requiredRiskKeys: [] }, [submission, whole.net])
  const failed = images.filter(img => img.ocr_status === 'failed').length
  const errors = submission?.validation.error_count ?? 0
  const blocked = [hasProcessingImages && '图片仍在等待或识别中', failed && `${failed} 张图片识别失败，需重识别或转手工`,
    errors && `${errors} 处阻断错误未解决`, conflictError && '请重新加载最新版本'].filter(Boolean).join('；')
  const riskList = JSON.stringify([submission?.version, requiredRiskKeys, risks])
  const riskAccepted = acceptedRiskList === riskList
  const canApprove = !blocked && (!risks.length || riskAccepted)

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

  const focusImage = useCallback((imageId: number | null) => {
    if (imageId !== null && imageId !== activeImageId) {
      setActiveImageId(imageId)
      setFlashSeq((seq) => seq + 1)
    }
  }, [activeImageId])

  const handleSelectImage = (imageId: number) => {
    setActiveImageId(imageId)
    setSelectedRecordId(null)
    setActiveCellColIndex(null)
    setFocusTarget(null)
    setFocusedSheetField(null)
  }

  const handleRowFocus = useCallback((recordId: number, imageId: number | null, colIndex: number | null = null, autoZoom = false) => {
    setSelectedRecordId(recordId)
    setActiveCellColIndex(colIndex)
    if (autoZoom) setSpotlightAutoZoomSeq(seq => seq + 1)
    setFocusedSheetField(null)
    focusImage(imageId)
  }, [focusImage])

  const handleFocusAnnotation = useCallback(
    (ann: ReviewAnnotation, code?: string) => {
      focusImage(ann.image_id ?? null)
      setSelectedRecordId(ann.record_id ?? null)
      const lowConfidence = code === 'LOW_CONFIDENCE' && records.find(row => row.id === ann.record_id)
      setActiveCellColIndex(lowConfidence ? resolveLowConfidenceCellCol(lowConfidence) : dailyColumn(ann.field))
      if (lowConfidence) setSpotlightAutoZoomSeq(seq => seq + 1)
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
    [focusImage, records],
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

  useRegisterShortcuts([
    { id: 'help', keys: '?', label: '快捷键帮助', group: 'help' },
    { id: 'issue', keys: 'Alt + ↓ / ↑', label: '下一处 / 上一处问题', group: 'issues', enabled: issueOptions.length > 0 },
    { id: 'zoom', keys: '+ / -', label: '缩放原图', group: 'image', enabled: !!activeImage },
    { id: 'rotate', keys: 'R', label: '旋转原图', group: 'image', enabled: !!activeImage },
    { id: 'fit', keys: '0', label: '适应窗口', group: 'image', enabled: !!activeImage },
    { id: 'switch', keys: '← →', label: '切换图片', group: 'image', enabled: images.length > 1 },
  ])
  useEffect(
    () => issueOptions.length ? bindIssueShortcuts(handleNextIssue, handlePrevIssue) : undefined,
    [handleNextIssue, handlePrevIssue, issueOptions.length],
  )

  const handleBackToList = () => {
    navigate('/admin/submissions' + buildReturnSearch(fromSearch), {
      state: { fromKey, returnUserId: user?.id, returnTargetId: submissionId,
        returnOutcome: postReviewReceipt?.action, returnNumber: submission?.submission_no },
    })
  }

  const handleReview = async (action: 'approve' | 'reject') => {
    if (!submission || submitting || conflictError || submission.version !== reviewVersion.current ||
      (action === 'approve' && !canApprove)) return
    const comment = action === 'reject' ? reviewComment.trim() : approveComment.trim()
    if (action === 'reject' && !comment) {
      showToast('请填写退回原因', 'warning')
      return
    }
    detailRequest.current++
    setSubmitting(true)
    try {
      const updated = await adminApi.reviewSubmission(submission.id, {
        action,
        review_comment: comment || undefined,
        risk_acknowledgements: action === 'approve' ? requiredRiskKeys : undefined,
        version: submission.version,
        annotations: action === 'reject' && selectedAnnotations.length > 0 ? selectedAnnotations : undefined,
      })
      guide.stopReplay()
      void guide.refreshGuide()
      applySubmission(updated)
      setConflictError(null)
      setRejectModalOpen(false)
      setApproveModalOpen(false)
      setReviewComment('')
      setApproveComment('')
      setSelectedAnnotationKeys([])
      setPinnedCellAnnotations([])
      const receipt = { id: updated.id, submission_no: updated.submission_no, action }
      pushRecentlyReviewed({ ...receipt, at: new Date().toISOString(), uploaderName: updated.uploader_name,
        workDate: updated.work_date, totalAmount: sumRecordAmountsExact(updated.records) }, user?.id)
      setPostReviewReceipt(receipt)
      showToast(action === 'approve' ? '已审核通过' : '已退回财务修改', 'success')
      void refreshBadgeCount()
      void loadNeighbors()
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setAcceptedRiskList(null)
        setConflictError(CONFLICT_MESSAGE)
      } else {
        showToast(translateError(err), 'error')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleReopen = async () => {
    if (!submission || submitting || conflictError || submission.version !== reviewVersion.current) return
    const reason = reopenReason.trim()
    if (!reason) {
      showToast('请填写撤销审核原因', 'warning')
      return
    }
    detailRequest.current++
    setSubmitting(true)
    try {
      const updated = await adminApi.reopenSubmission(submission.id, {
        reason,
        version: submission.version,
      })
      applySubmission(updated)
      setConflictError(null)
      setReopenModalOpen(false)
      setReopenReason('')
      removeRecentlyReviewed(updated.id, user?.id)
      setPostReviewReceipt({
        id: updated.id,
        submission_no: updated.submission_no,
        action: 'reopen',
      })
      showToast('已撤销审核，单据恢复为待审核状态', 'success')
      void refreshBadgeCount()
      void loadNeighbors()
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflictError(CONFLICT_MESSAGE)
      } else {
        showToast(translateError(err), 'error')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const executeExport = async (format: ExportFormat, includeNonApproved: boolean) => {
    if (!submission) return
    setExportingFormat(format)
    try {
      if (user?.is_mock_mode && !confirmMockExport()) return
      const receipt = await adminApi.exportSubmission(
        submission.id,
        format,
        submission.submission_no,
        includeNonApproved,
        user?.is_mock_mode || undefined,
        refreshUser,
      )
      showToast(formatExportReceipt(receipt), 'success', { duration: 6000 })
      void loadNeighbors()
      await loadDetail('reload')
    } catch (err) {
      showToast(translateError(err), 'error')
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
    if (submitting) return
    setSubmitting(true)
    void loadNeighbors()
    const detailOk = await loadDetail('conflict')
    setSubmitting(false)
    if (detailOk) showToast('已加载最新版本，请重新核实风险和定位批注后再决定', 'info')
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
  const exportWarning = submission.export_stale
    ? `旧导出工资表已失效，${submission.status === 'approved' ? '请立即' : '重新通过后须'}重新导出并替换旧文件。`
    : '撤销重开后旧导出工资表立即失效，重新通过后须重新导出并替换旧文件。'
  const nextInQueue = neighbors?.next_in_queue_id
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
                  navigate(`/admin/submissions/${neighbors.prev_id}`, { state: { fromSearch, fromKey } })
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
                  navigate(`/admin/submissions/${neighbors.next_id}`, { state: { fromSearch, fromKey } })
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
            <Badge tone={meta.tone}>{isPending ? '待审核' : meta.label}</Badge>
            <ExportStatus submission={submission} />
            {neighbors && <Badge tone="slate">当前筛选 · 剩 {formatNumber(neighbors.remaining_in_queue ?? neighbors.remaining_pending_count)} 单</Badge>}
            {queueFailed && <Button variant="outline" size="xs" onClick={() => void loadNeighbors()}>队列 — 重试</Button>}

            <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-slate-500">
              <span className="whitespace-nowrap">
                上传人：
                <strong className="font-medium text-slate-700">{submission.uploader_name}</strong>
              </span>
              <span className="tabular-nums whitespace-nowrap">· 日期 {formatWorkDate(submission.work_date, 'full')}</span>
              <span className="tabular-nums whitespace-nowrap">
                · 整单合计{' '}
                <strong className="font-semibold text-blue-700">{money(whole.current)}</strong>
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
                  撤销重开
                </Button>
              </>
            )}

            {isPending && (
              <>
                <span className="h-4 w-px bg-slate-200" />
                {pinnedCellAnnotations.length > 0 && <Badge tone="rose">已标记 {pinnedCellAnnotations.length} 处定位</Badge>}
                <Button variant="danger-outline" size="sm" onClick={() => setRejectModalOpen(true)}>
                  <XCircle className="h-3.5 w-3.5" />
                  退回修改
                </Button>
                <Button variant="emerald" size="sm" disabled={!!blocked || submitting} title={blocked || undefined}
                  onClick={() => { setAcceptedRiskList(null); setApproveModalOpen(true) }}>
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  审核通过
                </Button>
              </>
            )}
          </div>
        </div>

        <div className="flex h-10 shrink-0 items-center gap-3 overflow-x-auto border-b border-blue-100 bg-blue-50 px-4 text-xs whitespace-nowrap tabular-nums text-slate-800">
          <div className="flex rounded border border-blue-200 bg-white">
            {(['all', 'current'] as const).map(value => (
              <button key={value} type="button" aria-pressed={scope === value} onClick={() => setScope(value)}
                disabled={value === 'current' && !activeImage}
                className="rounded px-2 py-1 aria-pressed:bg-blue-700 aria-pressed:text-white disabled:opacity-50">
                {value === 'all' ? '整单' : '当前图'}
              </button>
            ))}
          </div>
          <span>OCR 原算 {money(summary.original)} → 当前金额 <strong>{money(summary.current)}</strong>（净变动 {money(summary.net, true)}）</span>
          <span>｜人工变动 {summary.edited} 条</span>
          <button type="button" disabled={!summary.target} className="text-blue-700 hover:underline disabled:text-slate-500"
            onClick={() => {
              const row = summary.target
              if (row) handleFocusAnnotation({ image_id: row.image_id, record_id: row.id, message: '最大单笔异动' })
            }}>｜最大单笔异动 {money(summary.largest, true)} {summary.target && '↗'}</button>
          <span>｜整单待签收 {risks.length} 项</span>
        </div>
        {submission.status !== 'approved' && submission.rule_change_notice?.trim() && (
          <div role="status" className="shrink-0 border-b border-blue-100 bg-blue-50 px-4 py-1 text-xs text-blue-800">
            {displaySystemText(submission.rule_change_notice)}
          </div>
        )}
        {isPending && !conflictError && blocked && <div role="alert" className="shrink-0 bg-rose-50 px-4 py-1 text-xs text-rose-800">
          {blocked}，暂不能通过。{hasProcessingImages && '请等待识别完成。'}{!!(failed || errors) && '请退回修改，由财务处理后重新提交。'}
        </div>}
        {isPending && !blocked && risks.length > 0 && <p className="shrink-0 bg-amber-50 px-4 py-1 text-xs text-amber-900">
          {whole.net !== 0n && `整单净变动 ${money(whole.net, true)}。`}请在「审核通过」中核实并签收全部风险项，未签收不能通过。
        </p>}

        {(submission.export_stale || (canReopen && submission.exported_at)) && (
          <div role="alert" className="shrink-0 border-b border-rose-200 bg-rose-50 px-4 py-1 text-xs font-medium text-rose-900">{exportWarning}</div>
        )}

        {/* Conflict banner (HTTP 409) */}
        {conflictError && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-rose-300 bg-rose-50 px-4 py-2 text-xs text-rose-950">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
              <span className="font-semibold">数据版本冲突</span>
              <span role="alert">{conflictError}</span>
            </div>
            <Button variant="outline" size="xs" onClick={() => void handleReloadLatest()}>
              <RefreshCw className="h-3.5 w-3.5" />
              重新加载最新版本
            </Button>
          </div>
        )}

        {!isPending && (approveComment || reviewComment) && (
          <details className="max-h-32 shrink-0 overflow-auto bg-amber-50 px-4 py-2 text-xs text-amber-950">
            <summary className="cursor-pointer">工单状态已变化，查看保留的未提交意见</summary>
            {approveComment && <p className="whitespace-pre-wrap wrap-anywhere">审核意见：{approveComment}</p>}
            {reviewComment && <p className="whitespace-pre-wrap wrap-anywhere">退回原因：{reviewComment}</p>}
          </details>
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
              {neighbors && nextInQueue != null && (
                <Button
                  variant="primary"
                  size="xs"
                  onClick={() =>
                    navigate(`/admin/submissions/${nextInQueue}`, {
                      state: { fromSearch, fromKey },
                    })
                  }
                >
                  <span>
                    继续审核当前队列（剩余 {formatNumber(neighbors.remaining_in_queue)} 单）
                  </span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              )}
              {postReviewReceipt.action !== 'reopen' && neighbors?.remaining_in_queue === 0 && (
                <span>当前队列已清空，全局剩余 {formatNumber(neighbors.remaining_global_pending)} 单待审核。
                  {neighbors.remaining_global_pending != null && neighbors.remaining_global_pending > 0 && (
                    <>是否切换到全局队列？ <Button variant="primary" size="xs"
                      onClick={() => navigate('/admin/submissions?status=pending_review')}>切换到全局待审核</Button></>
                  )}
                </span>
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
              <span className="font-semibold">审核通过</span>
              <span className="tabular-nums">
                {submission.reviewer_name || EMPTY} · {formatDateTime(submission.reviewed_at)}
              </span>
              {submission.review_comment && <span>· 意见：{submission.review_comment}</span>}
            </div>
          </div>
        )}
        {submission.status === 'rejected' && (
          <div className="flex shrink-0 items-center gap-2 border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-800">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />
            <span className="font-semibold">已退回</span>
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
          storageKey="worklog_split_admin"
          minLeftPx={340}
          minRightPx={660}
          defaultRatio={45}
          left={
            <ImageViewer
              images={images}
              activeImageId={activeImage?.id ?? null}
              onSelectImage={handleSelectImage}
              activeRecordId={selectedRecordId}
              activeCellColIndex={activeCellColIndex}
              spotlightAutoZoomSeq={spotlightAutoZoomSeq}
              onSelectRecordByImageClick={recordId => {
                setSelectedRecordId(recordId)
                setActiveCellColIndex(null)
                setFocusedSheetField(null)
                if (!visibleRecords.some(row => row.id === recordId)) setAdminFilter('all')
                setFocusTarget({ recordId, seq: Date.now() })
              }}
              flashSeq={flashSeq}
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
                displayedRecords={visibleRecords}
                readOnly={true}
                adminFilter={adminFilter}
                onAdminFilterChange={filter => { setAdminFilter(filter); onFilterChange(filter) }}
                editedCount={summary.edited}
                adminIssueCount={scopedRecords.filter(recordHasFlagIssue).length}
                priceNoticeSlot={<>
                  <span className="text-xs text-slate-600">明细：{scope === 'all' ? '整单' : '当前图'} · 校验：整单</span>
                  <PriceLibraryNotice readOnly records={scopedRecords} recordIssues={submission.validation.record_issues} />
                </>}
              />

              {rateNotices.length > 0 && <div className="max-h-20 shrink-0 overflow-auto border-b border-amber-200 bg-amber-50 px-3 text-xs">
                {missingRate && !guide.loading && !guide.loadFailed && !guide.skipped && !guide.hasSeenHint('missing-rate') && (
                  <div className="flex items-center justify-between gap-2 text-amber-950">
                    <span>缺少工价？核实后可<button type="button" className="min-h-8 text-wl-strong underline"
                      onClick={() => { guide.markHintSeen('missing-rate'); setRateReference(missingRate) }}>就地补录工价</button>。</span>
                    <button type="button" className="min-h-8 hover:underline" onClick={() => guide.markHintSeen('missing-rate')}>知道了</button>
                  </div>
                )}
                {rateNotices.map((rate, i) => (
                  <div key={i} className="flex items-center justify-between gap-2 py-1">
                    <span className="wrap-anywhere">{rate.product_key} / {processLabels[rate.process_type]} / {rate.workshop || '通用'}</span>
                    <button type="button" className="shrink-0 text-blue-700 hover:underline" onClick={() => setRateReference(rate)}>去补录/核对工价 ▸</button>
                  </div>
                ))}
              </div>}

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

              {activeImage?.ocr_status === 'manual' && (
                <div className="flex shrink-0 items-start gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-700">
                  <Badge tone="slate">图 {images.indexOf(activeImage) + 1} · 手工录入</Badge>
                  {activeImage.ocr_error?.trim() && (
                    <details key={activeImage.id} className="min-w-0 flex-1">
                      <summary className="cursor-pointer text-blue-700">查看原始识别失败信息</summary>
                      <p className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap wrap-anywhere">{activeImage.ocr_error}</p>
                    </details>
                  )}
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
                onPinCellIssue={isPending ? handlePinCellIssue : undefined}
                pinnedCellKeys={isPending ? pinnedCellKeys : undefined}
                onOpenDuplicateSubmission={id => window.open(`/admin/submissions/${id}`, '_blank', 'noopener,noreferrer')}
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

        {rateReference && <MasterDataQuickDrawer reference={rateReference} approved={submission.status === 'approved'}
          onClose={() => setRateReference(null)} onSaved={() => {
            setRateReference(null)
            setSubmitting(true)
            showToast('工价已保存，正在重新校验单据', 'success')
            void loadNeighbors()
            void loadDetail('reload').then(ok => {
              if (!ok) setConflictError('工价已保存，单据重新校验失败，请重新加载')
              setSubmitting(false)
            })
          }} />}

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
                disabled={!!conflictError || !reviewComment.trim()}
                loading={submitting}
              >
                确认退回修改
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

          <p className="mb-3 text-sm text-slate-700">退回后财务需按原因修改并重新提交。请写明问题和修改要求。</p>
          <div className="mb-2.5 flex flex-wrap gap-1.5">
            {REJECT_PHRASES.map((phrase) => (
              <button
                key={phrase}
                type="button"
                aria-pressed={reviewComment.includes(phrase)}
                onClick={() => setReviewComment(prev => prev.includes(phrase)
                  ? prev.split(phrase).join('').replace(/；{2,}/g, '；').trim().replace(/^；|；$/g, '')
                  : [prev.trim(), phrase].filter(Boolean).join('；'))}
                className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 cursor-pointer"
              >
                {reviewComment.includes(phrase) ? '−' : '+'} {phrase}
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

          {annotationOptions.length > 0 && (
            <div className="mt-3">
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span className="font-medium text-slate-700">
                  定位批注（可选）
                </span>
                <span className="text-slate-400 tabular-nums">
                  已选 {formatNumber(selectedAnnotations.length)} / {formatNumber(annotationOptions.length)}
                </span>
              </div>
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50/60 p-2">
                {annotationOptions.map((opt) => {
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
          title="确认审核通过"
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
                disabled={!canApprove}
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
              {money(whole.current)}
            </strong>
            ）与原图核对无误？
          </p>
          {blocked && <p role="alert" className="mb-2 text-sm text-rose-700">无法通过：{blocked}</p>}
          {risks.length > 0 && <div className="mb-3 rounded-md bg-amber-50 p-3 text-sm text-amber-950">
            <strong>整单风险清单（{risks.length} 项）</strong>
            <p>请逐项核实净变动或提醒，未签收不能通过；有误请退回修改。</p>
            <ol className="my-2 max-h-48 list-decimal space-y-1 overflow-y-auto pl-5 text-xs">
              {risks.map((risk, i) => <li key={i}>{risk}</li>)}
            </ol>
            <label className="flex items-center gap-2 font-medium">
              <input type="checkbox" checked={riskAccepted} disabled={submitting || !!conflictError} onChange={e => setAcceptedRiskList(e.target.checked ? riskList : null)} />
              我已核对上述风险确认放行
            </label>
          </div>}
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
          title="撤销重开"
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
                disabled={!!conflictError || !reopenReason.trim()}
                loading={submitting}
              >
                确认撤销重开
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

          {(submission.export_stale || submission.exported_at) && (
            <div className="mb-3 flex items-start gap-2 rounded-lg border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
              <div>
                <p className="font-semibold">{submission.export_stale ? '数据已变更，请重新导出' : '该单据已导出'}</p>
                <p className="mt-0.5">若曾正式导出，旧导出工资表立即失效，重新通过后须重新导出并替换旧文件。</p>
              </div>
            </div>
          )}

          <p className="mb-2.5 text-xs text-slate-600">
            工单 <strong className="font-mono text-slate-900 tabular-nums">{submission.submission_no}</strong> 重开后回到待审核状态。
          </p>
          <textarea
            rows={3}
            value={reopenReason}
            onChange={(e) => setReopenReason(e.target.value)}
            placeholder="撤销审核原因（必填）"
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
              <p className="mt-1">该单据未通过审核，仍要导出？</p>
            </div>
          </div>
        </Modal>
      </div>
    </NarrowScreenGuard>
  )
}
