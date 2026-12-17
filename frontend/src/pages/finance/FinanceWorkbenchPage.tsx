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
  SubmissionDetail,
  SubmissionImage,
  ValidationThresholds,
  WorkRecord,
  WorkRecordUpsert,
} from '../../api/types'
import {
  apiRecordToClient,
  computeRecordManuallyEdited,
  DEFAULT_THRESHOLDS,
  parseWorkloadInput,
  validateClientSubmission,
} from '../../api/validation'
import { SplitPane } from '../../components/layout/SplitPane'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { NarrowScreenGuard } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/Toast'
import { ImageViewer } from '../../components/workbench/ImageViewer'
import { RecordTable, type FocusTarget } from '../../components/workbench/RecordTable'
import { ValidationBar, type ReviewFilter, type ViewScope } from '../../components/workbench/ValidationBar'
import { useAuth } from '../../stores/auth'
import { formatDateTime, formatNumber, formatTimeHM, STATUS_META, todayIsoDate } from '../../utils/format'

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error'

let tempClientKeyCounter = 1
let tempImageIdCounter = -1

function isValidImageFile(file: File): boolean {
  return (
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.type) ||
    /\.(jpe?g|png|webp)$/i.test(file.name)
  )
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
  const [thresholds, setThresholds] = useState<ValidationThresholds>(DEFAULT_THRESHOLDS)
  const [activeImageId, setActiveImageId] = useState<number | null>(null)
  const [scope, setScope] = useState<ViewScope>('current')
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all')
  const [rejectionCollapsed, setRejectionCollapsed] = useState(false)
  const [uploading, setUploading] = useState(false)

  // Save & submit state
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null)
  const [submitModalOpen, setSubmitModalOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(null)

  const dirtyRef = useRef(false)
  const saveTimerRef = useRef<number | null>(null)
  const errorCursorRef = useRef(0)
  const warningCursorRef = useRef(0)
  const skipNextLoadIdRef = useRef<number | null>(null)
  const optimisticUrlsRef = useRef<string[]>([])

  const isEditable = submission ? submission.status === 'draft' || submission.status === 'rejected' : false

  const applySubmissionDetail = useCallback((detail: SubmissionDetail, preserveActiveImage = true) => {
    setSubmission(detail)
    setWorkDate(detail.work_date)
    setRemark(detail.remark || '')
    setImages(detail.images)
    setRecords(detail.records.map(apiRecordToClient))
    setThresholds(detail.validation?.thresholds || DEFAULT_THRESHOLDS)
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

    if (!submissionId) {
      setSubmission(null)
      setImages([])
      setRecords([])
      setActiveImageId(null)
      setScope('current')
      setReviewFilter('all')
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
        setReviewFilter('all')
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

  // Validation
  const validation = useMemo(
    () => validateClientSubmission(images, records, thresholds),
    [images, records, thresholds],
  )

  // Visible records based on scope & (readonly) reviewFilter
  const scopedRecords = useMemo(() => {
    if (scope === 'current' && activeImageId !== null && images.length >= 2) {
      return records.filter((r) => r.image_id === activeImageId)
    }
    if (scope === 'current' && activeImageId !== null && images.length === 1) {
      return records
    }
    // Group order: follow images array order, then unassigned
    const orderMap = new Map<number, number>()
    images.forEach((img, idx) => orderMap.set(img.id, idx))
    return [...records].sort((a, b) => {
      const oa = a.image_id !== null ? (orderMap.get(a.image_id) ?? 9999) : 9999
      const ob = b.image_id !== null ? (orderMap.get(b.image_id) ?? 9999) : 9999
      if (oa !== ob) return oa - ob
      return a.row_index - b.row_index
    })
  }, [records, scope, activeImageId, images])

  const readonlyFilterCounts = useMemo(() => {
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
    if (isEditable || reviewFilter === 'all') return scopedRecords
    return scopedRecords.filter((r) => {
      if (reviewFilter === 'edited') return r.ocr_snapshot === null || r.is_manually_edited
      const warnings = validation.record_issues[r.client_key]?.warnings || []
      if (reviewFilter === 'low_confidence') return warnings.some((w) => w.code === 'low_confidence')
      if (reviewFilter === 'other_warning') return warnings.some((w) => w.code !== 'low_confidence')
      return true
    })
  }, [isEditable, reviewFilter, scopedRecords, validation])

  const currentImageRecordCount = useMemo(() => {
    if (activeImageId === null) return records.length
    return records.filter((r) => r.image_id === activeImageId).length
  }, [records, activeImageId])

  const verifiedVisibleCount = useMemo(
    () => visibleRecords.filter((r) => r.is_verified).length,
    [visibleRecords],
  )

  // Save handler
  const saveNow = useCallback(
    async (silent = true): Promise<boolean> => {
      if (!submission || !isEditable || uploading) return true
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      setSaveState('saving')
      const payloadRecords: WorkRecordUpsert[] = records.map((r, idx) => {
        const parsed = parseWorkloadInput(r.workload_input)
        return {
          id: r.id,
          image_id: r.image_id,
          row_index: idx,
          staff_name: r.staff_name,
          staff_code: r.staff_code,
          workload: parsed.valid ? parsed.value : null,
          unit: r.unit,
          note: r.note,
          is_verified: r.is_verified,
        }
      })

      try {
        const updated = await financeApi.updateSubmission(submission.id, {
          work_date: workDate,
          remark,
          records: payloadRecords,
        })
        dirtyRef.current = false
        setSaveState('saved')
        setLastSavedAt(new Date())
        // Sync server-assigned IDs while preserving smooth client_key and current workload_input strings
        setSubmission(updated)
        setRecords((prev) =>
          updated.records.map((apiRec, idx) => {
            const matched = prev.find((p) => p.id !== null && p.id === apiRec.id) || prev[idx]
            return {
              ...apiRec,
              client_key: matched?.client_key || `rec_${apiRec.id}`,
              workload_input:
                matched && !parseWorkloadInput(matched.workload_input).valid
                  ? matched.workload_input
                  : apiRec.workload === null
                    ? ''
                    : String(apiRec.workload),
            }
          }),
        )
        if (!silent) showToast('草稿已暂存', 'success')
        return true
      } catch (err) {
        setSaveState('error')
        if (!silent) {
          showToast(err instanceof ApiError ? err.message : '保存失败', 'error')
        }
        return false
      }
    },
    [submission, isEditable, uploading, records, workDate, remark, showToast],
  )

  const scheduleAutoSave = useCallback(() => {
    if (!isEditable || !submission) return
    dirtyRef.current = true
    setSaveState('dirty')
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => {
      void saveNow(true)
    }, 1500)
  }, [isEditable, submission, saveNow])

  // Clear debounce timer on unmount
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
    }
  }, [])

  // beforeunload warning when unsaved changes exist
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current || saveState === 'saving') {
        e.preventDefault()
      }
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [saveState])

  // Upload files (handles both empty-state silent draft creation and appending to existing)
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
        let targetSub = submission
        if (!targetSub) {
          targetSub = await financeApi.createSubmission({
            work_date: draftDate,
            remark: draftRemark,
          })
          skipNextLoadIdRef.current = targetSub.id
          setSubmission(targetSub)
          setWorkDate(targetSub.work_date)
          setRemark(targetSub.remark || '')
          setRecords([])
          navigate(`/finance/workbench/${targetSub.id}`, { replace: true })
        } else if (dirtyRef.current) {
          await saveNow(true)
        }

        // Optimistic preview placeholders
        const placeholders: SubmissionImage[] = validFiles.map((file, idx) => {
          const url = URL.createObjectURL(file)
          optimisticUrlsRef.current.push(url)
          return {
            id: tempImageIdCounter--,
            submission_id: targetSub!.id,
            original_filename: file.name || `pasted_${idx + 1}.png`,
            sort_order: images.length + idx,
            ocr_provider: 'pending',
            ocr_status: 'pending',
            created_at: new Date().toISOString(),
            local_preview_url: url,
          }
        })

        setImages((prev) => [...prev, ...placeholders])
        setActiveImageId(placeholders[0].id)

        const updated = await financeApi.uploadImages(targetSub.id, validFiles)
        clearOptimisticUrls()
        applySubmissionDetail(updated, false)
        // Select first newly uploaded image
        const firstNew = updated.images[updated.images.length - validFiles.length] || updated.images[0]
        if (firstNew) setActiveImageId(firstNew.id)

        const failedCount = updated.images
          .slice(-validFiles.length)
          .filter((img) => img.ocr_status === 'failed').length
        if (failedCount > 0) {
          showToast(`已上传 ${validFiles.length} 张，其中 ${failedCount} 张 OCR 识别失败`, 'warning')
        } else {
          showToast(`已上传 ${validFiles.length} 张原图并完成 OCR 识别`, 'success')
        }
        setLastSavedAt(new Date())
        setSaveState('saved')
      } catch (err) {
        clearOptimisticUrls()
        showToast(err instanceof ApiError ? err.message : '上传图片失败', 'error')
        if (submission) {
          const refreshed = await financeApi.getSubmission(submission.id).catch(() => null)
          if (refreshed) applySubmissionDetail(refreshed, true)
        } else {
          setImages([])
        }
      } finally {
        setUploading(false)
      }
    },
    [
      submission,
      draftDate,
      draftRemark,
      images.length,
      uploading,
      navigate,
      showToast,
      saveNow,
      clearOptimisticUrls,
      applySubmissionDetail,
    ],
  )

  // Global paste listener (empty state or when focus is outside input/textarea)
  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      if (submission && !isEditable) return
      const activeEl = document.activeElement
      const tag = activeEl?.tagName.toLowerCase()
      const isTextInput = tag === 'input' || tag === 'textarea' || (activeEl as HTMLElement)?.isContentEditable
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

  const handleUpdateRecord = (clientKey: string, patch: Partial<WorkRecord>) => {
    setRecords((prev) =>
      prev.map((rec) => {
        if (rec.client_key !== clientKey) return rec
        const next: WorkRecord = { ...rec, ...patch }
        if (patch.workload_input !== undefined) {
          const parsed = parseWorkloadInput(patch.workload_input)
          next.workload = parsed.valid ? parsed.value : null
        }
        next.is_manually_edited = computeRecordManuallyEdited(next, next.ocr_snapshot)
        return next
      }),
    )
    scheduleAutoSave()
  }

  const handleRevertRecord = (clientKey: string) => {
    setRecords((prev) =>
      prev.map((rec) => {
        if (rec.client_key !== clientKey || !rec.ocr_snapshot) return rec
        return {
          ...rec,
          staff_name: rec.ocr_snapshot.staff_name,
          staff_code: rec.ocr_snapshot.staff_code,
          workload: rec.ocr_snapshot.workload,
          workload_input: rec.ocr_snapshot.workload === null ? '' : String(rec.ocr_snapshot.workload),
          unit: rec.ocr_snapshot.unit,
          is_manually_edited: false,
        }
      }),
    )
    scheduleAutoSave()
  }

  const handleDeleteRecord = (clientKey: string) => {
    setRecords((prev) => prev.filter((r) => r.client_key !== clientKey))
    scheduleAutoSave()
  }

  const handleAddRecord = () => {
    if (!submission) return
    const clientKey = `new_${Date.now()}_${tempClientKeyCounter++}`
    const targetImgId = activeImageId && activeImageId > 0 ? activeImageId : images[0]?.id ?? null
    const newRec: WorkRecord = {
      id: null,
      client_key: clientKey,
      submission_id: submission.id,
      image_id: targetImgId,
      row_index: records.length,
      staff_name: '',
      staff_code: '',
      workload: null,
      workload_input: '',
      unit: records[records.length - 1]?.unit ?? '件',
      note: null,
      confidence: null,
      is_verified: false,
      is_manually_edited: true,
      ocr_snapshot: null,
    }
    setRecords((prev) => [...prev, newRec])
    setFocusTarget({ clientKey, field: 'staff_name', seq: Date.now() })
    scheduleAutoSave()
  }

  const handleVerifyAll = () => {
    const visibleKeys = new Set(visibleRecords.map((r) => r.client_key))
    const targetValue = !(visibleRecords.length > 0 && verifiedVisibleCount === visibleRecords.length)
    setRecords((prev) =>
      prev.map((r) => (visibleKeys.has(r.client_key) ? { ...r, is_verified: targetValue } : r)),
    )
    scheduleAutoSave()
  }

  const jumpToIssue = (kind: 'error' | 'warning') => {
    const candidates: { rec: WorkRecord; field?: 'staff_name' | 'staff_code' | 'workload' }[] = []
    for (const rec of records) {
      const iss = validation.record_issues[rec.client_key]
      const list = kind === 'error' ? iss?.errors : iss?.warnings
      if (list && list.length > 0) {
        const firstField = list[0].field
        const validField =
          firstField === 'staff_name' || firstField === 'staff_code' || firstField === 'workload'
            ? firstField
            : undefined
        candidates.push({ rec, field: validField })
      }
    }
    if (candidates.length === 0) return

    const cursorRef = kind === 'error' ? errorCursorRef : warningCursorRef
    const idx = cursorRef.current % candidates.length
    cursorRef.current = idx + 1
    const picked = candidates[idx]

    if (picked.rec.image_id !== null && picked.rec.image_id !== activeImageId) {
      setActiveImageId(picked.rec.image_id)
    }
    setFocusTarget({ clientKey: picked.rec.client_key, field: picked.field, seq: Date.now() })
  }

  const handleClickSubmit = async () => {
    if (!submission || !isEditable || uploading) return
    if (images.some((i) => i.ocr_status === 'pending')) {
      showToast('请等待当前图片 OCR 识别完成', 'warning')
      return
    }

    if (!validation.can_submit) {
      const batchMsg = validation.batch_errors[0]?.message
      showToast(
        batchMsg || `还有 ${validation.error_count} 处红灯错误未修正，已为您定位第一处`,
        'error',
      )
      errorCursorRef.current = 0
      jumpToIssue('error')
      return
    }

    if (dirtyRef.current) {
      const ok = await saveNow(true)
      if (!ok) {
        showToast('提交前保存草稿失败，请重试', 'error')
        return
      }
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
      } else {
        showToast('提交失败，请稍后重试', 'error')
      }
    } finally {
      setSubmitting(false)
    }
  }

  // Workload summary for confirmation modal
  const submitSummary = useMemo(() => {
    const units = new Set<string>()
    let sum = 0
    for (const r of records) {
      const parsed = parseWorkloadInput(r.workload_input)
      if (parsed.valid && parsed.value !== null) sum += parsed.value
      units.add((r.unit || '').trim())
    }
    const unitList = Array.from(units)
    const unverifiedCount = records.filter((r) => !r.is_verified).length
    return {
      sum,
      singleUnit: unitList.length === 1 ? unitList[0] : null,
      mixedUnits: unitList.length > 1,
      unverifiedCount,
    }
  }, [records])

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
              工作日期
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
              整体备注
            </label>
            <input
              id="draft-remark"
              type="text"
              value={draftRemark}
              onChange={(e) => setDraftRemark(e.target.value)}
              placeholder="可补充班次、特殊情况说明（选填）"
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
            <p className="text-base font-semibold text-slate-800">点击选择或拖拽单据图片到此处</p>
            <p className="mt-2 text-xs text-slate-500">
              支持 JPG / PNG / WEBP，一次可上传多张；也支持{' '}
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

  // ===== State B (editable split pane) & State C (readonly split pane) =====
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
                    setWorkDate(e.target.value)
                    scheduleAutoSave()
                  }}
                  aria-label="工作日期"
                  className="ml-1 h-7 rounded-md border border-slate-200 bg-slate-50 px-2 text-xs text-slate-800 tabular-nums focus:border-blue-500 focus:bg-white focus:outline-none"
                />
                <input
                  type="text"
                  value={remark}
                  onChange={(e) => {
                    setRemark(e.target.value)
                    scheduleAutoSave()
                  }}
                  placeholder="整体备注（选填）"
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
                <Button variant="primary" size="sm" onClick={handleClickSubmit} disabled={uploading}>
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

        {/* Optional Rose rejection banner */}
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

        {/* Static Emerald approved banner */}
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
              activeImageId={activeImageId}
              onSelectImage={setActiveImageId}
              records={records}
              validation={validation}
              editable={isEditable}
              onAddFiles={(files) => void handleFilesSelected(files)}
              onDeleteImage={handleDeleteImage}
            />
          }
          right={
            <>
              <ValidationBar
                mode={isEditable ? 'edit' : 'readonly'}
                imageCount={images.length}
                scope={scope}
                onScopeChange={setScope}
                currentImageRecordCount={currentImageRecordCount}
                totalRecordCount={records.length}
                verifiedCount={verifiedVisibleCount}
                visibleRecordCount={visibleRecords.length}
                onVerifyAll={handleVerifyAll}
                errorCount={validation.error_count}
                warningCount={validation.warning_count}
                onJumpNextError={() => jumpToIssue('error')}
                onJumpNextWarning={() => jumpToIssue('warning')}
                reviewFilter={reviewFilter}
                onReviewFilterChange={setReviewFilter}
                editedCount={readonlyFilterCounts.edited}
                lowConfidenceCount={readonlyFilterCounts.lowConfidence}
                otherWarningCount={readonlyFilterCounts.otherWarning}
              />
              <RecordTable
                mode={isEditable ? 'edit' : 'readonly'}
                images={images}
                activeImageId={activeImageId}
                scope={scope}
                records={visibleRecords}
                validation={validation}
                focusTarget={focusTarget}
                onSelectImage={setActiveImageId}
                onUpdateRecord={handleUpdateRecord}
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
              <dt className="text-slate-500">工作日期</dt>
              <dd className="mt-0.5 font-semibold text-slate-900 tabular-nums">{workDate}</dd>
            </div>
            <div>
              <dt className="text-slate-500">原图数量</dt>
              <dd className="mt-0.5 font-semibold text-slate-900 tabular-nums">{images.length} 张</dd>
            </div>
            <div>
              <dt className="text-slate-500">明细条数</dt>
              <dd className="mt-0.5 font-semibold text-slate-900 tabular-nums">{records.length} 条</dd>
            </div>
            <div>
              <dt className="text-slate-500">工作量合计</dt>
              <dd className="mt-0.5 font-semibold text-slate-900 tabular-nums">
                {formatNumber(submitSummary.sum)}
                {submitSummary.singleUnit ? ` ${submitSummary.singleUnit}` : ''}
                {submitSummary.mixedUnits && (
                  <span className="ml-1 font-normal text-[11px] text-slate-400">（含多单位，纯数值汇总）</span>
                )}
              </dd>
            </div>
          </dl>

          {(submitSummary.unverifiedCount > 0 || validation.warning_count > 0) && (
            <div className="mt-3.5 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div className="space-y-1 leading-relaxed">
                <p className="font-medium">以下提醒不阻断提交，请确认已核对：</p>
                <ul className="list-disc pl-4 text-amber-800">
                  {submitSummary.unverifiedCount > 0 && (
                    <li>
                      尚有 <strong className="tabular-nums">{submitSummary.unverifiedCount}</strong> 条记录未勾选「已核对 ✓」
                    </li>
                  )}
                  {validation.warning_count > 0 && (
                    <li>
                      存在 <strong className="tabular-nums">{validation.warning_count}</strong> 处黄灯软提醒（低置信度 / 重复编号 / 零值或偏大）
                    </li>
                  )}
                </ul>
              </div>
            </div>
          )}

          <p className="mt-3 text-xs text-slate-500">
            提交后单据将进入管理员复验队列，复验期间不可编辑。
          </p>
        </Modal>
      </div>
    </NarrowScreenGuard>
  )
}
