import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  UploadCloud,
} from 'lucide-react'
import { ApiError } from '../../api/client'
import { financeApi } from '../../api/endpoints'
import type {
  DailyCell,
  ProcessType,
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
import { RecordTable, type FocusField, type FocusTarget } from '../../components/workbench/RecordTable'
import { SheetHeaderCard } from '../../components/workbench/SheetHeaderCard'
import {
  ValidationBar,
  type AdminRecordFilter,
  type ViewScope,
} from '../../components/workbench/ValidationBar'
import { useAuth } from '../../stores/auth'
import { formatDateTime, formatNumber, formatTimeHM, STATUS_META, todayIsoDate } from '../../utils/format'

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error'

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

function buildSavePayload(
  workDate: string,
  remark: string,
  images: SubmissionImage[],
  records: WorkRecord[],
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
    images: imageUpdates,
    records: recordUpdates,
  }
}

export function FinanceWorkbenchPage() {
  const { id } = useParams<{ id?: string }>()
  const navigate = useNavigate()
  const { showToast } = useToast()
  const { badgeCount, refreshBadgeCount } = useAuth()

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
  const [scope, setScope] = useState<ViewScope>('current')
  const [onlyIssues, setOnlyIssues] = useState(false)
  const [readonlyFilter, setReadonlyFilter] = useState<AdminRecordFilter>('all')
  const [rejectionCollapsed, setRejectionCollapsed] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [reprocessingImageId, setReprocessingImageId] = useState<number | null>(null)

  // Save, focus & submit state
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null)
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
    dirtyRef.current = false
    setSaveState('idle')
    setActiveIssueIndex(-1)
    setFocusTarget(null)
    setFocusedSheetField(null)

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
      void refreshBadgeCount()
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
  }, [submissionId, applySubmissionDetail, navigate, showToast, refreshBadgeCount])

  // Poll every 1500ms while any persisted image has ocr_status pending | processing
  const hasPendingOcr = useMemo(
    () => images.some((img) => img.id > 0 && isOcrActive(img.ocr_status)),
    [images],
  )

  useEffect(() => {
    const subId = submission?.id
    if (!subId || !hasPendingOcr || uploading) return

    let cancelled = false
    const poll = async () => {
      if (cancelled || pollingInFlightRef.current) return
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

    const timer = window.setInterval(() => {
      void poll()
    }, 1500)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [submission?.id, hasPendingOcr, uploading, applySubmissionDetail])

  // Save handler with optional synchronous state overrides
  const saveNow = useCallback(
    async (
      silent = true,
      overrides?: {
        workDate?: string
        remark?: string
        images?: SubmissionImage[]
        records?: WorkRecord[]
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

      setSaveState('saving')
      saveStateRef.current = 'saving'

      try {
        const payload = buildSavePayload(nextWorkDate, nextRemark, nextImages, nextRecords)
        const updated = await financeApi.updateSubmission(currentSub.id, payload)
        dirtyRef.current = false
        setSaveState('saved')
        saveStateRef.current = 'saved'
        setLastSavedAt(new Date())
        applySubmissionDetail(updated, true)
        if (!silent) showToast('草稿已保存并重新校验', 'success')
        return updated
      } catch (err) {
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

  // Jump to an IssueTarget across images, sheet headers, and record cells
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
        setFocusedSheetField(null)
        setFocusTarget({
          recordId: issue.recordId,
          field: mapIssueFieldToFocusField(issue),
          seq: Date.now(),
        })
      }
    },
    [activeImageId],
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
        } else if (dirtyRef.current) {
          await saveNow(true)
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
          showToast(`已上传 ${validFiles.length} 张原图，正在后台识别中...`, 'info')
        } else if (failedCount > 0) {
          showToast(`已上传 ${validFiles.length} 张，其中 ${failedCount} 张识别失败`, 'warning')
        } else {
          showToast(`已上传 ${validFiles.length} 张原图并完成识别`, 'success')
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
      saveNow,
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
      const saved = await saveNow(true)
      if (!saved) {
        showToast('保存当前修改失败，请先重试保存', 'error')
        return
      }
    }
    setReprocessingImageId(imageId)
    try {
      const updated = await financeApi.reprocessImage(submission.id, imageId)
      applySubmissionDetail(updated, true)
      showToast('已提交重新识别任务，请稍候...', 'info')
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '重新识别请求失败', 'error')
    } finally {
      setReprocessingImageId(null)
    }
  }

  // SheetHeaderCard callbacks
  const handleChangeHeader = (
    imageId: number,
    patch: Partial<Pick<SubmissionImage, 'sheet_no' | 'normalized_product' | 'main_unit_price'>>,
  ) => {
    const nextImages = imagesRef.current.map((img) =>
      img.id === imageId ? { ...img, ...patch } : img,
    )
    imagesRef.current = nextImages
    setImages(nextImages)
    scheduleAutoSave()
  }

  const handleApplyMainPrice = (imageId: number, price: number) => {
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
            ? `已将主单价 ¥${formatNumber(price)} 同步至本单 ${affected} 条主加工行`
            : `已保存主单价 ¥${formatNumber(price)}`,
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
    const nextRecords = recordsRef.current.filter((r) => r.id !== recordId)
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    scheduleAutoSave()
  }

  const handleAddRecord = (processType: ProcessType = 'main') => {
    if (!submission) return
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
    setFocusTarget({ recordId: newId, field: 'staff_code', seq: Date.now() })
    scheduleAutoSave()
  }

  const handleVerifyAll = () => {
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
        batchMsg || `还有 ${latestValidation.error_count} 处红灯阻断错误未修正，已为您定位第一处`,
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
      showToast('提交成功，已进入管理员复验队列', 'success')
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

    const unresolvedSheetWarnings: string[] = []
    for (const img of images) {
      for (const f of img.flags || []) {
        if (f.severity === 'warning' && !f.resolved) {
          unresolvedSheetWarnings.push(
            `${img.sheet_no ? `No.${img.sheet_no}` : img.original_filename}：${f.message}`,
          )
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

  // ===== State A: Empty workbench (no submission loaded) =====
  if (!submissionId && !submission) {
    return (
      <div className="mx-auto flex min-h-[calc(100vh-56px)] max-w-4xl flex-col px-6 py-8">
        {badgeCount > 0 && (
          <div className="mb-6 flex items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />
              <span>
                你有 <strong className="font-semibold tabular-nums">{badgeCount}</strong> 笔单据被退回修改
              </span>
            </div>
            <Link
              to="/finance/submissions?status=rejected"
              className="inline-flex items-center gap-1 rounded-md bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700"
            >
              <span>立即查看</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
        )}

        <div className="mb-6 flex flex-wrap items-center justify-center gap-4 rounded-xl border border-slate-200 bg-white px-5 py-3.5 shadow-2xs">
          <div className="flex items-center gap-2">
            <label htmlFor="draft-date" className="text-xs font-medium text-slate-600">
              记账日期
            </label>
            <input
              id="draft-date"
              type="date"
              value={draftDate}
              onChange={(e) => setDraftDate(e.target.value)}
              className="h-8 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-sm text-slate-900 tabular-nums focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div className="flex min-w-[260px] flex-1 max-w-md items-center gap-2">
            <label htmlFor="draft-remark" className="text-xs font-medium text-slate-600 whitespace-nowrap">
              批次备注
            </label>
            <input
              id="draft-remark"
              type="text"
              value={draftRemark}
              onChange={(e) => setDraftRemark(e.target.value)}
              placeholder="可补充车间、班次或特殊说明（选填）"
              className="h-8 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        </div>

        <div className="flex flex-1 items-center justify-center pb-12">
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
              if (e.key === 'Enter' || e.key === ' ') emptyFileInputRef.current?.click()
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
            className={`flex w-full max-w-2xl flex-col items-center justify-center rounded-2xl border-2 border-dashed px-8 py-20 text-center transition-all cursor-pointer ${
              isDragging
                ? 'border-blue-500 bg-blue-50/60 scale-[1.01]'
                : 'border-slate-300 bg-white hover:border-blue-400 hover:bg-slate-50/70'
            }`}
          >
            <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-blue-50 text-blue-600">
              <UploadCloud className="h-7 w-7" />
            </div>
            <p className="text-base font-semibold text-slate-800">点击选择或拖拽车间产量单图片到此处</p>
            <p className="mt-2 text-xs text-slate-500">
              支持 JPG / PNG / WEBP，一次可上传多张；支持自动转正与红字单价识别，也可{' '}
              <kbd className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700">
                Ctrl/Cmd + V
              </kbd>{' '}
              直接粘贴截图
            </p>
          </div>
        </div>
      </div>
    )
  }

  // ===== Loading state =====
  if (loading || !submission) {
    return (
      <div className="flex h-[calc(100vh-56px)] items-center justify-center gap-2 text-sm text-slate-500">
        <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
        <span>正在加载工作台...</span>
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

  return (
    <NarrowScreenGuard backLabel="返回我的提交" onBack={() => navigate('/finance/submissions')}>
      <div className="flex h-[calc(100vh-56px)] w-full flex-col overflow-hidden">
        {/* 52px context action bar */}
        <div className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => navigate('/finance/submissions')}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>返回</span>
            </button>
            <span className="h-4 w-px bg-slate-200" />
            <span className="text-sm font-semibold text-slate-900 tabular-nums whitespace-nowrap">
              {submission.submission_no}
            </span>
            <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>

            {isEditable ? (
              <>
                <input
                  type="date"
                  value={workDate}
                  onChange={(e) => {
                    workDateRef.current = e.target.value
                    setWorkDate(e.target.value)
                    scheduleAutoSave()
                  }}
                  aria-label="记账日期"
                  className="ml-1 h-7 rounded-md border border-slate-200 bg-slate-50 px-2 text-xs text-slate-800 tabular-nums focus:border-blue-500 focus:bg-white focus:outline-none"
                />
                <input
                  type="text"
                  value={remark}
                  onChange={(e) => {
                    remarkRef.current = e.target.value
                    setRemark(e.target.value)
                    scheduleAutoSave()
                  }}
                  placeholder="批次备注（选填）"
                  className="h-7 w-44 min-w-0 rounded-md border border-slate-200 bg-slate-50 px-2 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none xl:w-64"
                />
              </>
            ) : (
              <div className="flex min-w-0 items-center gap-2 text-xs text-slate-500">
                <span className="tabular-nums">日期 {submission.work_date}</span>
                {submission.remark && (
                  <span className="truncate max-w-xs" title={submission.remark}>
                    · {submission.remark}
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {hasPendingOcr && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>识别中...</span>
              </span>
            )}
            {isEditable ? (
              <>
                <span className="text-xs text-slate-400">
                  {saveState === 'saving' && '保存中...'}
                  {saveState === 'dirty' && '有未保存修改'}
                  {saveState === 'saved' && lastSavedAt && `已保存 ${formatTimeHM(lastSavedAt)}`}
                  {saveState === 'error' && (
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
                  {submission.status === 'rejected' ? '重新提交复验' : '提交复验'}
                </Button>
              </>
            ) : (
              <Button variant="outline" size="sm" onClick={() => navigate('/finance/workbench')}>
                新建上传
              </Button>
            )}
          </div>
        </div>

        {/* Rejection banner */}
        {submission.status === 'rejected' && (
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-800">
            <div className="flex items-start gap-2 min-w-0">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
              <div className={rejectionCollapsed ? 'truncate' : 'leading-relaxed'}>
                <span className="font-semibold">退回原因：</span>
                <span>{submission.review_comment || '管理员退回了此单据，请核对后重新提交'}</span>
                {submission.reviewer_name && (
                  <span className="ml-2 text-rose-600/80 tabular-nums">
                    （{submission.reviewer_name} · {formatDateTime(submission.reviewed_at, true)}）
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setRejectionCollapsed((v) => !v)}
              className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 font-medium text-rose-700 hover:bg-rose-100 cursor-pointer"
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
              复核人：{submission.reviewer_name || '—'} · {formatDateTime(submission.reviewed_at, true)}
            </span>
            {submission.review_comment && (
              <span className="truncate text-emerald-700" title={submission.review_comment}>
                · 意见：{submission.review_comment}
              </span>
            )}
          </div>
        )}

        {/* Main SplitPane */}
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
              editable={isEditable}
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

              {showSheetHeader && activeImage && (
                <SheetHeaderCard
                  image={activeImage}
                  readOnly={!isEditable}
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
              />
            </>
          }
        />

        {/* Submit confirmation modal */}
        <Modal
          open={submitModalOpen}
          onClose={() => !submitting && setSubmitModalOpen(false)}
          title={submission.status === 'rejected' ? '确认重新提交复验' : '确认提交复验'}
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
              <dd className="mt-0.5 font-semibold text-slate-900 tabular-nums">{workDate}</dd>
            </div>
            <div>
              <dt className="text-slate-500">单据张数（分流）</dt>
              <dd className="mt-0.5 flex items-center gap-1.5 font-semibold text-slate-900 tabular-nums">
                <span>{images.length} 张</span>
                <span className="inline-flex items-center gap-1 text-[11px] font-medium">
                  <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-emerald-700">
                    绿灯 {submitSummary.greenSheets}
                  </span>
                  {submitSummary.yellowSheets > 0 && (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-800">
                      黄灯 {submitSummary.yellowSheets}
                    </span>
                  )}
                </span>
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">明细条数 / 总数量</dt>
              <dd className="mt-0.5 font-semibold text-slate-900 tabular-nums">
                {records.length} 条 · {formatNumber(submitSummary.totalQuantity)}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">预计工资总额</dt>
              <dd className="mt-0.5 font-semibold text-blue-700 tabular-nums">
                ¥{submitSummary.totalAmount.toFixed(2)}
              </dd>
            </div>
          </dl>

          {(validation.unresolved_warning_count > 0 || submitSummary.unverifiedCount > 0) && (
            <div className="mt-3.5 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div className="space-y-1 leading-relaxed">
                <p className="font-medium">以下黄灯提醒不阻断提交，请确认已核对无误：</p>
                <ul className="list-disc space-y-0.5 pl-4 text-amber-800">
                  {validation.unresolved_warning_count > 0 && (
                    <li>
                      尚有{' '}
                      <strong className="tabular-nums">
                        {validation.unresolved_warning_count}
                      </strong>{' '}
                      处未点击「确认无误」的黄灯提醒（共 {validation.warning_count} 处提醒）
                    </li>
                  )}
                  {submitSummary.unverifiedCount > 0 && (
                    <li>
                      尚有 <strong className="tabular-nums">{submitSummary.unverifiedCount}</strong>{' '}
                      条记录未勾选「已核对 ✓」
                    </li>
                  )}
                </ul>
                {submitSummary.unresolvedSheetWarnings.length > 0 && (
                  <div className="mt-1.5 max-h-24 overflow-y-auto rounded bg-amber-100/60 px-2 py-1 text-[11px] text-amber-900">
                    {submitSummary.unresolvedSheetWarnings.map((msg, i) => (
                      <div key={i} className="truncate" title={msg}>
                        • {msg}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          <p className="mt-3 text-xs text-slate-500">
            提交后单据将进入管理员复验队列，复验期间不可编辑。金额最终以后端校验结算值为准。
          </p>
        </Modal>
      </div>
    </NarrowScreenGuard>
  )
}
