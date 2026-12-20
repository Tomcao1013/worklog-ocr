import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  History,
  Loader2,
  Redo2,
  Undo2,
  UploadCloud,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { financeApi } from '../../api/endpoints'
import type {
  DailyCell,
  FinanceSummaryOut,
  ProcessType,
  ReviewAnnotation,
  SubmissionDetail,
  SubmissionImage,
  SubmissionImageUpdatePayload,
  ValidationSummary,
  WorkRecord,
  WorkRecordUpsertPayload,
} from '../../api/types'
import {
  collectNavigationIssues,
  computePreviewAmount,
  computeRecordManuallyEdited,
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
import { RecordTable, type FocusField, type FocusTarget } from '../../components/workbench/RecordTable'
import { formatAnnotationPrefix, ReviewTimeline } from '../../components/workbench/ReviewTimeline'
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
  formatTimeHM,
  formatUnitPrice,
  formatWait,
  formatWorkDate,
  hoursSince,
  STATUS_META,
  todayIsoDate,
} from '../../utils/format'
import { bindIssueShortcuts, isDialogOpen, isEditableKeyboardTarget } from '../../utils/keyboard'
import {
  createEmptyHistory,
  pushHistory,
  redoHistory,
  undoHistory,
  type HistoryStack,
} from '../../utils/workbenchHistory'

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error'

interface WorkbenchSnapshot {
  records: WorkRecord[]
  images: SubmissionImage[]
  workDate: string
  remark: string
}

const OCR_TIMEOUT_MS = 120_000
const PENDING_REVIEW_POLL_MS = 15_000

let tempImageIdCounter = -1
let tempRecordIdCounter = -1

const EMPTY_VALIDATION: ValidationSummary = {
  can_submit: false,
  error_count: 0,
  warning_count: 0,
  unresolved_warning_count: 0,
  batch_errors: [],
  sheet_issues: {},
  record_issues: {},
  thresholds: { ocr_low_confidence: 0.85, workload_high_warning: 5000 },
}

function isValidImageFile(file: File): boolean {
  return (
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.type) ||
    /\.(jpe?g|png|webp)$/i.test(file.name)
  )
}

function isOcrActive(status: SubmissionImage['ocr_status']): boolean {
  return status === 'pending' || status === 'processing'
}

function mapFieldNameToFocusField(field?: string | null): FocusField | undefined {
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

function mapIssueFieldToFocusField(issue: IssueTarget): FocusField | undefined {
  if (issue.code === 'ROW_SUM_MISMATCH') return 'daily_cells'
  return mapFieldNameToFocusField(issue.field)
}

function recordHasFlagIssue(record: WorkRecord): boolean {
  return (record.flags || []).some((f) => f.severity === 'error' || f.severity === 'warning')
}

function buildSavePayload(
  workDate: string,
  remark: string,
  images: SubmissionImage[],
  records: WorkRecord[],
  version: number,
) {
  const imageUpdates: SubmissionImageUpdatePayload[] = images
    .filter((img) => img.id > 0)
    .map((img) => ({
      id: img.id,
      sheet_no: img.sheet_no ?? null,
      normalized_product: img.normalized_product ?? null,
      main_unit_price: img.main_unit_price ?? null,
      resolved_sheet_flags: img.resolved_sheet_flags || [],
    }))

  const recordUpdates: WorkRecordUpsertPayload[] = records.map((rec, idx) => ({
    id: rec.id > 0 ? rec.id : null,
    image_id: rec.image_id !== null && rec.image_id > 0 ? rec.image_id : null,
    row_index: idx,
    section: rec.section,
    block_index: rec.block_index,
    emp_label_raw: rec.emp_label_raw || rec.staff_code || '',
    staff_code: rec.staff_code || '',
    staff_name: rec.staff_name || '',
    workshop: rec.workshop || '',
    process_type: rec.process_type,
    product_spec: rec.product_spec || '',
    quantity: rec.quantity,
    quantity_source: rec.quantity_source,
    unit: rec.unit || '条',
    unit_price: rec.unit_price,
    note: rec.note ?? null,
    is_verified: rec.is_verified,
    is_altered: rec.is_altered,
    resolved_flags: rec.resolved_flags || [],
    daily_cells: (rec.daily_cells || []).map((cell) => ({
      col_index: cell.col_index,
      day_number: cell.day_number ?? null,
      date_header_raw: cell.date_header_raw ?? null,
      raw_text: cell.raw_text ?? null,
      value: cell.value ?? null,
      is_altered: cell.is_altered,
      is_red_ink: cell.is_red_ink,
      confidence: cell.confidence ?? null,
    })),
  }))

  return {
    work_date: workDate,
    remark,
    version,
    images: imageUpdates,
    records: recordUpdates,
  }
}

export function FinanceWorkbenchPage() {
  const { id } = useParams<{ id?: string }>()
  const navigate = useNavigate()
  const { showToast } = useToast()
  const { refreshBadgeCount } = useAuth()

  const submissionId = id ? Number(id) : null

  // Empty state form
  const [draftDate, setDraftDate] = useState(todayIsoDate)
  const [draftRemark, setDraftRemark] = useState('')
  const [isDragging, setIsDragging] = useState(false)
  const emptyFileInputRef = useRef<HTMLInputElement>(null)

  // Loaded submission state
  const [loading, setLoading] = useState(false)
  const [submission, setSubmission] = useState<SubmissionDetail | null>(null)
  const [workDate, setWorkDate] = useState(todayIsoDate)
  const [remark, setRemark] = useState('')
  const [images, setImages] = useState<SubmissionImage[]>([])
  const [records, setRecords] = useState<WorkRecord[]>([])
  const [activeImageId, setActiveImageId] = useState<number | null>(null)
  const [selectedRecordId, setSelectedRecordId] = useState<number | null>(null)
  const [flashSeq, setFlashSeq] = useState(0)
  const [scope, setScope] = useState<ViewScope>('current')
  const [onlyIssues, setOnlyIssues] = useState(false)
  const [readonlyFilter, setReadonlyFilter] = useState<AdminRecordFilter>('all')
  const [rejectionCollapsed, setRejectionCollapsed] = useState(false)
  const [timelineOpen, setTimelineOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [reprocessingImageId, setReprocessingImageId] = useState<number | null>(null)
  const [timedOutImageIds, setTimedOutImageIds] = useState<Set<number>>(() => new Set())

  // Save, conflict, history, focus & submit state
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null)
  const [conflictError, setConflictError] = useState<string | null>(null)
  const [resolvingConflict, setResolvingConflict] = useState(false)
  const [history, setHistory] = useState<HistoryStack<WorkbenchSnapshot>>(createEmptyHistory)
  const [submitModalOpen, setSubmitModalOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(null)
  const [focusedSheetField, setFocusedSheetField] = useState<string | null>(null)
  const [activeIssueIndex, setActiveIssueIndex] = useState<number>(-1)

  // Refs synced with latest mutable state to avoid stale closures on debounced/immediate saves & polling
  const submissionRef = useRef<SubmissionDetail | null>(null)
  const workDateRef = useRef(workDate)
  const remarkRef = useRef(remark)
  const imagesRef = useRef<SubmissionImage[]>([])
  const recordsRef = useRef<WorkRecord[]>([])
  const dirtyRef = useRef(false)
  const saveStateRef = useRef<SaveState>('idle')
  const saveTimerRef = useRef<number | null>(null)
  const pollingInFlightRef = useRef(false)
  const pendingReviewPollInFlightRef = useRef(false)
  const ocrPendingSinceRef = useRef<Map<number, number>>(new Map())
  const skipNextLoadIdRef = useRef<number | null>(null)
  const optimisticUrlsRef = useRef<string[]>([])

  submissionRef.current = submission
  workDateRef.current = workDate
  remarkRef.current = remark
  imagesRef.current = images
  recordsRef.current = records
  saveStateRef.current = saveState

  const isEditable = submission ? submission.status === 'draft' || submission.status === 'rejected' : false

  const applySubmissionDetail = useCallback((detail: SubmissionDetail, preserveActiveImage = true) => {
    submissionRef.current = detail
    workDateRef.current = detail.work_date
    remarkRef.current = detail.remark || ''
    imagesRef.current = detail.images
    recordsRef.current = detail.records

    setSubmission(detail)
    setWorkDate(detail.work_date)
    setRemark(detail.remark || '')
    setImages(detail.images)
    setRecords(detail.records)
    setActiveImageId((prev) => {
      if (preserveActiveImage && prev !== null && detail.images.some((i) => i.id === prev)) {
        return prev
      }
      return detail.images[0]?.id ?? null
    })
  }, [])

  // Cleanup optimistic preview URLs
  const clearOptimisticUrls = useCallback(() => {
    optimisticUrlsRef.current.forEach((u) => URL.revokeObjectURL(u))
    optimisticUrlsRef.current = []
  }, [])

  useEffect(() => clearOptimisticUrls, [clearOptimisticUrls])

  // Load submission when :id changes
  useEffect(() => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    // Flush dirty edits for the previous submission before switching to a different ID
    const prevSub = submissionRef.current
    if (
      dirtyRef.current &&
      prevSub &&
      prevSub.id !== submissionId &&
      (prevSub.status === 'draft' || prevSub.status === 'rejected')
    ) {
      const payload = buildSavePayload(
        workDateRef.current,
        remarkRef.current,
        imagesRef.current,
        recordsRef.current,
        prevSub.version,
      )
      void financeApi.updateSubmission(prevSub.id, payload).catch(() => {})
    }

    dirtyRef.current = false
    setSaveState('idle')
    setConflictError(null)
    setHistory(createEmptyHistory())
    ocrPendingSinceRef.current.clear()
    setTimedOutImageIds(new Set())
    setActiveIssueIndex(-1)
    setFocusTarget(null)
    setSelectedRecordId(null)
    setFocusedSheetField(null)
    setTimelineOpen(false)

    if (!submissionId) {
      submissionRef.current = null
      imagesRef.current = []
      recordsRef.current = []
      setSubmission(null)
      setImages([])
      setRecords([])
      setActiveImageId(null)
      setScope('current')
      setOnlyIssues(false)
      setReadonlyFilter('all')
      setLoading(false)
      return
    }

    if (skipNextLoadIdRef.current === submissionId) {
      skipNextLoadIdRef.current = null
      return
    }

    let cancelled = false
    setLoading(true)
    financeApi
      .getSubmission(submissionId)
      .then((detail) => {
        if (cancelled) return
        applySubmissionDetail(detail, false)
        setScope('current')
        setOnlyIssues(false)
        setReadonlyFilter('all')
        setRejectionCollapsed(false)
      })
      .catch((err) => {
        if (cancelled) return
        showToast(err instanceof ApiError ? err.message : '加载提交单失败', 'error')
        navigate('/finance/submissions', { replace: true })
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [submissionId, applySubmissionDetail, navigate, showToast])

  // Track first-seen timestamps for active OCR images & prune settled ones
  useEffect(() => {
    const now = Date.now()
    const activeIds = new Set<number>()
    for (const img of images) {
      if (img.id > 0 && isOcrActive(img.ocr_status)) {
        activeIds.add(img.id)
        if (!ocrPendingSinceRef.current.has(img.id)) {
          ocrPendingSinceRef.current.set(img.id, now)
        }
      }
    }
    for (const idKey of Array.from(ocrPendingSinceRef.current.keys())) {
      if (!activeIds.has(idKey)) {
        ocrPendingSinceRef.current.delete(idKey)
      }
    }
    setTimedOutImageIds((prev) => {
      let changed = false
      const next = new Set<number>()
      for (const idKey of prev) {
        if (activeIds.has(idKey)) {
          next.add(idKey)
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [images])

  // Poll every 1500ms while any persisted image has ocr_status pending | processing
  // Pauses when document.hidden is true; immediately polls when tab becomes visible; flags >= 120s timeouts.
  const hasPendingOcr = useMemo(
    () => images.some((img) => img.id > 0 && isOcrActive(img.ocr_status)),
    [images],
  )

  useEffect(() => {
    const subId = submission?.id
    if (!subId || !hasPendingOcr || uploading) return

    let cancelled = false
    const checkOcrTimeouts = () => {
      const now = Date.now()
      const newlyTimedOut: number[] = []
      for (const [imgId, since] of ocrPendingSinceRef.current.entries()) {
        if (now - since >= OCR_TIMEOUT_MS) {
          newlyTimedOut.push(imgId)
        }
      }
      if (newlyTimedOut.length > 0) {
        setTimedOutImageIds((prev) => {
          let changed = false
          const next = new Set(prev)
          for (const imgId of newlyTimedOut) {
            if (!next.has(imgId)) {
              next.add(imgId)
              changed = true
            }
          }
          return changed ? next : prev
        })
      }
    }

    const poll = async () => {
      if (cancelled || document.hidden || pollingInFlightRef.current) return
      checkOcrTimeouts()
      pollingInFlightRef.current = true
      try {
        const latest = await financeApi.getSubmission(subId)
        if (cancelled || submissionRef.current?.id !== subId) return

        if (!dirtyRef.current && saveStateRef.current !== 'saving') {
          applySubmissionDetail(latest, true)
        } else {
          // Merge only newly settled images & their records without clobbering unsaved edits
          const prevImages = imagesRef.current
          const settledIds = new Set<number>()
          for (const latestImg of latest.images) {
            const prevImg = prevImages.find((p) => p.id === latestImg.id)
            if (prevImg && isOcrActive(prevImg.ocr_status) && !isOcrActive(latestImg.ocr_status)) {
              settledIds.add(latestImg.id)
            }
          }

          if (settledIds.size > 0) {
            const latestById = new Map(latest.images.map((i) => [i.id, i]))
            const mergedImages = prevImages.map((img) =>
              settledIds.has(img.id) ? latestById.get(img.id) || img : img,
            )
            const preservedRecords = recordsRef.current.filter(
              (r) => r.image_id === null || !settledIds.has(r.image_id),
            )
            const newSettledRecords = latest.records.filter(
              (r) => r.image_id !== null && settledIds.has(r.image_id),
            )
            const mergedRecords = [...preservedRecords, ...newSettledRecords]

            imagesRef.current = mergedImages
            recordsRef.current = mergedRecords
            setImages(mergedImages)
            setRecords(mergedRecords)
            setSubmission((prev) =>
              prev ? { ...prev, validation: latest.validation, images: mergedImages, records: mergedRecords } : latest,
            )
          } else {
            // Update ocr_status transitions (e.g. pending -> processing) on still-active images
            const latestById = new Map(latest.images.map((i) => [i.id, i]))
            const updatedImages = prevImages.map((img) => {
              const incoming = latestById.get(img.id)
              if (incoming && isOcrActive(img.ocr_status)) {
                return { ...img, ocr_status: incoming.ocr_status, ocr_error: incoming.ocr_error }
              }
              return img
            })
            imagesRef.current = updatedImages
            setImages(updatedImages)
          }
        }
      } catch {
        // Ignore transient poll errors; next tick retries
      } finally {
        pollingInFlightRef.current = false
      }
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void poll()
      }
    }

    const timer = window.setInterval(() => {
      void poll()
    }, 1500)
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [submission?.id, hasPendingOcr, uploading, applySubmissionDetail])

  // Lightweight 15s polling + window focus refresh while submission is pending_review
  const submissionStatus = submission?.status
  useEffect(() => {
    const subId = submission?.id
    if (!subId || submissionStatus !== 'pending_review') return

    let cancelled = false
    const refreshStatus = async () => {
      if (cancelled || document.hidden || pendingReviewPollInFlightRef.current) return
      pendingReviewPollInFlightRef.current = true
      try {
        const latest = await financeApi.getSubmission(subId)
        if (cancelled || submissionRef.current?.id !== subId) return
        if (latest.status !== submissionRef.current?.status || latest.version !== submissionRef.current?.version) {
          applySubmissionDetail(latest, true)
          void refreshBadgeCount()
        }
      } catch {
        // Ignore transient errors
      } finally {
        pendingReviewPollInFlightRef.current = false
      }
    }

    const handleFocus = () => {
      void refreshStatus()
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refreshStatus()
      }
    }

    const timer = window.setInterval(() => {
      void refreshStatus()
    }, PENDING_REVIEW_POLL_MS)
    window.addEventListener('focus', handleFocus)
    document.addEventListener('visibilitychange', handleVisibility)

    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', handleFocus)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [submission?.id, submissionStatus, applySubmissionDetail, refreshBadgeCount])

  // Save handler with optional synchronous state overrides
  const saveNow = useCallback(
    async (
      silent = true,
      overrides?: {
        workDate?: string
        remark?: string
        images?: SubmissionImage[]
        records?: WorkRecord[]
        version?: number
      },
    ): Promise<SubmissionDetail | null> => {
      const currentSub = submissionRef.current
      if (!currentSub) return null
      const editable = currentSub.status === 'draft' || currentSub.status === 'rejected'
      if (!editable || uploading) return currentSub

      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }

      const nextWorkDate = overrides?.workDate ?? workDateRef.current
      const nextRemark = overrides?.remark ?? remarkRef.current
      const nextImages = overrides?.images ?? imagesRef.current
      const nextRecords = overrides?.records ?? recordsRef.current
      const nextVersion = overrides?.version ?? currentSub.version

      setSaveState('saving')
      saveStateRef.current = 'saving'

      try {
        const payload = buildSavePayload(nextWorkDate, nextRemark, nextImages, nextRecords, nextVersion)
        const updated = await financeApi.updateSubmission(currentSub.id, payload)
        dirtyRef.current = false
        setConflictError(null)
        setSaveState('saved')
        saveStateRef.current = 'saved'
        setLastSavedAt(new Date())
        applySubmissionDetail(updated, true)
        if (!silent) showToast('草稿已保存', 'success')
        return updated
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          // Optimistic lock conflict: preserve local edits and show conflict banner
          setConflictError('单据已在其他窗口修改。')
          setSaveState('error')
          saveStateRef.current = 'error'
          if (!silent) {
            showToast('保存冲突，请重新加载或覆盖重试', 'warning')
          }
          return null
        }
        setSaveState('error')
        saveStateRef.current = 'error'
        if (!silent) {
          showToast(err instanceof ApiError ? err.message : '保存失败', 'error')
        }
        return null
      }
    },
    [uploading, applySubmissionDetail, showToast],
  )

  const flushSave = useCallback(async (): Promise<SubmissionDetail | null> => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const currentSub = submissionRef.current
    if (!currentSub) return null
    const editable = currentSub.status === 'draft' || currentSub.status === 'rejected'
    if (!dirtyRef.current || !editable) return currentSub
    return saveNow(true)
  }, [saveNow])

  const handleReloadLatestAfterConflict = useCallback(async () => {
    const currentSub = submissionRef.current
    if (!currentSub || resolvingConflict) return
    setResolvingConflict(true)
    try {
      const latest = await financeApi.getSubmission(currentSub.id)
      dirtyRef.current = false
      setConflictError(null)
      setSaveState('idle')
      saveStateRef.current = 'idle'
      setHistory(createEmptyHistory())
      applySubmissionDetail(latest, true)
      showToast('已重新加载最新版本', 'info')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '重新加载失败', 'error')
    } finally {
      setResolvingConflict(false)
    }
  }, [resolvingConflict, applySubmissionDetail, showToast])

  const handleOverwriteRetryAfterConflict = useCallback(async () => {
    const currentSub = submissionRef.current
    if (!currentSub || resolvingConflict) return
    setResolvingConflict(true)
    try {
      const latest = await financeApi.getSubmission(currentSub.id)
      const mergedSub = { ...currentSub, version: latest.version }
      submissionRef.current = mergedSub
      setSubmission(mergedSub)
      const saved = await saveNow(false, { version: latest.version })
      if (saved) {
        setConflictError(null)
      }
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '覆盖重试失败', 'error')
    } finally {
      setResolvingConflict(false)
    }
  }, [resolvingConflict, saveNow, showToast])

  const handleNavigateBack = useCallback(async () => {
    await flushSave()
    navigate('/finance/submissions')
  }, [flushSave, navigate])

  const handleExportApproved = useCallback(async () => {
    const currentSub = submissionRef.current
    if (!currentSub || exporting) return
    setExporting(true)
    try {
      await financeApi.exportSubmission(currentSub.id, 'xlsx', currentSub.submission_no)
      showToast('工资单导出成功', 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '导出工资单失败', 'error')
    } finally {
      setExporting(false)
    }
  }, [exporting, showToast])

  const scheduleAutoSave = useCallback(() => {
    const currentSub = submissionRef.current
    if (!currentSub) return
    const editable = currentSub.status === 'draft' || currentSub.status === 'rejected'
    if (!editable) return

    dirtyRef.current = true
    setSaveState('dirty')
    saveStateRef.current = 'dirty'
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => {
      void saveNow(true)
    }, 1500)
  }, [saveNow])

  const captureSnapshot = useCallback(
    (): WorkbenchSnapshot => ({
      records: recordsRef.current,
      images: imagesRef.current,
      workDate: workDateRef.current,
      remark: remarkRef.current,
    }),
    [],
  )

  const recordHistoryBeforeEdit = useCallback(
    (coalesceKey?: string) => {
      const snap = captureSnapshot()
      setHistory((prev) => pushHistory(prev, snap, coalesceKey))
    },
    [captureSnapshot],
  )

  const applySnapshot = useCallback(
    (snap: WorkbenchSnapshot) => {
      recordsRef.current = snap.records
      imagesRef.current = snap.images
      workDateRef.current = snap.workDate
      remarkRef.current = snap.remark
      setRecords(snap.records)
      setImages(snap.images)
      setWorkDate(snap.workDate)
      setRemark(snap.remark)
      scheduleAutoSave()
    },
    [scheduleAutoSave],
  )

  const handleUndo = useCallback(() => {
    if (!isEditable || uploading) return
    setHistory((prev) => {
      const result = undoHistory(prev, captureSnapshot())
      if (!result) return prev
      applySnapshot(result.snapshot)
      return result.stack
    })
  }, [isEditable, uploading, captureSnapshot, applySnapshot])

  const handleRedo = useCallback(() => {
    if (!isEditable || uploading) return
    setHistory((prev) => {
      const result = redoHistory(prev, captureSnapshot())
      if (!result) return prev
      applySnapshot(result.snapshot)
      return result.stack
    })
  }, [isEditable, uploading, captureSnapshot, applySnapshot])

  // Keyboard shortcuts: Ctrl/Cmd+Z (undo), Shift+Ctrl/Cmd+Z or Ctrl+Y (redo)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isEditable || uploading || submitModalOpen) return
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      if (isDialogOpen() || isEditableKeyboardTarget(e.target)) return

      const key = e.key.toLowerCase()
      if (key === 'z' && !e.shiftKey) {
        if (history.past.length > 0) {
          e.preventDefault()
          handleUndo()
        }
      } else if ((key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey)) {
        if (history.future.length > 0) {
          e.preventDefault()
          handleRedo()
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isEditable, uploading, submitModalOpen, history.past.length, history.future.length, handleUndo, handleRedo])

  // Clear debounce timer on unmount
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
    }
  }, [])

  // beforeunload warning when unsaved changes exist
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current || saveStateRef.current === 'saving') {
        e.preventDefault()
      }
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [])

  // Derived validation & navigation issues
  const validation = submission?.validation || EMPTY_VALIDATION

  const currentDetailForNav = useMemo<SubmissionDetail | null>(() => {
    if (!submission) return null
    return { ...submission, images, records }
  }, [submission, images, records])

  const navigationIssues = useMemo(
    () => (currentDetailForNav ? collectNavigationIssues(currentDetailForNav) : []),
    [currentDetailForNav],
  )

  useEffect(() => {
    if (navigationIssues.length === 0) {
      setActiveIssueIndex(-1)
    } else if (activeIssueIndex >= navigationIssues.length) {
      setActiveIssueIndex(0)
    }
  }, [navigationIssues.length, activeIssueIndex])

  const activeImage = useMemo(
    () => images.find((img) => img.id === activeImageId) || images[0] || null,
    [images, activeImageId],
  )

  const scopedRecords = useMemo(() => {
    if (scope === 'current' && activeImage && images.length >= 2) {
      return records.filter((r) => r.image_id === activeImage.id)
    }
    if (scope === 'current' && activeImage && images.length === 1) {
      return records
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

  const readonlyCounts = useMemo(() => {
    let edited = 0
    let issues = 0
    for (const r of scopedRecords) {
      if (r.ocr_snapshot === null || r.is_manually_edited) edited++
      if (recordHasFlagIssue(r)) issues++
    }
    return { edited, issues }
  }, [scopedRecords])

  const visibleRecords = useMemo(() => {
    if (isEditable || readonlyFilter === 'all') return scopedRecords
    return scopedRecords.filter((r) => {
      if (readonlyFilter === 'edited') return r.ocr_snapshot === null || r.is_manually_edited
      if (readonlyFilter === 'issues') return recordHasFlagIssue(r)
      return true
    })
  }, [isEditable, readonlyFilter, scopedRecords])

  const currentImageRecordCount = useMemo(() => {
    if (!activeImage) return records.length
    return records.filter((r) => r.image_id === activeImage.id).length
  }, [records, activeImage])

  const verifiedVisibleCount = useMemo(
    () => visibleRecords.filter((r) => r.is_verified).length,
    [visibleRecords],
  )

  const focusImage = useCallback((imageId: number | null) => {
    if (imageId !== null && imageId !== activeImageId) {
      setActiveImageId(imageId)
      setFlashSeq((seq) => seq + 1)
    }
  }, [activeImageId])

  const handleRowFocus = (recordId: number, imageId: number | null) => {
    setSelectedRecordId(recordId)
    if (focusTarget && focusTarget.recordId !== recordId) setFocusTarget(null)
    setFocusedSheetField(null)
    focusImage(imageId)
  }

  // Jump to an IssueTarget across images, sheet headers, and record cells
  const navigateToIssue = useCallback(
    (issue: IssueTarget) => {
      focusImage(issue.imageId)
      setSelectedRecordId(issue.recordId ?? null)
      if (issue.kind === 'sheet') {
        setScope('current')
        setFocusTarget(null)
        setFocusedSheetField(issue.field)
      } else if (issue.recordId !== undefined) {
        if (issue.imageId === null) setScope('all')
        if (readonlyFilter === 'edited') setReadonlyFilter('all')
        setFocusedSheetField(null)
        setFocusTarget({
          recordId: issue.recordId,
          field: mapIssueFieldToFocusField(issue),
          seq: Date.now(),
        })
      }
    },
    [focusImage, readonlyFilter],
  )

  const handleNextIssue = useCallback(() => {
    if (navigationIssues.length === 0) return
    const nextIdx = (activeIssueIndex + 1) % navigationIssues.length
    setActiveIssueIndex(nextIdx)
    navigateToIssue(navigationIssues[nextIdx])
  }, [navigationIssues, activeIssueIndex, navigateToIssue])

  const handlePrevIssue = useCallback(() => {
    if (navigationIssues.length === 0) return
    const prevIdx =
      activeIssueIndex <= 0 ? navigationIssues.length - 1 : activeIssueIndex - 1
    setActiveIssueIndex(prevIdx)
    navigateToIssue(navigationIssues[prevIdx])
  }, [navigationIssues, activeIssueIndex, navigateToIssue])

  useEffect(() => bindIssueShortcuts(handleNextIssue, handlePrevIssue), [handleNextIssue, handlePrevIssue])

  // Upload files (empty-state draft creation or appending to existing submission)
  const handleFilesSelected = useCallback(
    async (rawFiles: File[]) => {
      const validFiles = rawFiles.filter(isValidImageFile)
      if (validFiles.length === 0) {
        showToast('请选择 JPG、PNG 或 WEBP 格式的图片文件', 'warning')
        return
      }
      if (uploading) return

      setUploading(true)
      try {
        let targetSub = submissionRef.current
        if (!targetSub) {
          targetSub = await financeApi.createSubmission({
            work_date: draftDate,
            remark: draftRemark,
          })
          skipNextLoadIdRef.current = targetSub.id
          applySubmissionDetail(targetSub, false)
          navigate(`/finance/workbench/${targetSub.id}`, { replace: true })
        } else {
          await flushSave()
        }

        // Optimistic preview placeholders
        const baseOrder = imagesRef.current.length
        const placeholders: SubmissionImage[] = validFiles.map((file, idx) => {
          const url = URL.createObjectURL(file)
          optimisticUrlsRef.current.push(url)
          return {
            id: tempImageIdCounter--,
            submission_id: targetSub!.id,
            original_filename: file.name || `pasted_${idx + 1}.png`,
            sort_order: baseOrder + idx,
            ocr_provider: 'pending',
            ocr_status: 'pending',
            created_at: new Date().toISOString(),
            extra_specs: [],
            date_columns: [],
            triage_status: 'yellow',
            flags: [],
            resolved_sheet_flags: [],
            process_totals: {},
            local_preview_url: url,
          }
        })

        const nextWithPlaceholders = [...imagesRef.current, ...placeholders]
        imagesRef.current = nextWithPlaceholders
        setImages(nextWithPlaceholders)
        setActiveImageId(placeholders[0].id)

        const updated = await financeApi.uploadImages(targetSub.id, validFiles)
        clearOptimisticUrls()
        applySubmissionDetail(updated, false)

        const firstNew =
          updated.images[updated.images.length - validFiles.length] || updated.images[0]
        if (firstNew) setActiveImageId(firstNew.id)

        const pendingCount = updated.images
          .slice(-validFiles.length)
          .filter((img) => isOcrActive(img.ocr_status)).length
        const failedCount = updated.images
          .slice(-validFiles.length)
          .filter((img) => img.ocr_status === 'failed').length

        if (pendingCount > 0) {
          showToast(`已上传 ${formatNumber(validFiles.length)} 张原图，识别中…`, 'info')
        } else if (failedCount > 0) {
          showToast(`已上传 ${formatNumber(validFiles.length)} 张，其中 ${formatNumber(failedCount)} 张识别失败`, 'warning')
        } else {
          showToast(`已上传 ${formatNumber(validFiles.length)} 张原图并完成识别`, 'success')
        }
        setLastSavedAt(new Date())
        setSaveState('saved')
      } catch (err) {
        clearOptimisticUrls()
        showToast(err instanceof ApiError ? err.message : '上传图片失败', 'error')
        if (submissionRef.current) {
          const refreshed = await financeApi
            .getSubmission(submissionRef.current.id)
            .catch(() => null)
          if (refreshed) applySubmissionDetail(refreshed, true)
        } else {
          imagesRef.current = []
          setImages([])
        }
      } finally {
        setUploading(false)
      }
    },
    [
      draftDate,
      draftRemark,
      uploading,
      navigate,
      showToast,
      flushSave,
      clearOptimisticUrls,
      applySubmissionDetail,
    ],
  )

  // Global paste listener
  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      if (submission && !isEditable) return
      const activeEl = document.activeElement
      const tag = activeEl?.tagName.toLowerCase()
      const isTextInput =
        tag === 'input' || tag === 'textarea' || (activeEl as HTMLElement)?.isContentEditable
      if (submission && isTextInput) return

      const items = Array.from(e.clipboardData?.items || [])
      const imageFiles = items
        .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((f): f is File => f !== null)

      if (imageFiles.length > 0) {
        e.preventDefault()
        void handleFilesSelected(imageFiles)
      }
    }
    window.addEventListener('paste', handlePaste)
    return () => window.removeEventListener('paste', handlePaste)
  }, [submission, isEditable, handleFilesSelected])

  const handleDeleteImage = async (imageId: number) => {
    if (!submission || !isEditable) return
    if (dirtyRef.current) await saveNow(true)
    try {
      const updated = await financeApi.deleteImage(submission.id, imageId)
      applySubmissionDetail(updated, true)
      showToast('已删除原图及关联明细', 'success')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '删除原图失败', 'error')
    }
  }

  const handleReprocessImage = async (imageId: number) => {
    if (!submission || !isEditable || reprocessingImageId !== null) return
    if (dirtyRef.current) {
      const saved = await flushSave()
      if (!saved) {
        showToast('保存当前修改失败，请先重试保存', 'error')
        return
      }
    }
    // Reset timeout state & pending-since timestamp for this image
    ocrPendingSinceRef.current.set(imageId, Date.now())
    setTimedOutImageIds((prev) => {
      if (!prev.has(imageId)) return prev
      const next = new Set(prev)
      next.delete(imageId)
      return next
    })

    setReprocessingImageId(imageId)
    try {
      const updated = await financeApi.reprocessImage(submission.id, imageId)
      applySubmissionDetail(updated, true)
      showToast('已重新识别', 'info')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '重新识别请求失败', 'error')
    } finally {
      setReprocessingImageId(null)
    }
  }

  // Focus a structured review annotation (from rejection banner or ReviewTimeline)
  const handleFocusAnnotation = useCallback(
    (ann: ReviewAnnotation) => {
      const record = recordsRef.current.find((row) => row.id === ann.record_id)
      const imageId = record?.image_id ?? ann.image_id ?? null
      focusImage(imageId)
      setSelectedRecordId(ann.record_id ?? null)
      if (ann.record_id != null) {
        if (imageId === null) setScope('all')
        setOnlyIssues(false)
        setReadonlyFilter('all')
        setFocusedSheetField(null)
        setFocusTarget({
          recordId: ann.record_id,
          field: mapFieldNameToFocusField(ann.field),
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

  // SheetHeaderCard callbacks
  const handleChangeHeader = (
    imageId: number,
    patch: Partial<Pick<SubmissionImage, 'sheet_no' | 'normalized_product' | 'main_unit_price'>>,
  ) => {
    const fieldKey = Object.keys(patch).sort().join(',')
    recordHistoryBeforeEdit(`sheet:${imageId}:${fieldKey}`)
    const nextImages = imagesRef.current.map((img) =>
      img.id === imageId ? { ...img, ...patch } : img,
    )
    imagesRef.current = nextImages
    setImages(nextImages)
    scheduleAutoSave()
  }

  const handleApplyMainPrice = (imageId: number, price: number) => {
    recordHistoryBeforeEdit()
    const nextImages = imagesRef.current.map((img) =>
      img.id === imageId ? { ...img, main_unit_price: price } : img,
    )
    let affected = 0
    const nextRecords = recordsRef.current.map((rec) => {
      if (rec.image_id !== imageId || rec.process_type !== 'main') return rec
      affected++
      const next: WorkRecord = {
        ...rec,
        unit_price: price,
        amount: computePreviewAmount(rec.quantity, price),
      }
      next.is_manually_edited = computeRecordManuallyEdited(next)
      return next
    })
    imagesRef.current = nextImages
    recordsRef.current = nextRecords
    setImages(nextImages)
    setRecords(nextRecords)
    dirtyRef.current = true
    void saveNow(true, { images: nextImages, records: nextRecords }).then((ok) => {
      if (ok) {
        showToast(
          affected > 0
            ? `已将主单价 ${formatUnitPrice(price)} 应用到 ${formatNumber(affected)} 条主加工明细`
            : `已保存主单价 ${formatUnitPrice(price)}`,
          'success',
        )
      }
    })
  }

  const handleToggleSheetFlag = (imageId: number, flagCode: string) => {
    const nextImages = imagesRef.current.map((img) => {
      if (img.id !== imageId) return img
      const set = new Set(img.resolved_sheet_flags || [])
      if (set.has(flagCode)) set.delete(flagCode)
      else set.add(flagCode)
      const nextResolved = Array.from(set)
      const nextFlags = (img.flags || []).map((f) =>
        f.code === flagCode ? { ...f, resolved: set.has(flagCode) } : f,
      )
      return { ...img, resolved_sheet_flags: nextResolved, flags: nextFlags }
    })
    imagesRef.current = nextImages
    setImages(nextImages)
    dirtyRef.current = true
    void saveNow(true, { images: nextImages })
  }

  // RecordTable callbacks
  const handleUpdateRecord = (recordId: number, patch: Partial<WorkRecord>) => {
    const fieldKey = Object.keys(patch).sort().join(',')
    recordHistoryBeforeEdit(`record:${recordId}:${fieldKey}`)
    const nextRecords = recordsRef.current.map((rec) => {
      if (rec.id !== recordId) return rec
      const next: WorkRecord = { ...rec, ...patch }
      next.amount = computePreviewAmount(next.quantity, next.unit_price)
      next.is_manually_edited = computeRecordManuallyEdited(next)
      return next
    })
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    scheduleAutoSave()
  }

  const handleUpdateDailyCell = (recordId: number, colIndex: number, value: number | null) => {
    recordHistoryBeforeEdit(`record:${recordId}:cell:${colIndex}`)
    const nextRecords = recordsRef.current.map((rec) => {
      if (rec.id !== recordId) return rec
      const existing = rec.daily_cells || []
      const idx = existing.findIndex((c) => c.col_index === colIndex)
      const rowImg = imagesRef.current.find((img) => img.id === rec.image_id)
      const colHeader = rowImg?.date_columns?.find((dc) => dc.col_index === colIndex)

      let nextCells: DailyCell[]
      if (idx >= 0) {
        nextCells = existing.map((c, i) =>
          i === idx
            ? {
                ...c,
                value,
                raw_text: value === null ? '' : String(value),
              }
            : c,
        )
      } else {
        nextCells = [
          ...existing,
          {
            col_index: colIndex,
            day_number: colHeader?.day_number ?? null,
            date_header_raw: colHeader?.raw_text ?? null,
            raw_text: value === null ? '' : String(value),
            value,
            is_altered: false,
            is_red_ink: false,
            confidence: null,
          },
        ]
      }
      return { ...rec, daily_cells: nextCells }
    })
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    scheduleAutoSave()
  }

  const handleToggleRecordFlag = (recordId: number, flagCode: string) => {
    const nextRecords = recordsRef.current.map((rec) => {
      if (rec.id !== recordId) return rec
      const set = new Set(rec.resolved_flags || [])
      if (set.has(flagCode)) set.delete(flagCode)
      else set.add(flagCode)
      const nextResolved = Array.from(set)
      const nextFlags = (rec.flags || []).map((f) =>
        f.code === flagCode ? { ...f, resolved: set.has(flagCode) } : f,
      )
      return { ...rec, resolved_flags: nextResolved, flags: nextFlags }
    })
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    dirtyRef.current = true
    void saveNow(true, { records: nextRecords })
  }

  const handleRevertRecord = (recordId: number) => {
    recordHistoryBeforeEdit()
    const nextRecords = recordsRef.current.map((rec) => {
      if (rec.id !== recordId || !rec.ocr_snapshot) return rec
      const snap = rec.ocr_snapshot
      return {
        ...rec,
        staff_code: snap.staff_code,
        staff_name: snap.staff_name,
        process_type: snap.process_type,
        product_spec: snap.product_spec,
        quantity: snap.quantity,
        unit: snap.unit,
        unit_price: snap.unit_price,
        amount: computePreviewAmount(snap.quantity, snap.unit_price),
        is_manually_edited: false,
      }
    })
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    scheduleAutoSave()
  }

  const handleDeleteRecord = (recordId: number) => {
    recordHistoryBeforeEdit()
    const nextRecords = recordsRef.current.filter((r) => r.id !== recordId)
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    scheduleAutoSave()
  }

  const handleAddRecord = (processType: ProcessType = 'main') => {
    if (!submission) return
    recordHistoryBeforeEdit()
    const targetImg =
      (activeImage && activeImage.id > 0 ? activeImage : images.find((i) => i.id > 0)) || null
    const defaultSpec =
      processType === 'main'
        ? targetImg?.normalized_product || ''
        : processType === 'chemao'
          ? '车毛'
          : '称毛'
    const defaultPrice = processType === 'main' ? (targetImg?.main_unit_price ?? null) : null
    const nowIso = new Date().toISOString()
    const newId = tempRecordIdCounter--

    const newRec: WorkRecord = {
      id: newId,
      submission_id: submission.id,
      image_id: targetImg?.id ?? null,
      row_index: recordsRef.current.length,
      section: processType === 'main' ? 'upper_main' : 'bottom_process',
      block_index: 1,
      emp_label_raw: '',
      staff_code: '',
      staff_name: '',
      workshop: '',
      process_type: processType,
      product_spec: defaultSpec,
      quantity: null,
      quantity_source: 'manual',
      unit: '条',
      unit_price: defaultPrice,
      amount: null,
      confidence: null,
      is_altered: false,
      flags: [],
      resolved_flags: [],
      is_verified: false,
      is_manually_edited: true,
      ocr_snapshot: null,
      daily_cells: [],
      note: null,
      created_at: nowIso,
      updated_at: nowIso,
    }
    const nextRecords = [...recordsRef.current, newRec]
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    setFocusedSheetField(null)
    setSelectedRecordId(newId)
    setFocusTarget({ recordId: newId, field: 'staff_code', seq: Date.now() })
    scheduleAutoSave()
  }

  const handleVerifyAll = () => {
    recordHistoryBeforeEdit()
    const visibleIds = new Set(visibleRecords.map((r) => r.id))
    const targetValue = !(visibleRecords.length > 0 && verifiedVisibleCount === visibleRecords.length)
    const nextRecords = recordsRef.current.map((r) =>
      visibleIds.has(r.id) ? { ...r, is_verified: targetValue } : r,
    )
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    scheduleAutoSave()
  }

  // Submit flow: save dirty edits first so backend L3 validation is authoritative
  const handleClickSubmit = async () => {
    if (!submission || !isEditable || uploading) return
    if (hasPendingOcr) {
      showToast('仍有单据正在识别中，请等待全部完成', 'warning')
      return
    }

    let latestDetail: SubmissionDetail = submission
    if (dirtyRef.current) {
      const saved = await saveNow(true)
      if (!saved) {
        showToast('提交前保存草稿失败，请重试', 'error')
        return
      }
      latestDetail = saved
    }

    const latestValidation = latestDetail.validation
    if (!latestValidation.can_submit) {
      const batchMsg = latestValidation.batch_errors[0]?.message
      showToast(
        batchMsg || `还有 ${formatNumber(latestValidation.error_count)} 处错误`,
        'error',
      )
      const issues = collectNavigationIssues(latestDetail)
      const firstErrorIdx = issues.findIndex((i) => i.severity === 'error')
      if (firstErrorIdx >= 0) {
        setActiveIssueIndex(firstErrorIdx)
        navigateToIssue(issues[firstErrorIdx])
      }
      return
    }

    setSubmitModalOpen(true)
  }

  const handleConfirmSubmit = async () => {
    if (!submission) return
    setSubmitting(true)
    try {
      const updated = await financeApi.submitSubmission(submission.id)
      applySubmissionDetail(updated, true)
      dirtyRef.current = false
      setSaveState('idle')
      setSubmitModalOpen(false)
      showToast('已提交复核', 'success')
      void refreshBadgeCount()
    } catch (err) {
      if (err instanceof ApiError) {
        showToast(err.message, 'error')
        const refreshed = await financeApi.getSubmission(submission.id).catch(() => null)
        if (refreshed) {
          applySubmissionDetail(refreshed, true)
          const issues = collectNavigationIssues(refreshed)
          const firstErr = issues.findIndex((i) => i.severity === 'error')
          if (firstErr >= 0) {
            setSubmitModalOpen(false)
            setActiveIssueIndex(firstErr)
            navigateToIssue(issues[firstErr])
          }
        }
      } else {
        showToast('提交失败，请稍后重试', 'error')
      }
    } finally {
      setSubmitting(false)
    }
  }

  // Summary for submit confirmation modal
  const submitSummary = useMemo(() => {
    let greenSheets = 0
    let yellowSheets = 0
    let redSheets = 0
    for (const img of images) {
      if (img.triage_status === 'green') greenSheets++
      else if (img.triage_status === 'red') redSheets++
      else yellowSheets++
    }

    let totalQuantity = 0
    let totalAmount = 0
    let unverifiedCount = 0
    for (const r of records) {
      if (r.quantity !== null && Number.isFinite(r.quantity)) totalQuantity += r.quantity
      const amt = computePreviewAmount(r.quantity, r.unit_price) ?? r.amount
      if (amt !== null && Number.isFinite(amt)) totalAmount += amt
      if (!r.is_verified) unverifiedCount++
    }

    const unresolvedSheetWarnings: { sheetNo: string | null; filename: string; message: string }[] = []
    for (const img of images) {
      for (const f of img.flags || []) {
        if (f.severity === 'warning' && !f.resolved) {
          unresolvedSheetWarnings.push({
            sheetNo: img.sheet_no ?? null,
            filename: img.original_filename,
            message: f.message,
          })
        }
      }
    }

    return {
      greenSheets,
      yellowSheets,
      redSheets,
      totalQuantity: Number(totalQuantity.toFixed(4)),
      totalAmount: Number(totalAmount.toFixed(2)),
      unverifiedCount,
      unresolvedSheetWarnings,
    }
  }, [images, records])

  // ===== State A: Finance home =====
  if (!submissionId && !submission) {
    return (
      <div className="mx-auto flex max-w-4xl flex-col gap-3 px-6 py-5">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-lg border border-slate-200 bg-white px-5 py-3">
          <div className="flex items-center gap-2">
            <label htmlFor="draft-date" className="text-xs font-medium text-slate-600">
              记账日期
            </label>
            <input
              id="draft-date"
              type="date"
              value={draftDate}
              onChange={(e) => setDraftDate(e.target.value)}
              className="h-8 rounded-md border border-slate-200 bg-slate-50 px-2.5 text-sm text-slate-900 tabular-nums focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div className="flex min-w-[260px] flex-1 items-center gap-2">
            <label htmlFor="draft-remark" className="text-xs font-medium text-slate-600 whitespace-nowrap">
              批次备注
            </label>
            <input
              id="draft-remark"
              type="text"
              value={draftRemark}
              onChange={(e) => setDraftRemark(e.target.value)}
              placeholder="车间、班次或特殊说明（选填）"
              className="h-8 w-full rounded-md border border-slate-200 bg-slate-50 px-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        </div>

        <div>
          <input
            ref={emptyFileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            className="hidden"
            onChange={(e) => {
              const list = Array.from(e.target.files || [])
              if (list.length > 0) void handleFilesSelected(list)
              e.target.value = ''
            }}
          />
          <div
            role="button"
            tabIndex={0}
            onClick={() => emptyFileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                emptyFileInputRef.current?.click()
              }
            }}
            onDragOver={(e) => {
              e.preventDefault()
              setIsDragging(true)
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault()
              setIsDragging(false)
              const files = Array.from(e.dataTransfer.files || [])
              if (files.length > 0) void handleFilesSelected(files)
            }}
            className={`flex w-full cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed px-6 py-10 text-center transition-colors ${
              isDragging
                ? 'border-blue-500 bg-blue-50'
                : 'border-slate-300 bg-white hover:border-blue-400 hover:bg-blue-50/40'
            }`}
          >
            <p className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <UploadCloud className="h-5 w-5 text-blue-600" />
              点击选择或拖入车间产量单图片
            </p>
            <p className="mt-2 text-xs text-slate-500">
              JPG / PNG / WEBP，可多选，可粘贴截图（Ctrl/⌘ + V）
            </p>
          </div>
        </div>

        <FinanceHomeSummary />
      </div>
    )
  }

  // ===== Loading state =====
  if (loading || !submission) {
    return (
      <div className="flex h-[calc(100vh-56px)] items-center justify-center gap-2 text-sm text-slate-500">
        <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
        <span>正在加载工作台…</span>
      </div>
    )
  }

  const statusMeta = STATUS_META[submission.status]
  const showSheetHeader = Boolean(
    scope === 'current' &&
      activeImage &&
      activeImage.id > 0 &&
      !isOcrActive(activeImage.ocr_status),
  )

  const reviewEvents = submission.review_events || []
  const latestRejectAnnotations: ReviewAnnotation[] = (() => {
    for (let i = reviewEvents.length - 1; i >= 0; i--) {
      if (reviewEvents[i].action === 'reject') {
        return reviewEvents[i].annotations || []
      }
    }
    return []
  })()

  return (
    <NarrowScreenGuard backLabel="返回我的提交" onBack={() => void handleNavigateBack()}>
      <div className="flex h-[calc(100vh-56px)] w-full flex-col overflow-hidden">
        {/* 52px context action bar */}
        <div className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => void handleNavigateBack()}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>返回</span>
            </button>
            <span className="h-4 w-px bg-slate-200" />
            <span className="truncate font-mono tabular-nums text-sm font-semibold text-slate-900" title={submission.submission_no}>
              {submission.submission_no}
            </span>
            <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>

            {isEditable ? (
              <>
                <input
                  type="date"
                  value={workDate}
                  disabled={uploading}
                  onChange={(e) => {
                    recordHistoryBeforeEdit('meta:workDate')
                    workDateRef.current = e.target.value
                    setWorkDate(e.target.value)
                    scheduleAutoSave()
                  }}
                  aria-label="记账日期"
                  className="ml-1 h-7 rounded-md border border-slate-200 bg-slate-50 px-2 text-xs text-slate-800 tabular-nums focus:border-blue-500 focus:bg-white focus:outline-none disabled:opacity-50"
                />
                <input
                  type="text"
                  value={remark}
                  disabled={uploading}
                  onChange={(e) => {
                    recordHistoryBeforeEdit('meta:remark')
                    remarkRef.current = e.target.value
                    setRemark(e.target.value)
                    scheduleAutoSave()
                  }}
                  placeholder="批次备注（选填）"
                  className="h-7 w-44 min-w-0 rounded-md border border-slate-200 bg-slate-50 px-2 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none disabled:opacity-50 xl:w-64"
                />
              </>
            ) : (
              <div className="flex min-w-0 items-center gap-2 text-xs text-slate-500">
                <span className="whitespace-nowrap tabular-nums">日期 {formatWorkDate(submission.work_date, 'full')}</span>
                {submission.remark && (
                  <span className="truncate max-w-xs" title={submission.remark}>
                    · {submission.remark}
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {hasPendingOcr && (
              <span className="inline-flex items-center gap-1.5 rounded-md bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>识别中…</span>
              </span>
            )}
            {reviewEvents.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setTimelineOpen((v) => !v)}
                title="审核记录"
                aria-label={`审核记录 (${formatNumber(reviewEvents.length)})`}
                aria-expanded={timelineOpen}
                className="max-xl:px-2"
              >
                <History className="h-3.5 w-3.5" />
                <span className="hidden xl:inline">审核记录 ({formatNumber(reviewEvents.length)})</span>
              </Button>
            )}
            {isEditable && (
              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleUndo}
                  disabled={history.past.length === 0 || uploading}
                  aria-label="撤销"
                  title="撤销 (Ctrl/⌘ + Z)"
                  className="max-xl:px-2"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                  <span className="hidden xl:inline">撤销</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleRedo}
                  disabled={history.future.length === 0 || uploading}
                  aria-label="重做"
                  title="重做 (Ctrl/⌘ + Shift + Z / Ctrl + Y)"
                  className="max-xl:px-2"
                >
                  <Redo2 className="h-3.5 w-3.5" />
                  <span className="hidden xl:inline">重做</span>
                </Button>
              </div>
            )}
            <ShortcutHelp showHistory={isEditable} />
            {isEditable ? (
              <>
                <span className="text-xs text-slate-400">
                  {saveState === 'saving' && '保存中…'}
                  {saveState === 'dirty' && '有未保存修改'}
                  {saveState === 'saved' && lastSavedAt && `已保存 ${formatTimeHM(lastSavedAt)}`}
                  {saveState === 'error' && !conflictError && (
                    <button
                      type="button"
                      onClick={() => void saveNow(false)}
                      className="font-medium text-rose-600 underline cursor-pointer"
                    >
                      保存失败，点击重试
                    </button>
                  )}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void saveNow(false)}
                  disabled={saveState === 'saving' || uploading}
                >
                  暂存草稿
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void handleClickSubmit()}
                  disabled={uploading || hasPendingOcr}
                >
                  {submission.status === 'rejected' ? '重新提交复核' : '提交复核'}
                </Button>
              </>
            ) : (
              <>
                {submission.status === 'approved' && (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void handleExportApproved()}
                    loading={exporting}
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>导出工资单</span>
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => navigate('/finance/workbench')}>
                  新建上传
                </Button>
              </>
            )}
          </div>
        </div>

        {/* HTTP 409 optimistic lock conflict banner */}
        {conflictError && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
              <div className="leading-relaxed">
                <span className="font-semibold">保存冲突：</span>
                <span>{conflictError}</span>
                <span className="ml-1 text-amber-700">本地修改已保留。</span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void handleReloadLatestAfterConflict()}
                disabled={resolvingConflict}
              >
                重新加载最新版本
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => void handleOverwriteRetryAfterConflict()}
                loading={resolvingConflict}
              >
                覆盖重试
              </Button>
            </div>
          </div>
        )}

        {/* Rejection banner */}
        {submission.status === 'rejected' && (
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-800">
            <div className="flex items-start gap-2 min-w-0 flex-1">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
              <div className="min-w-0 flex-1">
                <div className={rejectionCollapsed ? 'truncate' : 'leading-relaxed'}>
                  <span className="font-semibold">退回原因：</span>
                  <span>{submission.review_comment || '管理员退回了此单据，请核对后重新提交'}</span>
                  {submission.reviewer_name && (
                    <span className="ml-2 text-rose-600/80 tabular-nums">
                      （{submission.reviewer_name} · {formatDateTime(submission.reviewed_at)}）
                    </span>
                  )}
                </div>
                {!rejectionCollapsed && latestRejectAnnotations.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {latestRejectAnnotations.map((ann, idx) => {
                      const prefix = formatAnnotationPrefix(ann, images, records)
                      return (
                        <button
                          key={`reject-ann-${idx}`}
                          type="button"
                          onClick={() => handleFocusAnnotation(ann)}
                          title={ann.message}
                          className="inline-flex max-w-full items-center gap-1 rounded-md border border-rose-300 bg-white/80 px-2 py-0.5 text-left text-[11px] text-rose-800 transition-colors hover:bg-rose-100 cursor-pointer"
                        >
                          {prefix && <span className="shrink-0 font-medium text-rose-700">{prefix}：</span>}
                          <span className="truncate">{ann.message}</span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setRejectionCollapsed((v) => !v)}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 font-medium text-rose-700 hover:bg-rose-100 cursor-pointer"
            >
              {rejectionCollapsed ? (
                <>
                  <span>展开</span>
                  <ChevronDown className="h-3.5 w-3.5" />
                </>
              ) : (
                <>
                  <span>收起</span>
                  <ChevronUp className="h-3.5 w-3.5" />
                </>
              )}
            </button>
          </div>
        )}

        {/* Approved banner */}
        {submission.status === 'approved' && (
          <div className="flex shrink-0 items-center gap-2 border-b border-emerald-200 bg-emerald-50 px-4 py-2 text-xs text-emerald-800">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
            <span className="font-semibold">已复核通过</span>
            <span className="text-emerald-700/90 tabular-nums">
              复核人：{submission.reviewer_name || EMPTY} · {formatDateTime(submission.reviewed_at)}
            </span>
            {submission.review_comment && (
              <span className="truncate text-emerald-700" title={submission.review_comment}>
                · 意见：{submission.review_comment}
              </span>
            )}
          </div>
        )}

        {/* Collapsible ReviewTimeline */}
        {reviewEvents.length > 0 && timelineOpen && (
          <div className="max-h-56 shrink-0 overflow-y-auto border-b border-slate-200 bg-slate-50 px-4 py-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">审核流转记录</span>
              <button
                type="button"
                onClick={() => setTimelineOpen(false)}
                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs font-medium text-slate-500 hover:bg-slate-200/70 hover:text-slate-700 cursor-pointer"
              >
                <span>收起</span>
                <ChevronUp className="h-3.5 w-3.5" />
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

        {/* Main SplitPane */}
        <SplitPane
          defaultRatio={45}
          left={
            <ImageViewer
              images={images}
              activeImageId={activeImage?.id ?? null}
              flashSeq={flashSeq}
              onSelectImage={(imgId) => {
                setActiveImageId(imgId)
                setSelectedRecordId(null)
                setFocusTarget(null)
                setFocusedSheetField(null)
              }}
              records={records}
              editable={isEditable}
              disabled={uploading}
              onAddFiles={(files) => void handleFilesSelected(files)}
              onDeleteImage={handleDeleteImage}
              onReprocessImage={handleReprocessImage}
              reprocessingImageId={reprocessingImageId}
            />
          }
          right={
            <>
              <ValidationBar
                validation={validation}
                imageCount={images.length}
                scope={scope}
                onScopeChange={setScope}
                currentImageRecordCount={currentImageRecordCount}
                totalRecordCount={records.length}
                readOnly={!isEditable}
                onlyIssues={onlyIssues}
                onToggleOnlyIssues={() => setOnlyIssues((v) => !v)}
                issueCount={navigationIssues.length}
                activeIssueIndex={activeIssueIndex}
                onPrevIssue={handlePrevIssue}
                onNextIssue={handleNextIssue}
                verifiedCount={verifiedVisibleCount}
                visibleRecordCount={visibleRecords.length}
                onVerifyAll={handleVerifyAll}
                adminFilter={readonlyFilter}
                onAdminFilterChange={setReadonlyFilter}
                editedCount={readonlyCounts.edited}
                adminIssueCount={readonlyCounts.issues}
              />
              <PriceLibraryNotice recordIssues={validation.record_issues} />

              {showSheetHeader && activeImage && (
                <SheetHeaderCard
                  image={activeImage}
                  readOnly={!isEditable || uploading}
                  focusedField={focusedSheetField}
                  onChangeHeader={handleChangeHeader}
                  onApplyMainPrice={handleApplyMainPrice}
                  onToggleResolveFlag={handleToggleSheetFlag}
                />
              )}

              <RecordTable
                mode={isEditable ? 'edit' : 'readonly'}
                images={images}
                activeImageId={activeImage?.id ?? null}
                scope={scope}
                records={visibleRecords}
                onlyIssues={isEditable ? onlyIssues : false}
                focusTarget={focusTarget}
                selectedRecordId={selectedRecordId}
                onRowFocus={handleRowFocus}
                disabled={uploading}
                lowConfidenceThreshold={submission.validation.thresholds.ocr_low_confidence}
                timedOutImageIds={timedOutImageIds}
                reprocessingImageId={reprocessingImageId}
                onSelectImage={(imgId) => {
                  setActiveImageId(imgId)
                  setFocusedSheetField(null)
                }}
                onUpdateRecord={handleUpdateRecord}
                onUpdateDailyCell={handleUpdateDailyCell}
                onToggleResolveFlag={handleToggleRecordFlag}
                onRevertRecord={handleRevertRecord}
                onDeleteRecord={handleDeleteRecord}
                onAddRecord={handleAddRecord}
                onDeleteFailedImage={(imgId) => void handleDeleteImage(imgId)}
                onReprocessImage={(imgId) => void handleReprocessImage(imgId)}
              />
            </>
          }
        />

        {/* Submit confirmation modal */}
        <Modal
          open={submitModalOpen}
          onClose={() => !submitting && setSubmitModalOpen(false)}
          title={submission.status === 'rejected' ? '确认重新提交复核' : '确认提交复核'}
          footer={
            <>
              <Button variant="outline" onClick={() => setSubmitModalOpen(false)} disabled={submitting}>
                返回检查
              </Button>
              <Button variant="primary" onClick={handleConfirmSubmit} loading={submitting}>
                确认提交
              </Button>
            </>
          }
        >
          <dl className="grid grid-cols-2 gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs">
            <div>
              <dt className="text-slate-500">记账日期</dt>
              <dd className="mt-0.5 font-semibold text-slate-900 tabular-nums">{formatWorkDate(workDate, 'full')}</dd>
            </div>
            <div>
              <dt className="text-slate-500">单据张数</dt>
              <dd className="mt-0.5 flex flex-wrap items-center gap-1.5 font-semibold text-slate-900 tabular-nums">
                <span>{formatNumber(images.length)} 张</span>
                <Badge size="xs" tone="emerald">已就绪 {formatNumber(submitSummary.greenSheets)}</Badge>
                {submitSummary.yellowSheets > 0 && (
                  <Badge size="xs" tone="amber">待确认 {formatNumber(submitSummary.yellowSheets)}</Badge>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">明细条数 / 总数量</dt>
              <dd className="mt-0.5 font-semibold text-slate-900 tabular-nums">
                {formatNumber(records.length)} 条 · {formatNumber(submitSummary.totalQuantity)}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">预计工资总额</dt>
              <dd className="mt-0.5 font-semibold text-blue-700 tabular-nums">
                {formatMoney(submitSummary.totalAmount)}
              </dd>
            </div>
          </dl>

          {(validation.unresolved_warning_count > 0 || submitSummary.unverifiedCount > 0) && (
            <div className="mt-3.5 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div className="space-y-1 leading-relaxed">
                <p className="font-medium">以下提醒尚未确认：</p>
                <ul className="list-disc space-y-0.5 pl-4 text-amber-800">
                  {validation.unresolved_warning_count > 0 && (
                    <li>
                      <strong className="tabular-nums">
                        {formatNumber(validation.unresolved_warning_count)}
                      </strong>{' '}
                      处提醒未确认
                    </li>
                  )}
                  {submitSummary.unverifiedCount > 0 && (
                    <li>
                      <strong className="tabular-nums">{formatNumber(submitSummary.unverifiedCount)}</strong>{' '}
                      条明细未核对
                    </li>
                  )}
                </ul>
                {submitSummary.unresolvedSheetWarnings.length > 0 && (
                  <div className="mt-1.5 max-h-24 overflow-y-auto rounded-lg bg-amber-100/60 px-2 py-1 text-[11px] text-amber-900">
                    {submitSummary.unresolvedSheetWarnings.map(({ sheetNo, filename, message }, i) => (
                      <div key={i} className="break-all">
                        {sheetNo ? <span className="font-mono tabular-nums">No.{sheetNo}</span> : filename}：{message}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          <p className="mt-3 text-xs text-slate-500">
            提交后在复核完成前不能修改。
          </p>
        </Modal>
      </div>
    </NarrowScreenGuard>
  )
}

function FinanceHomeSummary() {
  const navigate = useNavigate()
  const { badgeCount, refreshBadgeCount } = useAuth()
  const [summary, setSummary] = useState<FinanceSummaryOut | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const reqSeq = useRef(0)

  const loadSummary = useCallback(async () => {
    const seq = ++reqSeq.current
    setLoadFailed(false)
    try {
      const data = await financeApi.getSummary(todayIsoDate().slice(0, 7))
      if (seq !== reqSeq.current) return
      setSummary(data)
    } catch {
      if (seq === reqSeq.current) setLoadFailed(true)
    }
  }, [])

  useEffect(() => {
    void loadSummary()
    return () => { reqSeq.current++ }
  }, [loadSummary])

  useEffect(() => {
    if (summary && summary.rejected_count !== badgeCount) void refreshBadgeCount()
  }, [summary, badgeCount, refreshBadgeCount])

  if (!summary) {
    return (
      <div role="status" className="flex items-center justify-center gap-2 py-4 text-xs text-slate-500">
        {loadFailed ? (
          <>
            加载汇总失败
            <Button size="xs" variant="outline" onClick={() => void loadSummary()}>重试</Button>
          </>
        ) : '加载汇总中…'}
      </div>
    )
  }

  const { month } = summary
  const unexportedLabel = `未导出 ${formatNumber(month.unexported_count)} 单`
  const taskGroups = [
    { status: 'rejected', items: summary.rejected, count: summary.rejected_count },
    { status: 'draft', items: summary.drafts, count: summary.draft_count },
  ] as const
  return (
    <>
      {summary.rejected_count + summary.draft_count > 0 && (
        <section className="rounded-lg border border-slate-200 bg-white px-5 pt-3 pb-1.5">
          <h2 className="mb-1.5 text-sm font-semibold text-slate-900">需要处理</h2>
          {taskGroups.map(({ status, items, count }) => {
            if (!count) return null
            const rejected = status === 'rejected'
            const meta = STATUS_META[status]
            return (
              <div key={status} className="divide-y divide-slate-100 border-t border-slate-100">
                {items.map((item) => {
                  const reason = item.review_comment?.trim().split(/\r?\n/, 1)[0]
                  const time = formatDateTime(rejected ? item.reviewed_at : item.updated_at)
                  return (
                    <div
                      key={item.id}
                      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-1.5 text-xs tabular-nums sm:grid-cols-[3.5rem_11rem_minmax(0,1fr)_auto_auto]"
                    >
                      <Badge tone={meta.tone} className="justify-center">{meta.label}</Badge>
                      <span className="truncate font-mono tabular-nums text-[13px] font-medium text-slate-900" title={item.submission_no}>
                        {item.submission_no}
                      </span>
                      {rejected ? (
                        <span
                          className={`col-span-2 truncate sm:col-span-1 ${reason ? 'text-rose-700' : 'text-slate-300'}`}
                          title={item.review_comment || undefined}
                        >
                          {reason || EMPTY}
                        </span>
                      ) : (
                        <span className="col-span-2 text-slate-600 sm:col-span-1">
                          {formatNumber(item.image_count)} 图 · {formatNumber(item.record_count)} 条
                        </span>
                      )}
                      <span className={`text-right whitespace-nowrap sm:w-24 ${time === EMPTY ? 'text-slate-300' : 'text-slate-500'}`}>
                        {time}
                      </span>
                      <Button
                        size="xs"
                        variant={rejected ? 'danger-outline' : 'outline'}
                        className="col-start-3 row-start-1 sm:col-start-auto sm:row-start-auto"
                        onClick={() => navigate(`/finance/workbench/${item.id}`)}
                      >
                        {rejected ? '修改' : '继续'}
                      </Button>
                    </div>
                  )
                })}
                {count > items.length && (
                  <div className="py-1.5 text-right text-xs">
                    <Link
                      to={`/finance/submissions?status=${status}`}
                      aria-label={`查看全部${meta.label}单据，共 ${formatNumber(count)} 单`}
                      className="font-medium text-blue-600 hover:underline"
                    >
                      全部 {formatNumber(count)} 单 →
                    </Link>
                  </div>
                )}
              </div>
            )
          })}
        </section>
      )}

      {summary.pending_review_count > 0 && (
        <section className="rounded-lg border border-slate-200 bg-white px-5 py-3">
          <h2 className="mb-1.5 text-sm font-semibold text-slate-900">等待复核</h2>
          <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
            {summary.pending.map((item) => (
              <Link
                key={item.id}
                to={`/finance/workbench/${item.id}`}
                className="group flex items-center gap-2 py-1 text-xs text-slate-500 tabular-nums whitespace-nowrap"
              >
                <span className="truncate font-mono tabular-nums text-[13px] text-blue-600 group-hover:underline" title={item.submission_no}>
                  {item.submission_no}
                </span>
                <span>· 已等 {formatWait(hoursSince(item.submitted_at))}</span>
              </Link>
            ))}
          </div>
        </section>
      )}

      <section className="rounded-lg border border-slate-200 bg-white px-5 py-3">
        <h2 className="mb-1.5 text-sm font-semibold text-slate-900">本月</h2>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-slate-600 tabular-nums">
          <span>已通过 {formatNumber(month.approved_count)} 单</span>
          <span className="text-slate-300">·</span>
          <span>工资合计 <strong className="font-semibold text-slate-900">{formatMoney(month.approved_amount)}</strong></span>
          <span className="text-slate-300">·</span>
          {month.unexported_count > 0 ? (
            <Link to="/finance/submissions?status=approved" className="text-blue-600 hover:underline">
              {unexportedLabel}
            </Link>
          ) : (
            <span>{unexportedLabel}</span>
          )}
        </p>
      </section>
    </>
  )
}
