import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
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
import { ApiError, displaySystemText, translateError } from '../../api/client'
import { useRegisterNavigationGuard } from '../../stores/navigationGuard'
import { confirmMockExport, financeApi, formatExportReceipt } from '../../api/endpoints'
import type {
  DailyCell,
  EmployeeLookupItem,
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
  isCellChanged,
  type IssueTarget,
} from '../../api/validation'
import { PageFrame } from '../../components/layout/PageFrame'
import { SplitPane } from '../../components/layout/SplitPane'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { NarrowScreenGuard } from '../../components/ui/EmptyState'
import { Modal } from '../../components/ui/Modal'
import { renderQrSvgDataUrl } from '../../utils/qrCodeSvg'
import { mobilePollStatus, mobileUploadRefresh, restoreMobileQrSession, type MobileSession } from '../../utils/mobileUploadSession'
import { useToast } from '../../components/ui/Toast'
import { ImageViewer, type ImageViewerHandle } from '../../components/workbench/ImageViewer'
import PriceLibraryNotice from '../../components/workbench/PriceLibraryNotice'
import { dailyColumn, mapFieldNameToFocusField, RecordTable, reviewCellValue, type FocusField, type FocusTarget } from '../../components/workbench/RecordTable'
import { formatAnnotationPrefix, ReviewTimeline } from '../../components/workbench/ReviewTimeline'
import { SheetHeaderCard } from '../../components/workbench/SheetHeaderCard'
import { ShortcutHelp } from '../../components/workbench/ShortcutHelp'
import {
  ValidationBar,
  type AdminRecordFilter,
  type ViewScope,
} from '../../components/workbench/ValidationBar'
import { useAuth } from '../../stores/auth'
import { GuidePrompt, useGuide } from '../../stores/guide'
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
import { resolveLowConfidenceCellCol } from '../../utils/imageCacheLru'
import { applyConflictResolutions, computeThreeWayMerge, type MergeDraft } from '../../utils/conflictMerge'
import { bindIssueShortcuts, isDialogOpen, isEditableKeyboardTarget, useRegisterShortcuts } from '../../utils/keyboard'
import {
  createEmptyHistory,
  mergeOcrRecords,
  mergeOcrRecordsIntoHistory,
  pushHistory,
  redoHistory,
  remapHistoryRecordIds,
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

const IMAGE_ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif'
type UploadIssue = { name: string; reason: string }

function fileIssue(file: File) {
  const supported = file.type && file.type !== 'application/octet-stream'
    ? IMAGE_ACCEPT.split(',').includes(file.type)
    : /\.(jpe?g|png|webp|heic|heif)$/i.test(file.name)
  if (!supported) return '格式不支持，仅限 JPG、PNG、WEBP、HEIC、HEIF'
  if (!file.size) return '文件为空'
  if (file.size > 15 * 1024 * 1024) return '单张图片超过 15 MB'
}

function conflictValue(value: unknown) {
  if (value == null || value === '') return '空'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value !== 'object') return String(value)
  if ('col_index' in value) {
    const cell = value as DailyCell
    return `${cell.value ?? '空'}（原文：${cell.raw_text ?? '空'}，${cell.date_header_raw ?? cell.day_number ?? '无日期'}${cell.is_altered ? '，涂改' : ''}${cell.is_red_ink ? '，红字' : ''}）`
  }
  if ('daily_cells' in value) {
    const row = value as WorkRecord
    return <details><summary>{row.staff_name || row.staff_code || '未命名'} · 数量 {row.quantity ?? '空'} · 单价 {row.unit_price ?? '空'}</summary>
      <pre className="whitespace-pre-wrap">{JSON.stringify(buildSavePayload('', '', [], [row], 0, new Set()).records[0], null, 2)}</pre>
    </details>
  }
  return JSON.stringify(value)
}

function conflictPreview(local: WorkbenchSnapshot, latest: SubmissionDetail) {
  const changes: string[] = []
  const value = (v: unknown) => typeof v === 'boolean' ? (v ? '是' : '否') : String(v ?? '').slice(0, 32) || '空'
  function compare(label: string, a: unknown, b: unknown) {
    if (changes.length >= 4 || (a ?? '') === (b ?? '')) return
    if (Array.isArray(a) || Array.isArray(b)) {
      if (JSON.stringify(a) !== JSON.stringify(b)) changes.push(`${label}不同`)
    } else changes.push(`${label}：${value(a)} → ${value(b)}`)
  }
  compare('记账日期', local.workDate, latest.work_date)
  compare('备注', local.remark, latest.remark)
  function rows<T extends { id: number }>(label: string, current: T[], remote: T[], fields: Partial<Record<keyof T, string>>) {
    const byId = new Map(remote.map(r => [r.id, r]))
    for (const row of current) {
      if (changes.length >= 4) return
      const other = byId.get(row.id)
      if (!other) changes.push(`${label} #${row.id} 仅本地有`)
      else for (const key in fields) compare(`${label} #${row.id} ${fields[key]}`, row[key], other[key])
      byId.delete(row.id)
    }
    if (byId.size && changes.length < 4) changes.push(`服务端另有 ${byId.size} 条${label}`)
  }
  rows('原图', local.images, latest.images, { sheet_no: '单号', normalized_product: '品名', main_unit_price: '单价', resolved_sheet_flags: '已处理问题' })
  rows('明细', local.records, latest.records, {
    staff_code: '工号', staff_name: '姓名', workshop: '车间', process_type: '工序', product_spec: '规格',
    quantity: '数量', unit: '单位', unit_price: '单价', note: '备注', is_verified: '已核对',
    daily_cells: '每日数量', resolved_flags: '已处理问题', is_altered: '涂改',
  })
  return changes.length ? `差异预览（本地 → 服务端 v${latest.version}）：${changes.join('；')}` : `服务端 v${latest.version}，未发现可编辑字段差异。`
}

function isOcrActive(status: SubmissionImage['ocr_status']): boolean {
  return status === 'pending' || status === 'processing'
}

function isVerifiable(row: WorkRecord, images: SubmissionImage[]) {
  return !images.some(img => img.id === row.image_id && isOcrActive(img.ocr_status)) &&
    !row.flags.some(flag => !flag.resolved && flag.severity === 'error') &&
    row.staff_code.trim() !== '' && row.staff_name.trim() !== '' &&
    row.quantity != null && Number.isFinite(row.quantity) && row.quantity >= 0 &&
    (row.unit_price == null || (Number.isFinite(row.unit_price) && row.unit_price >= 0))
}

type WorkbenchImage = SubmissionImage & {
  sheet_date?: string; product_name?: string; product_spec?: string
  unit?: string; main_price?: number; remark?: string
}

// Cross-image validation can change when another sheet settles. Compare source data only.
function stableImage(img: WorkbenchImage) {
  return JSON.stringify([
    img.id, img.submission_id, img.image_rev, img.ocr_generation,
    isOcrActive(img.ocr_status) ? 'active' : img.ocr_status,
    img.original_filename, img.sort_order, img.ocr_provider, img.prompt_version, img.ocr_error,
    img.sheet_no, img.sheet_date, img.form_title, img.product_name, img.product_spec, img.unit,
    img.main_price, img.remark, img.product_name_raw, img.price_field_text_raw, img.extra_specs,
    img.normalized_product, img.main_unit_price, img.date_columns, img.upper_grand_total_raw,
    img.upper_grand_total, img.resolved_sheet_flags,
  ])
}

function stableRecord(row: WorkRecord & { is_red_ink?: boolean }) {
  return JSON.stringify([
    row.id, row.submission_id, row.image_id, row.row_index, row.section, row.block_index,
    row.emp_label_raw, row.staff_code, row.staff_name, row.workshop, row.process_type,
    row.product_spec, row.quantity, row.quantity_source, row.unit, row.unit_price, row.note,
    row.is_verified, row.is_red_ink, row.is_altered, row.resolved_flags, row.daily_cells,
    row.confidence, row.ocr_snapshot,
  ])
}

function ocrOnlyChanges(base: SubmissionDetail, latest: SubmissionDetail) {
  if (base.id !== latest.id || base.status !== latest.status || base.work_date !== latest.work_date ||
      base.remark !== latest.remark || base.images.length !== latest.images.length || latest.version < base.version) return null

  const incoming = new Map(latest.images.map((img) => [img.id, img]))
  const settled = new Set<number>()
  for (const img of base.images) {
    const next = incoming.get(img.id)
    if (!next) return null
    if (isOcrActive(img.ocr_status) && !isOcrActive(next.ocr_status)) {
      if ('ocr_generation' in img && (!('ocr_generation' in next) || img.ocr_generation !== next.ocr_generation)) return null
      settled.add(img.id)
    } else if (stableImage(img) !== stableImage(next)) {
      return null
    }
  }
  if (latest.version - base.version > settled.size) return null
  const rows = new Map(latest.records.map((row) => [row.id, row]))
  for (const row of base.records) {
    if (row.image_id != null && settled.has(row.image_id)) continue
    const next = rows.get(row.id)
    if (!next || stableRecord(row) !== stableRecord(next)) return null
    rows.delete(row.id)
  }
  const added = [...rows.values()]
  if (added.some((row) => row.image_id === null || !settled.has(row.image_id))) return null
  const completedImages = latest.images.filter((img) => settled.has(img.id))
  return { incoming, settled, added, completedImages }
}

function mapIssueFieldToFocusField(issue: IssueTarget): FocusField | undefined {
  return mapFieldNameToFocusField(issue.field, issue.code)
}

function annotationValue(ann: ReviewAnnotation, images: SubmissionImage[], records: WorkRecord[]) {
  const row = records.find(r => r.id === ann.record_id)
  const target = ann.record_id != null ? row : images.find(img => img.id === ann.image_id)
  if (!target || !ann.field) return undefined
  const cellValue = row && reviewCellValue(row, ann.field)
  if (cellValue !== undefined) return cellValue
  if (row && ann.field === 'daily_cells') return row.daily_cells.map(c => `${c.col_index}:${c.value ?? '空'}`).join('，') || '空'
  const field = row && ann.field === 'emp_label_raw' ? 'staff_code' : ann.field
  if (!Object.prototype.hasOwnProperty.call(target, field)) return undefined
  const value = target[field as keyof typeof target]
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '') || '空'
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
  deletedIds: Set<number>,
) {
  const currentIds = new Set(records.map((record) => record.id))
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
    deleted_record_ids: [...deletedIds].filter((id) => !currentIds.has(id)),
  }
}

function MobileUploadModal({ session, submissionNo, onClose, regenerate }: {
  session: MobileSession
  submissionNo?: string
  onClose: () => void
  regenerate: () => void
}) {
  const { showToast } = useToast()
  const link = useRef<HTMLInputElement>(null)
  const [now, setNow] = useState(Date.now)
  const seconds = Math.max(0, Math.ceil((session.expires - now) / 1000))
  const expired = seconds === 0
  useEffect(() => {
    if (expired) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [expired])

  const copyLink = async () => {
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(session.upload_url)
      else {
        // 局域网 HTTP 页面通常没有 Clipboard API。
        link.current?.select()
        if (!document.execCommand('copy')) throw new Error('复制失败')
      }
      showToast('链接已复制', 'success')
    } catch {
      link.current?.select()
      showToast('请手动复制已选中的链接', 'warning')
    }
  }

  return (
    <Modal open title="手机扫码传图" onClose={onClose}>
      <div className="space-y-3 text-center text-sm text-slate-700">
        <p>记账日期 {session.date}{submissionNo && ` · 单号 ${submissionNo}`}</p>
        {expired ? <div role="status" className="space-y-3 py-8">
          <p>二维码已过期</p>
          <Button size="sm" onClick={regenerate}>重新生成二维码</Button>
        </div> : <>
          <img className="mx-auto" src={session.qr} width={220} height={220} alt="手机传图二维码" />
          <p className="tabular-nums">有效期 30 分钟 · 剩余 {String(Math.floor(seconds / 60)).padStart(2, '0')}:{String(seconds % 60).padStart(2, '0')}</p>
          <div className="flex items-center gap-2">
            <input ref={link} readOnly aria-label="局域网访问网址" value={session.upload_url} onFocus={e => e.target.select()}
              className="h-8 min-w-0 flex-1 rounded border border-slate-200 px-2 text-xs" />
            <Button size="sm" variant="outline" onClick={copyLink}>复制链接</Button>
          </div>
        </>}
        <p className="text-xs text-slate-500">连接同一公司 Wi-Fi 扫码 · 原画直传零压缩 · 支持苹果 HEIC</p>
      </div>
    </Modal>
  )
}

export function FinanceWorkbenchPage() {
  const { id } = useParams<{ id?: string }>()
  const navigate = useNavigate()
  const { showToast } = useToast()
  const { refreshBadgeCount, refreshUser, user } = useAuth()
  const { refreshGuide, stopReplay } = useGuide()
  const location = useLocation()
  const listUrl = `/finance/submissions${location.state?.listSearch || ''}`
  const mockLabel = user?.is_mock_mode ? '（模拟数据）' : ''
  const [uploadIssues, setUploadIssues] = useState<UploadIssue[]>([])

  const submissionId = id ? Number(id) : null

  // Empty state form
  const [draftDate, setDraftDate] = useState(todayIsoDate)
  const [draftRemark, setDraftRemark] = useState('')
  const [mobile, setMobile] = useState<MobileSession | null>(null)
  const [creatingMobile, setCreatingMobile] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // Loaded submission state
  const [loading, setLoading] = useState(false)
  const [submission, setSubmission] = useState<SubmissionDetail | null>(null)
  const [workDate, setWorkDate] = useState(todayIsoDate)
  const [remark, setRemark] = useState('')
  const [images, setImages] = useState<SubmissionImage[]>([])
  const [records, setRecords] = useState<WorkRecord[]>([])
  const [activeImageId, setActiveImageId] = useState<number | null>(null)
  const [selectedRecordId, setSelectedRecordId] = useState<number | null>(null)
  const [activeCellColIndex, setActiveCellColIndex] = useState<number | null>(null)
  const [spotlightAutoZoomSeq, setSpotlightAutoZoomSeq] = useState(0)
  const [flashSeq, setFlashSeq] = useState(0)
  const [scope, setScope] = useState<ViewScope>('current')
  const [onlyIssues, setOnlyIssues] = useState(false)
  const [viewMode, setViewMode] = useState<'paper' | 'grouped'>('paper')
  const [pinnedRecordIds, setPinnedRecordIds] = useState(() => new Set<number>())
  const [employees, setEmployees] = useState<EmployeeLookupItem[]>([])
  const viewerRef = useRef<ImageViewerHandle>(null)
  useEffect(() => {
    void financeApi.listActiveEmployees().then(setEmployees).catch(() => { /* 可继续手工录入 */ })
  }, [])
  useEffect(() => {
    setPinnedRecordIds(new Set())
  }, [onlyIssues, scope, submissionId])
  const [readonlyFilter, setReadonlyFilter] = useState<AdminRecordFilter>('all')
  const [rejectionCollapsed, setRejectionCollapsed] = useState(false)
  const [checkedNotes, setCheckedNotes] = useState<Record<number, string>>({})
  const [timelineOpen, setTimelineOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [changingImage, setChangingImage] = useState(false)
  const isMutatingStructureRef = useRef(false)
  const [reprocessingImageId, setReprocessingImageId] = useState<number | null>(null)
  const isMountedRef = useRef(false)
  const pageGenerationRef = useRef(0)
  const [reprocessConfirm, setReprocessConfirm] = useState<{ imageId: number; total: number; manual: number; extraRotateCw?: 0 | 90 | 180 | 270 } | null>(null)
  useLayoutEffect(() => {
    isMountedRef.current = true
    isMutatingStructureRef.current = false
    setUploading(false)
    setMobile(restoreMobileQrSession(location.state?.mobileQrSession, submissionId, Date.now()))
    setCreatingMobile(false)
    setChangingImage(false)
    setReprocessingImageId(null)
    return () => {
      isMountedRef.current = false
      pageGenerationRef.current++
    }
  }, [location.key, location.state, submissionId])
  const [exporting, setExporting] = useState(false)
  const isMutatingStructure = uploading || reprocessingImageId !== null || changingImage
  const [timedOutImageIds, setTimedOutImageIds] = useState<Set<number>>(() => new Set())

  // Save, conflict, history, focus & submit state
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null)
  const [conflictError, setConflictError] = useState<string | null>(null)
  const [conflictLatest, setConflictLatest] = useState<SubmissionDetail | null>(null)
  const [choices, setChoices] = useState<Record<string, 'local' | 'server'>>({})
  const saveOutcomeUnknownRef = useRef(false)
  const [reloadOnly, setReloadOnly] = useState(false)
  const [showDifferences, setShowDifferences] = useState(false)
  const [resolvingConflict, setResolvingConflict] = useState(false)
  const [history, setHistory] = useState<HistoryStack<WorkbenchSnapshot>>(createEmptyHistory)
  const [submitModalOpen, setSubmitModalOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [resubmitNote, setResubmitNote] = useState('')
  const [returnedBaseline, setReturnedBaseline] = useState<SubmissionDetail | null>(null)
  const [queueIds, setQueueIds] = useState<number[]>([])
  const queueIndex = submissionId == null ? -1 : queueIds.indexOf(submissionId)
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(null)
  const [focusedSheetField, setFocusedSheetField] = useState<string | null>(null)
  const [activeIssueIndex, setActiveIssueIndex] = useState<number>(-1)

  // Refs synced with latest mutable state to avoid stale closures on debounced/immediate saves & polling
  const submissionRef = useRef<SubmissionDetail | null>(null)
  const lastSyncedRef = useRef<SubmissionDetail | null>(null)
  // 自动保存会覆盖 lastSynced；保留本次编辑前的表头和日格用于重识提示。
  const originalHeaders = useRef(new Map<number, SubmissionImage>())
  const originalCells = useRef(new Map<number, DailyCell[]>())
  const editRevisionRef = useRef(0)
  const saveInFlightRef = useRef<Promise<SubmissionDetail | null> | null>(null)
  const workDateRef = useRef(workDate)
  const remarkRef = useRef(remark)
  const imagesRef = useRef<SubmissionImage[]>([])
  const recordsRef = useRef<WorkRecord[]>([])
  const deletedIdsRef = useRef(new Set<number>())
  const dirtyRef = useRef(false)
  const saveStateRef = useRef<SaveState>('idle')
  const saveTimerRef = useRef<number | null>(null)
  const pollingInFlightRef = useRef(false)
  const pendingReviewPollInFlightRef = useRef(false)
  const ocrPendingSinceRef = useRef<Map<number, number>>(new Map())
  const optimisticUrlsRef = useRef<string[]>([])

  submissionRef.current = submission
  workDateRef.current = workDate
  remarkRef.current = remark
  imagesRef.current = images
  recordsRef.current = records
  saveStateRef.current = saveState

  const merge = useMemo(() => {
    const base = lastSyncedRef.current
    if (!base || !conflictLatest || base.id !== conflictLatest.id) return null
    return computeThreeWayMerge(base, { workDate, remark, images, records, deletedIds: deletedIdsRef.current },
      conflictLatest, { saveOutcomeUnknown: saveOutcomeUnknownRef.current })
  }, [conflictLatest, workDate, remark, images, records])
  useEffect(() => setChoices({}), [merge])

  const latestEditable = conflictLatest?.status === 'draft' || conflictLatest?.status === 'rejected'
  const isEditable = !loading && !reloadOnly && !conflictError && !conflictLatest && (submission?.status === 'draft' || submission?.status === 'rejected')

  const applySubmissionDetail = useCallback((detail: SubmissionDetail, preserveContext: boolean) => {
    saveOutcomeUnknownRef.current = false
    setReloadOnly(false)
    setReturnedBaseline(prev => detail.status !== 'rejected' ? null : prev?.id === detail.id ? prev : detail)
    if (!preserveContext) {
      setHistory(createEmptyHistory())
      setPinnedRecordIds(new Set())
      originalHeaders.current.clear()
      originalCells.current.clear()
    }
    lastSyncedRef.current = detail
    submissionRef.current = detail
    workDateRef.current = detail.work_date
    remarkRef.current = detail.remark || ''
    imagesRef.current = detail.images
    recordsRef.current = detail.records
    deletedIdsRef.current.clear()

    setSubmission(detail)
    setWorkDate(detail.work_date)
    setRemark(detail.remark || '')
    setImages(detail.images)
    setRecords(detail.records)
    setActiveImageId((prev) => {
      if (preserveContext && prev !== null && detail.images.some((i) => i.id === prev)) {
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

  const resetWorkbench = useCallback(() => {
    dirtyRef.current = false
    setSaveState('idle')
    setLastSavedAt(null)
    setShowDifferences(false)
    setConflictError(null)
    setConflictLatest(null)
    setUploadIssues([])
    setReprocessConfirm(null)
    setHistory(createEmptyHistory())
    ocrPendingSinceRef.current.clear()
    setTimedOutImageIds(new Set())
    setActiveIssueIndex(-1)
    setFocusTarget(null)
    setSelectedRecordId(null)
    setActiveCellColIndex(null)
    setFocusedSheetField(null)
    setTimelineOpen(false)
    setSubmitModalOpen(false)
    setSubmitting(false)
    setResubmitNote('')
    setScope('current')
    setOnlyIssues(false)
    setReadonlyFilter('all')
    setRejectionCollapsed(false)
    setCheckedNotes({})

    if (!submissionId) {
      lastSyncedRef.current = null
      submissionRef.current = null
      imagesRef.current = []
      recordsRef.current = []
      setSubmission(null)
      setImages([])
      setRecords([])
      setActiveImageId(null)
    }
  }, [submissionId])

  // Queue time does not count toward the processing timeout.
  useEffect(() => {
    const now = Date.now()
    const activeIds = new Set<number>()
    for (const img of images) {
      if (img.id > 0 && img.ocr_status === 'processing') {
        activeIds.add(img.id)
        const elapsed = hoursSince(img.ocr_started_at)
        if (elapsed !== null) {
          ocrPendingSinceRef.current.set(img.id, now - elapsed * 3_600_000)
        } else if (!ocrPendingSinceRef.current.has(img.id)) {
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
        if (activeIds.has(idKey) && now - ocrPendingSinceRef.current.get(idKey)! >= OCR_TIMEOUT_MS) {
          next.add(idKey)
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [images])

  const mergeOcr = useCallback((latest: SubmissionDetail) => {
    const base = lastSyncedRef.current
    if (saveOutcomeUnknownRef.current || !base || submissionRef.current?.version !== base.version) return false
    const changes = ocrOnlyChanges(base, latest)
    if (!changes) return false
    const { incoming, settled, added, completedImages } = changes
    imagesRef.current = imagesRef.current.map((img) => {
      const next = incoming.get(img.id)
      if (!next) return img
      if (settled.has(img.id) || !dirtyRef.current || stableImage(img) === stableImage(next)) return next
      return isOcrActive(img.ocr_status) ? { ...img, ocr_status: next.ocr_status, ocr_started_at: next.ocr_started_at } : img
    })
    if (settled.size) {
      // Locally deleted rows are only present in the synced baseline.
      for (const row of base.records) {
        if (row.image_id != null && settled.has(row.image_id)) deletedIdsRef.current.delete(row.id)
      }
      recordsRef.current = mergeOcrRecords(recordsRef.current, added, settled)
    }
    // 其他图的跨图校验也可能变化；保留本地新增、删除和编辑。
    const latestRows = new Map(latest.records.map(row => [row.id, row]))
    recordsRef.current = recordsRef.current.map(row => {
      const next = latestRows.get(row.id)
      return next && (!dirtyRef.current || stableRecord(row) === stableRecord(next)) ? next : row
    })
    setHistory((prev) => mergeOcrRecordsIntoHistory(prev, added, completedImages))
    lastSyncedRef.current = latest
    submissionRef.current = latest
    setSubmission(latest)
    setImages(imagesRef.current)
    setRecords(recordsRef.current)
    return true
  }, [])

  // Poll every 1500ms while any persisted image has ocr_status pending | processing
  // Pauses when document.hidden is true; immediately polls when tab becomes visible; flags >= 120s timeouts.
  const hasPendingOcr = useMemo(
    () => images.some((img) => img.id > 0 && isOcrActive(img.ocr_status)),
    [images],
  )

  useEffect(() => {
    const subId = submission?.id
    if (!subId || !hasPendingOcr || uploading || conflictError || conflictLatest) return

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
        const base = lastSyncedRef.current
        const latest = await financeApi.getSubmission(subId)
        if (cancelled || submissionRef.current?.id !== subId || saveInFlightRef.current || base !== lastSyncedRef.current) return
        if (!mergeOcr(latest) && !dirtyRef.current) applySubmissionDetail(latest, false)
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
  }, [submission?.id, hasPendingOcr, uploading, conflictError, conflictLatest, applySubmissionDetail, mergeOcr])

  // Lightweight 15s polling + window focus refresh while submission is pending_review
  const submissionStatus = submission?.status
  useEffect(() => {
    if (!submissionId || submission?.id !== submissionId || (submissionStatus !== 'draft' && submissionStatus !== 'rejected')) {
      setQueueIds([])
      return
    }
    const supplied: unknown = location.state?.queueIds
    if (Array.isArray(supplied) && supplied.includes(submissionId) && supplied.every(id => Number.isSafeInteger(id) && id > 0)) {
      setQueueIds([...new Set<number>(supplied)])
      return
    }
    let cancelled = false
    setQueueIds([])
    void financeApi.getSummary(todayIsoDate().slice(0, 7)).then(summary => {
      const ids = [...summary.rejected, ...summary.drafts].map(item => item.id)
      if (!cancelled) setQueueIds([...new Set([...ids, submissionId])])
    }).catch(() => {
      if (!cancelled) showToast('待办队列加载失败，仍可单独提交', 'warning')
    })
    return () => { cancelled = true }
  }, [submissionId, submission?.id, submissionStatus, location.state, showToast])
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

  const persist = useCallback(
    async function save(silent: boolean): Promise<SubmissionDetail | null> {
      const currentSub = submissionRef.current
      if (!currentSub || reloadOnly) return null
      const editable = currentSub.status === 'draft' || currentSub.status === 'rejected'
      if (!editable || uploading) return dirtyRef.current ? null : currentSub

      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }

      const sentRev = editRevisionRef.current
      const sentRows = recordsRef.current
      // PUT assigns row_index from the request position, not the response order.
      const temporaryIds = new Map<number, number>()
      sentRows.forEach((row, index) => {
        if (row.id < 0) temporaryIds.set(index, row.id)
      })

      setSaveState('saving')
      saveStateRef.current = 'saving'

      try {
        const payload = buildSavePayload(
          workDateRef.current, remarkRef.current, imagesRef.current, sentRows, currentSub.version, deletedIdsRef.current,
        )
        const updated = await financeApi.updateSubmission(currentSub.id, payload)
        if (submissionRef.current !== currentSub || updated.id !== currentSub.id) return null
        const idMap = new Map<number, number>()
        for (const row of updated.records) {
          const temp = temporaryIds.get(row.row_index)
          if (temp !== undefined && row.id > 0) idMap.set(temp, row.id)
        }
        if (idMap.size !== temporaryIds.size) throw new Error('新增明细未返回对应 ID，请刷新后重试')
        // Undo after an acknowledged delete must recreate the row with a fresh identity.
        for (const id of payload.deleted_record_ids) idMap.set(id, tempRecordIdCounter--)
        if (idMap.size) {
          setHistory((prev) => remapHistoryRecordIds(prev, idMap))
          setSelectedRecordId((id) => id === null ? null : idMap.get(id) ?? id)
          setPinnedRecordIds(prev => new Set([...prev].map(id => idMap.get(id) ?? id)))
          setFocusTarget(prev => prev && idMap.has(prev.recordId) ? { ...prev, recordId: idMap.get(prev.recordId)! } : prev)
        }
        if (editRevisionRef.current !== sentRev) {
          recordsRef.current = recordsRef.current.map((row) => {
            const id = idMap.get(row.id)
            return id === undefined ? row : { ...row, id }
          })
          for (const id of payload.deleted_record_ids) deletedIdsRef.current.delete(id)
          const remaining = new Set(recordsRef.current.map((row) => row.id))
          for (const id of idMap.values()) {
            if (id > 0 && !remaining.has(id)) deletedIdsRef.current.add(id)
          }
          setRecords(recordsRef.current)
          lastSyncedRef.current = updated
          submissionRef.current = { ...currentSub, version: updated.version }
          setSubmission(submissionRef.current)
          dirtyRef.current = true
          return save(silent)
        }
        dirtyRef.current = false
        setConflictError(null)
        setConflictLatest(null)
        setSaveState('saved')
        saveStateRef.current = 'saved'
        setLastSavedAt(new Date())
        applySubmissionDetail(updated, true)
        if (!silent) {
          setPinnedRecordIds(new Set())
          showToast('草稿已保存', 'success')
        }
        return updated
      } catch (err) {
        if (submissionRef.current !== currentSub) return null
        if (temporaryIds.size && !(err instanceof ApiError && [400, 401, 403, 404, 409, 422, 429].includes(err.status))) {
          saveOutcomeUnknownRef.current = true
        }
        const conflict = err instanceof ApiError && err.status === 409
        if (conflict) {
          // Even an undone temporary row may already exist remotely or return via redo.
          if (saveOutcomeUnknownRef.current) setReloadOnly(true)
          // OCR can commit between the last poll and this PUT.
          const latest = await financeApi.getSubmission(currentSub.id).catch(() => null)
          if (submissionRef.current !== currentSub) return null
          if (currentSub.images.some(img => isOcrActive(img.ocr_status)) && latest &&
              latest.version > currentSub.version && mergeOcr(latest)) return save(silent)
          if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
          setConflictLatest(latest)
          setConflictError(latest ? '请核对差异后再保存。' : '未能读取最新工单，请重试查看差异。')
        }
        setSaveState('error')
        saveStateRef.current = 'error'
        if (!conflict) showToast(`保存失败：${translateError(err)}`, 'error')
        return null
      }
    },
    [uploading, reloadOnly, applySubmissionDetail, mergeOcr, showToast],
  )

  const saveNow = useCallback((silent = true, resolution?: { latest: SubmissionDetail; draft: MergeDraft }) => {
    if (saveInFlightRef.current) return saveInFlightRef.current
    if ((conflictError || conflictLatest) && !resolution) return Promise.resolve(null)
    if (resolution) {
      const { latest, draft } = resolution
      if (isMutatingStructureRef.current || saveOutcomeUnknownRef.current || latest.id !== submissionRef.current?.id ||
          (latest.status !== 'draft' && latest.status !== 'rejected')) return Promise.resolve(null)
      // 以最新服务端版本为新基线；旧撤销快照不能覆盖他人的修改。
      applySubmissionDetail(latest, false)
      setConflictLatest(null)
      setConflictError(null)
      setShowDifferences(false)
      deletedIdsRef.current = draft.deletedIds
      for (const row of draft.records) tempRecordIdCounter = Math.min(tempRecordIdCounter, row.id - 1)
      workDateRef.current = draft.workDate
      remarkRef.current = draft.remark
      imagesRef.current = draft.images
      recordsRef.current = draft.records
      setWorkDate(draft.workDate)
      setRemark(draft.remark)
      setImages(draft.images)
      setRecords(draft.records)
      editRevisionRef.current++
      dirtyRef.current = true
    }
    const request = persist(silent).finally(() => {
      if (saveInFlightRef.current === request) saveInFlightRef.current = null
    })
    saveInFlightRef.current = request
    return request
  }, [persist, conflictError, conflictLatest, applySubmissionDetail])

  const flushSave = useCallback(async (): Promise<SubmissionDetail | null> => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const currentSub = submissionRef.current
    if (!currentSub) return null
    // persist clears dirty only when the acknowledged revision still matches editRevisionRef.
    while (saveInFlightRef.current || dirtyRef.current) {
      const saved = await (saveInFlightRef.current ?? saveNow(true))
      if (!saved || submissionRef.current?.id !== currentSub.id) return null
    }
    return submissionRef.current
  }, [saveNow])

  useRegisterNavigationGuard({
    isDirty: () => isMutatingStructureRef.current || dirtyRef.current || saveStateRef.current === 'saving',
    flushSave: async () => {
      if (isMutatingStructureRef.current || !await flushSave()) return false
      return !dirtyRef.current && !saveInFlightRef.current && !isMutatingStructureRef.current
    },
  })

  useEffect(() => {
    const previous = submissionRef.current
    // A newly created draft is already loaded. The router guard owns save/discard decisions.
    if (previous?.id === submissionId) {
      setLoading(false)
      return
    }
    let cancelled = false
    const switchSubmission = async () => {
      setLoading(true)
      try {
        if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
        dirtyRef.current = false
        const detail = submissionId ? await financeApi.getSubmission(submissionId) : null
        if (cancelled) return
        resetWorkbench()
        if (detail) applySubmissionDetail(detail, false)
      } catch (err) {
        if (cancelled) return
        showToast(`加载提交单失败：${translateError(err)}`, 'error')
        navigate(listUrl, { replace: true })
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void switchSubmission()
    return () => { cancelled = true }
  }, [submissionId, listUrl, resetWorkbench, applySubmissionDetail, navigate, showToast])

  const handleReloadLatestAfterConflict = useCallback(async (previewOnly = false) => {
    const currentSub = submissionRef.current
    if (!currentSub || resolvingConflict) return
    if (saveInFlightRef.current) return
    if (!previewOnly && dirtyRef.current && !window.confirm('重新加载将放弃本地未保存的修改，确定继续？')) return
    const revision = editRevisionRef.current
    setResolvingConflict(true)
    try {
      const latest = await financeApi.getSubmission(currentSub.id)
      if (submissionRef.current?.id !== currentSub.id) return
      if (editRevisionRef.current !== revision || saveInFlightRef.current || submissionRef.current.version !== currentSub.version) {
        showToast('重载期间出现新修改，已保留本地内容，请重试', 'warning')
        return
      }
      setShowDifferences(previewOnly)
      if (previewOnly) {
        setConflictLatest(latest)
        setConflictError('请核对差异后再保存。')
        return
      }
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
      dirtyRef.current = false
      setLastSavedAt(null)
      setConflictLatest(null)
      setConflictError(null)
      setSaveState('idle')
      saveStateRef.current = 'idle'
      applySubmissionDetail(latest, false)
      showToast('已重新加载最新版本', 'info')
    } catch (err) {
      showToast(`重新加载失败，已保留本地修改：${translateError(err)}`, 'error')
    } finally {
      setResolvingConflict(false)
    }
  }, [resolvingConflict, applySubmissionDetail, showToast])

  const handleOverwriteRetryAfterConflict = useCallback(async (draft: MergeDraft) => {
    const currentSub = submissionRef.current
    if (!currentSub || resolvingConflict || saveOutcomeUnknownRef.current) return
    const revision = editRevisionRef.current
    setResolvingConflict(true)
    try {
      const latest = await financeApi.getSubmission(currentSub.id)
      if (submissionRef.current !== currentSub || saveInFlightRef.current || saveOutcomeUnknownRef.current || editRevisionRef.current !== revision) return
      if (latest.version !== conflictLatest?.version || latest.status !== conflictLatest?.status) {
        setConflictLatest(latest)
        setConflictError('服务端版本已变化，请重新核对差异。')
        return
      }
      await saveNow(false, { latest, draft })
    } catch (err) {
      showToast(`合并失败：${translateError(err)}`, 'error')
    } finally {
      setResolvingConflict(false)
    }
  }, [resolvingConflict, conflictLatest, saveNow, showToast])

  const handleNavigateBack = () => navigate(listUrl)
  const openQueued = async (target: number, ids = queueIds) => {
    const generation = pageGenerationRef.current
    if (isMutatingStructureRef.current || !(await flushSave()) || isMutatingStructureRef.current ||
        dirtyRef.current || generation !== pageGenerationRef.current) return
    navigate(`/finance/workbench/${target}`, { state: { ...location.state, queueIds: ids } })
  }

  const handleExportApproved = useCallback(async () => {
    const currentSub = submissionRef.current
    if (!currentSub || exporting) return
    setExporting(true)
    try {
      if (user?.is_mock_mode && !confirmMockExport()) return
      const receipt = await financeApi.exportSubmission(currentSub.id, 'xlsx', currentSub.submission_no, user?.is_mock_mode || undefined, refreshUser)
      showToast(formatExportReceipt(receipt), 'success', { duration: 6000 })
      if (submissionRef.current !== currentSub) return
      try {
        const latest = await financeApi.getSubmission(currentSub.id)
        if (submissionRef.current === currentSub) applySubmissionDetail(latest, true)
      } catch (err) {
        showToast(`导出状态刷新失败：${translateError(err)}`, 'warning')
      }
    } catch (err) {
      showToast(translateError(err), 'error')
    } finally {
      setExporting(false)
    }
  }, [exporting, refreshUser, showToast, user?.is_mock_mode, applySubmissionDetail])

  const scheduleAutoSave = useCallback(() => {
    const currentSub = submissionRef.current
    if (!currentSub) return
    const editable = currentSub.status === 'draft' || currentSub.status === 'rejected'
    if (!editable) return

    editRevisionRef.current++
    dirtyRef.current = true
    if (saveStateRef.current !== 'error' && !saveInFlightRef.current) {
      setSaveState('dirty')
      saveStateRef.current = 'dirty'
    }
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => {
      void saveNow(true)
    }, 1500)
  }, [saveNow])

  const openMobile = async () => {
    const generation = pageGenerationRef.current
    setCreatingMobile(true)
    setMobile(null)
    try {
      if (submission && !await flushSave()) {
        showToast('请先保存当前修改，再扫码传图', 'warning')
        return
      }
      if (generation !== pageGenerationRef.current || isMutatingStructureRef.current) return
      const date = submission ? workDateRef.current : draftDate
      const token = await financeApi.createMobileUploadToken({ work_date: date, submission_id: submission?.id ?? null })
      if (generation !== pageGenerationRef.current || isMutatingStructureRef.current) return
      setMobile({ ...token, date, uploaded_count: imagesRef.current.length,
        lastSeenVersion: submissionRef.current?.version ?? 0,
        lastSeenLatestImageId: Math.max(0, ...imagesRef.current.map(img => img.id)),
        expires: Date.parse(token.expires_at), qr: renderQrSvgDataUrl(token.upload_url, 220) })
    } catch (err) {
      if (generation === pageGenerationRef.current) showToast(`生成二维码失败：${translateError(err)}`, 'error')
    } finally {
      if (generation === pageGenerationRef.current) setCreatingMobile(false)
    }
  }

  useEffect(() => {
    if (!mobile || (mobile.submission_id !== null && (loading || submission?.id !== mobile.submission_id))) return
    if (isMutatingStructure || submitting || (mobile.submission_id !== null && !isEditable)) {
      setMobile(null)
      return
    }
    let cancelled = false
    let busy = false
    const generation = pageGenerationRef.current
    const status = () => mobilePollStatus(cancelled || generation !== pageGenerationRef.current ? null : mobile, document.hidden, Date.now())
    const blocked = () => status() !== 'poll' || isMutatingStructureRef.current || dirtyRef.current ||
      saveInFlightRef.current || saveOutcomeUnknownRef.current || (submissionRef.current?.id ?? null) !== mobile.submission_id
    const poll = async () => {
      const action = status()
      if (action === 'stop') return window.clearInterval(timer)
      if (busy || action === 'pause') return
      busy = true
      try {
        const info = await financeApi.getMobileUploadInfo(mobile.token)
        const updatedSession = mobileUploadRefresh(mobile, info)
        if (blocked() || !updatedSession) return
        const target = updatedSession.submission_id
        const base = lastSyncedRef.current
        const latest = await financeApi.getSubmission(target)
        if (blocked() || latest.id !== target || base !== lastSyncedRef.current) return
        if (info.uploaded_count > mobile.uploaded_count || updatedSession.lastSeenLatestImageId > mobile.lastSeenLatestImageId) void refreshGuide()
        if (target === mobile.submission_id) {
          if (!base || latest.version < base.version) return
          // 新增原图改变单据结构，旧快照不能再用于撤销。
          if (!mergeOcr(latest)) applySubmissionDetail(latest, false)
          setMobile(updatedSession)
          return
        }
        applySubmissionDetail(latest, false)
        navigate(`/finance/workbench/${target}`, {
          replace: true, state: { ...location.state, mobileQrSession: updatedSession },
        })
        // 手机建单接口只携带日期，沿用工作台自动保存补上批次备注。
        if (draftRemark && !latest.remark && latest.status === 'draft') {
          remarkRef.current = draftRemark
          setRemark(draftRemark)
          scheduleAutoSave()
        }
      } catch {
        // 短暂断网时下一轮重试。
      } finally {
        busy = false
      }
    }
    const timer = window.setInterval(poll, 3000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [mobile, loading, submission?.id, isEditable, isMutatingStructure, submitting, draftRemark, mergeOcr, applySubmissionDetail, navigate, location.state, scheduleAutoSave, refreshGuide])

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
      // A sibling image may have finished OCR without its rows ever appearing locally.
      const currentPositiveIds = recordsRef.current.map((r) => r.id).filter((id) => id > 0)
      const knownMutableIds = new Set([...currentPositiveIds, ...deletedIdsRef.current])
      const snapIds = new Set(snap.records.map((r) => r.id))
      for (const { id } of lastSyncedRef.current?.records ?? []) {
        if (id <= 0 || !knownMutableIds.has(id)) continue
        if (snapIds.has(id)) deletedIdsRef.current.delete(id)
        else deletedIdsRef.current.add(id)
      }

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
    if (!isEditable || isMutatingStructureRef.current) return
    setHistory((prev) => {
      const result = undoHistory(prev, captureSnapshot())
      if (!result) return prev
      applySnapshot(result.snapshot)
      return result.stack
    })
  }, [isEditable, captureSnapshot, applySnapshot])

  const handleRedo = useCallback(() => {
    if (!isEditable || isMutatingStructureRef.current) return
    setHistory((prev) => {
      const result = redoHistory(prev, captureSnapshot())
      if (!result) return prev
      applySnapshot(result.snapshot)
      return result.stack
    })
  }, [isEditable, captureSnapshot, applySnapshot])

  // Keyboard shortcuts: Ctrl/Cmd+Z (undo), Shift+Ctrl/Cmd+Z or Ctrl+Y (redo)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isEditable || isMutatingStructureRef.current || submitModalOpen) return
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
  }, [isEditable, submitModalOpen, history.past.length, history.future.length, handleUndo, handleRedo])

  // Ignore writes that finish after leaving the editor.
  useLayoutEffect(() => {
    return () => {
      submissionRef.current = null
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
    }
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

  const displayedRecords = useMemo(() => {
    if (scope === 'current' && activeImage && (isOcrActive(activeImage.ocr_status) || activeImage.ocr_status === 'failed')) return []
    if (isEditable) return onlyIssues ? scopedRecords.filter(r => pinnedRecordIds.has(r.id) || r.flags.some(f =>
      !f.resolved && (f.severity === 'error' || f.severity === 'warning'))) : scopedRecords
    if (readonlyFilter === 'all') return scopedRecords
    return scopedRecords.filter((r) => {
      if (readonlyFilter === 'edited') return r.ocr_snapshot === null || r.is_manually_edited
      if (readonlyFilter === 'issues') return recordHasFlagIssue(r)
      return true
    })
  }, [scope, activeImage, isEditable, onlyIssues, pinnedRecordIds, readonlyFilter, scopedRecords])

  const currentImageRecordCount = useMemo(() => {
    if (!activeImage) return records.length
    return records.filter((r) => r.image_id === activeImage.id).length
  }, [records, activeImage])

  const activeRow = records.find(r => r.id === selectedRecordId && r.image_id === activeImage?.id)
  const isReadOnly = !isEditable || isMutatingStructure
  const isDirty = dirtyRef.current
  const saving = saveState === 'saving'
  useRegisterShortcuts([
    { id: 'view', keys: 'V', label: '纸面顺序 / 分类小计', group: 'edit', enabled: !!submission },
    { id: 'verify-next', keys: 'Shift + Space', label: '切换核对并下移', group: 'edit', enabled: !isReadOnly },
    { id: 'row-jump', keys: 'Alt + J / K', label: '下一行 / 上一行', group: 'edit', enabled: !isReadOnly },
    { id: 'lock', keys: 'L', label: '锁定视口', group: 'image', enabled: !!activeImage },
    { id: 'orig', keys: 'O', label: '按住查看原图', group: 'image', enabled: !!activeImage },
    { id: 'guide', keys: 'G', label: '阅读辅助线', group: 'image', enabled: !!activeImage },
    { id: 'unfinished', keys: 'Alt + N', label: '下一张待核对或异常图', group: 'image', enabled: images.length > 1 },
    { id: 'input-zoom', keys: 'Alt + = / -', label: '输入时缩放', group: 'image', enabled: !isReadOnly && !!activeImage },
    { id: 'input-rotate', keys: 'Alt + R', label: '输入时旋转', group: 'image', enabled: !isReadOnly && !!activeImage },
    { id: 'input-orig', keys: 'Alt + O', label: '输入时按住查看原图', group: 'image', enabled: !isReadOnly && !!activeImage },
    { id: 'input-switch', keys: 'Alt + , / .', label: '输入时切换图片', group: 'image', enabled: !isReadOnly && images.length > 1 },
    { id: 'move', keys: '↑ ↓ / Enter', label: '上下移动 / 下一行', group: 'edit', enabled: !isReadOnly },
    { id: 'exit', keys: 'Esc', label: '退出编辑', group: 'edit', enabled: !isReadOnly },
    { id: 'verify', keys: 'Space', label: '切换已核对（行聚焦时）', group: 'edit', enabled: !isReadOnly },
    { id: 'undo', keys: 'Mod + Z', label: '撤销', group: 'history', enabled: !isReadOnly },
    { id: 'redo', keys: 'Mod + Shift + Z / Mod + Y', label: '重做', group: 'history', enabled: !isReadOnly },
    { id: 'paste', keys: 'Mod + V', label: '粘贴图片', group: 'edit', enabled: !isReadOnly },
    { id: 'issue', keys: 'Alt + ↓ / ↑', label: '下一处 / 上一处问题', group: 'issues', enabled: navigationIssues.length > 0 },
    { id: 'zoom', keys: '+ / -', label: '缩放原图', group: 'image', enabled: !!activeImage },
    { id: 'rotate', keys: 'R', label: '旋转', group: 'image', enabled: !!activeImage },
    { id: 'fit', keys: '0', label: '适应窗口', group: 'image', enabled: !!activeImage },
    { id: 'switch', keys: '← →', label: '切换图片', group: 'image', enabled: images.length > 1 },
    { id: 'help', keys: '?', label: '快捷键帮助', group: 'help' },
  ])

  const focusImage = useCallback((imageId: number | null) => {
    if (imageId !== null && imageId !== activeImageId) {
      setActiveImageId(imageId)
      setFlashSeq((seq) => seq + 1)
    }
  }, [activeImageId])

  useEffect(() => {
    if (images.length < 2) return
    const nextImage = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing || e.defaultPrevented ||
          (e.code !== 'KeyN' && e.key.toLowerCase() !== 'n') || isDialogOpen()) return
      e.preventDefault()
      const pending = new Set(navigationIssues.map(issue => issue.imageId))
      for (const row of records) if (!row.is_verified || row.flags.some(f => !f.resolved && f.severity !== 'info')) pending.add(row.image_id)
      const start = images.findIndex(img => img.id === activeImage?.id)
      for (let i = 1; i < images.length; i++) {
        const img = images[(start + i) % images.length]
        if (isOcrActive(img.ocr_status) || img.id < 0) continue
        if (pending.has(img.id) || img.ocr_status === 'failed' || img.flags?.some(f => !f.resolved && f.severity !== 'info')) {
          setScope('current')
          setOnlyIssues(false)
          setReadonlyFilter('all')
          setSelectedRecordId(null)
          setActiveCellColIndex(null)
          setFocusTarget(null)
          setFocusedSheetField(null)
          focusImage(img.id)
          return
        }
      }
      showToast('没有其他待核对或异常图片', 'info')
    }
    window.addEventListener('keydown', nextImage)
    return () => window.removeEventListener('keydown', nextImage)
  }, [images, records, activeImage, navigationIssues, focusImage, showToast])

  const handleRowFocus = (recordId: number, imageId: number | null, colIndex: number | null = null, autoZoom = false) => {
    setSelectedRecordId(recordId)
    setActiveCellColIndex(colIndex)
    if (autoZoom) setSpotlightAutoZoomSeq(seq => seq + 1)
    if (focusTarget && focusTarget.recordId !== recordId) setFocusTarget(null)
    setFocusedSheetField(null)
    focusImage(imageId)
  }

  // Jump to an IssueTarget across images, sheet headers, and record cells
  const navigateToIssue = useCallback(
    (issue: IssueTarget) => {
      focusImage(issue.imageId)
      setSelectedRecordId(issue.recordId ?? null)
      const lowConfidence = issue.code === 'LOW_CONFIDENCE' && records.find(row => row.id === issue.recordId)
      setActiveCellColIndex(lowConfidence ? resolveLowConfidenceCellCol(lowConfidence) : null)
      if (lowConfidence) setSpotlightAutoZoomSeq(seq => seq + 1)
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
    [focusImage, readonlyFilter, records],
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
      const issues: UploadIssue[] = []
      const validFiles = rawFiles.filter(file => {
        const reason = fileIssue(file)
        if (reason) issues.push({ name: file.name, reason })
        return !reason
      })
      setUploadIssues([...issues])
      if (!validFiles.length) return
      if (isMutatingStructureRef.current) {
        showToast('正在处理原图，请完成后重新上传', 'warning')
        return
      }

      isMutatingStructureRef.current = true
      setUploading(true)
      let targetSub = submissionRef.current
      const firstUpload = !targetSub
      const generation = pageGenerationRef.current
      const isCurrent = () => isMountedRef.current && pageGenerationRef.current === generation
      let uploadStarted = false
      let accepted = false
      try {
        if (!targetSub) {
          targetSub = await financeApi.createSubmission({
            work_date: draftDate,
            remark: draftRemark,
          })
          if (!isCurrent()) {
            // The user left before any upload could start.
            await financeApi.deleteEmptyDraft(targetSub.id)
            return
          }
          applySubmissionDetail(targetSub, false)
        } else {
          const saved = await flushSave()
          if (!isCurrent()) return
          if (!saved) {
            showToast('保存当前修改失败，已取消上传', 'error')
            return
          }
          targetSub = saved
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

        const originalIds = new Set(targetSub.images.map(img => img.id))
        let updated = targetSub
        try {
          uploadStarted = true
          updated = await financeApi.uploadImages(targetSub.id, validFiles)
          accepted = true
        } catch (err) {
          // Only retry a rejected, atomic batch; a network timeout may already have committed.
          if (!(err instanceof ApiError) || ![400, 413].includes(err.status)) throw err
          for (const file of validFiles) {
            if (!isCurrent()) throw err
            try {
              if (validFiles.length === 1) throw err
              updated = await financeApi.uploadImages(targetSub.id, [file])
              accepted = true
            } catch (failure) {
              if (!(failure instanceof ApiError) || ![400, 413].includes(failure.status)) throw failure
              issues.push({ name: file.name, reason: translateError(failure) })
              if (isCurrent()) setUploadIssues([...issues])
            }
          }
          if (firstUpload && !accepted) throw err
        }
        if (!isCurrent()) return
        clearOptimisticUrls()
        if (submissionRef.current?.id !== updated.id || dirtyRef.current) return
        const added = updated.images.filter(img => !originalIds.has(img.id))
        applySubmissionDetail(updated, added.length === 0)
        if (added.length) setActiveImageId(added[0].id)
        const ocrFailed = added.filter(img => img.ocr_status === 'failed').length
        const pending = added.some(img => isOcrActive(img.ocr_status))
        const succeeded = Math.min(added.length, rawFiles.length - issues.length)
        const failed = rawFiles.length - succeeded
        const result = `上传成功 ${succeeded} 张，失败 ${failed} 张`
        const recognition = ocrFailed ? `，其中 ${ocrFailed} 张识别失败` : pending ? '，识别中…' : ''
        showToast(result + recognition, failed || ocrFailed ? 'warning' : pending ? 'info' : 'success')
        if (succeeded) {
          setLastSavedAt(new Date())
          setSaveState('saved')
        }
      } catch (err) {
        // DELETE checks emptiness atomically; never clean up an ambiguous upload.
        if (firstUpload && targetSub && uploadStarted && !accepted && err instanceof ApiError &&
            err.status >= 400 && err.status < 600 && ![408, 504].includes(err.status)) {
          try {
            await financeApi.deleteEmptyDraft(targetSub.id)
            if (!isCurrent()) return
            clearOptimisticUrls()
            resetWorkbench()
            setUploadIssues(issues)
            showToast(`上传失败，已清理空草稿：${translateError(err)}`, 'error')
            return
          } catch (cleanupError) {
            if (isCurrent()) showToast(`未能清理空草稿：${translateError(cleanupError)}`, 'warning')
          }
        }
        if (!isCurrent()) return
        clearOptimisticUrls()
        showToast(`上传未完成：${translateError(err)}`, 'error')
        if (targetSub) {
          if (dirtyRef.current || submissionRef.current?.id !== targetSub.id) return
          const refreshed = await financeApi.getSubmission(targetSub.id).catch(() => null)
          if (isCurrent() && !dirtyRef.current && submissionRef.current?.id === targetSub.id) {
            if (refreshed) applySubmissionDetail(refreshed, false)
            else {
              imagesRef.current = targetSub.images
              setImages(targetSub.images)
              setActiveImageId(targetSub.images[0]?.id ?? null)
              showToast('无法确认上传结果，请刷新单据核对后再上传', 'error', { duration: 0 })
            }
          }
        } else if (!submissionRef.current) {
          imagesRef.current = []
          setImages([])
        }
      } finally {
        if (accepted) void refreshGuide()
        if (isCurrent()) {
          isMutatingStructureRef.current = false
          setUploading(false)
          if (firstUpload && targetSub && submissionRef.current?.id === targetSub.id) {
            if (!imagesRef.current.length) {
              showToast(`草稿 ${targetSub.submission_no} 尚无已确认的原图，请在本单核对补传，勿重复新建`, 'warning', { duration: 0 })
            }
            navigate(`/finance/workbench/${targetSub.id}`, { replace: true, state: location.state })
          }
        }
      }
    },
    [
      draftDate,
      draftRemark,
      refreshGuide,
      location.state,
      navigate,
      showToast,
      flushSave,
      clearOptimisticUrls,
      resetWorkbench,
      applySubmissionDetail,
    ],
  )

  // Global paste listener
  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      if (mobile || loading || (submission && !isEditable)) return
      const activeEl = document.activeElement
      const tag = activeEl?.tagName.toLowerCase()
      const isTextInput =
        tag === 'input' || tag === 'textarea' || (activeEl as HTMLElement)?.isContentEditable
      if (submission && isTextInput) return

      const imageFiles = Array.from(e.clipboardData?.files || [])

      if (imageFiles.length > 0) {
        e.preventDefault()
        void handleFilesSelected(imageFiles)
      }
    }
    window.addEventListener('paste', handlePaste)
    return () => window.removeEventListener('paste', handlePaste)
  }, [mobile, loading, submission, isEditable, handleFilesSelected])

  const handleDeleteImage = (imageId: number) => changeImage(imageId, 'delete')

  const changeImage = async (imageId: number, action: 'manual' | 'delete') => {
    if (!submission || !isEditable || isMutatingStructureRef.current) return
    const targetSubId = submission.id
    const generation = pageGenerationRef.current
    isMutatingStructureRef.current = true
    setChangingImage(true)
    try {
      const saved = await flushSave()
      if (!saved || generation !== pageGenerationRef.current || submissionRef.current?.id !== targetSubId) return
      const updated = action === 'manual'
        ? await financeApi.switchImageToManual(targetSubId, imageId)
        : await financeApi.deleteImage(targetSubId, imageId, saved.version)
      if (generation !== pageGenerationRef.current || submissionRef.current?.id !== targetSubId) return
      applySubmissionDetail(updated, false)
      if (action === 'manual') {
        setActiveImageId(imageId)
        setOnlyIssues(false)
        const manual = updated.images.find(img => img.id === imageId && img.ocr_status === 'manual')
        if (manual && !updated.records.some(row => row.image_id === imageId)) {
          isMutatingStructureRef.current = false
          handleAddRecord('main', undefined, undefined, manual)
        }
      }
      showToast(action === 'manual' ? '已保留原图，请对照填写明细' : '已删除原图及关联明细', 'success')
    } catch (err) {
      if (generation !== pageGenerationRef.current || submissionRef.current?.id !== targetSubId) return
      if (action === 'delete' && err instanceof ApiError && err.status === 409) {
        setConflictLatest(null)
        setConflictError('未删除原图，请核对最新工单后再操作。')
        return
      }
      showToast(translateError(err), 'error')
    } finally {
      if (generation === pageGenerationRef.current) {
        isMutatingStructureRef.current = false
        setChangingImage(false)
      }
    }
  }

  const handleReprocessImage = async (imageId: number, extraRotateCw?: 0 | 90 | 180 | 270, confirmed = false) => {
    if (!submission || !isEditable || isMutatingStructureRef.current) return
    if (!confirmed) {
      const rows = recordsRef.current.filter(row => row.image_id === imageId)
      const image: WorkbenchImage | undefined = imagesRef.current.find(img => img.id === imageId)
      const hasHeader = image && (image.main_price != null || image.main_unit_price != null ||
        image.upper_grand_total != null || image.extra_specs?.length || image.date_columns?.length ||
        [image.sheet_no, image.sheet_date, image.form_title, image.product_name, image.product_spec,
          image.normalized_product, image.unit, image.remark, image.product_name_raw,
          image.price_field_text_raw, image.upper_grand_total_raw].some(value => value?.trim()))
      const original = originalHeaders.current.get(imageId) ?? lastSyncedRef.current?.images.find(img => img.id === imageId)
      const headerChanged = image && original && (image.sheet_no !== original.sheet_no ||
        image.normalized_product !== original.normalized_product || image.main_unit_price !== original.main_unit_price)
      const cellValues = (cells: DailyCell[]) => JSON.stringify(cells.map(c => [c.col_index, c.value, c.raw_text]))
      const manual = rows.filter(row => {
        const before = originalCells.current.get(row.id)
        return row.id < 0 || row.is_manually_edited || computeRecordManuallyEdited(row) || row.note?.trim() ||
          (before && cellValues(before) !== cellValues(row.daily_cells))
      }).length + (headerChanged ? 1 : 0)
      if (rows.length || manual || hasHeader || image?.ocr_status === 'completed' || image?.ocr_status === 'manual') {
        setReprocessConfirm({ imageId, total: rows.length, manual, extraRotateCw })
        return
      }
    }
    setReprocessConfirm(null)
    if (conflictError) {
      showToast('请先加载最新版本核对后再重新识别', 'error')
      return
    }
    const generation = pageGenerationRef.current
    const targetSubId = submission.id
    isMutatingStructureRef.current = true
    setReprocessingImageId(imageId)
    try {
      const saved = await flushSave()
      if (generation !== pageGenerationRef.current || submissionRef.current?.id !== targetSubId) return
      if (!saved) {
        showToast('保存当前修改失败，请先重试保存', 'error')
        return
      }
      // Reset timeout state & pending-since timestamp for this image
      ocrPendingSinceRef.current.delete(imageId)
      setTimedOutImageIds((prev) => {
        if (!prev.has(imageId)) return prev
        const next = new Set(prev)
        next.delete(imageId)
        return next
      })

      const updated = await financeApi.reprocessImage(targetSubId, imageId, {
        version: saved.version, extra_rotate_cw: extraRotateCw,
      })
      if (generation !== pageGenerationRef.current || submissionRef.current?.id !== targetSubId) return
      applySubmissionDetail(updated, false)
      setActiveImageId(imageId)
      showToast('已发起重新识别', 'info')
    } catch (err) {
      if (generation !== pageGenerationRef.current || submissionRef.current?.id !== targetSubId) return
      if (err instanceof ApiError && err.status === 409) {
        setConflictLatest(null)
        setConflictError('重新识别冲突，请加载最新版本核对后再操作。')
        return
      }
      showToast(translateError(err), 'error')
    } finally {
      if (generation === pageGenerationRef.current) {
        isMutatingStructureRef.current = false
        setReprocessingImageId(null)
      }
    }
  }

  // Focus a structured review annotation (from rejection banner or ReviewTimeline)
  const handleFocusAnnotation = useCallback(
    (ann: ReviewAnnotation) => {
      const record = recordsRef.current.find((row) => row.id === ann.record_id)
      const imageId = record?.image_id ?? ann.image_id ?? null
      focusImage(imageId)
      setSelectedRecordId(ann.record_id ?? null)
      setActiveCellColIndex(dailyColumn(ann.field))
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
  const isImageOcrActive = (imageId: number | null) => {
    const image = imagesRef.current.find((img) => img.id === imageId)
    return !!image && isOcrActive(image.ocr_status)
  }

  const warnOcrActive = () => showToast('该原图正在识别中，完成后再编辑', 'info')

  const canEditImage = (imageId: number | null) => {
    if (!isEditable || isMutatingStructureRef.current) return false
    if (!isImageOcrActive(imageId)) return true
    warnOcrActive()
    return false
  }

  const canEditRecord = (recordId: number) => {
    const record = recordsRef.current.find((r) => r.id === recordId)
    return !!record && canEditImage(record.image_id)
  }

  const rememberHeader = (imageId: number) => {
    const image = imagesRef.current.find(img => img.id === imageId)
    if (image && !originalHeaders.current.has(imageId)) originalHeaders.current.set(imageId, image)
  }

  const handleChangeHeader = (
    imageId: number,
    patch: Partial<Pick<SubmissionImage, 'sheet_no' | 'normalized_product' | 'main_unit_price'>>,
  ) => {
    if (!canEditImage(imageId)) return
    rememberHeader(imageId)
    const fieldKey = Object.keys(patch).sort().join(',')
    recordHistoryBeforeEdit(`sheet:${imageId}:${fieldKey}`)
    const nextImages = imagesRef.current.map((img) =>
      img.id === imageId ? { ...img, ...patch } : img,
    )
    imagesRef.current = nextImages
    setImages(nextImages)
    scheduleAutoSave()
  }

  const handleApplyStandardPrice = (ids: number[], price: number) => {
    if (dirtyRef.current || saving || saveInFlightRef.current) {
      showToast('请等待自动保存校验完成后再应用标准价', 'info')
      return
    }
    applyPrice(ids, price)
  }

  const applyPrice = (ids: number[], price: number, imageId?: number) => {
    const targets = new Set(ids)
    if (imageId !== undefined && !canEditImage(imageId)) return
    if (recordsRef.current.some(r => targets.has(r.id) && !canEditImage(r.image_id))) return
    recordHistoryBeforeEdit()
    if (imageId !== undefined) {
      rememberHeader(imageId)
      imagesRef.current = imagesRef.current.map(img => img.id === imageId ? { ...img, main_unit_price: price } : img)
      setImages(imagesRef.current)
    }
    const nextRecords = recordsRef.current.map((rec) => {
      if (!targets.has(rec.id)) return rec
      const next: WorkRecord = {
        ...rec,
        unit_price: price,
        amount: computePreviewAmount(rec.quantity, price),
      }
      next.is_manually_edited = computeRecordManuallyEdited(next)
      return next
    })
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    scheduleAutoSave()
    const revision = editRevisionRef.current
    const generation = pageGenerationRef.current
    showToast(`已将单价 ${formatUnitPrice(price)} 应用到 ${formatNumber(targets.size)} 条明细`, 'success', {
      action: { label: '撤销', onClick: () => {
        if (generation !== pageGenerationRef.current || revision !== editRevisionRef.current ||
            submissionRef.current?.status !== submission?.status || saveOutcomeUnknownRef.current || isDialogOpen()) {
          showToast('页面或明细已变化，请核对后手动撤销', 'info')
          return
        }
        handleUndo()
      } },
    })
  }

  const handleToggleSheetFlag = (imageId: number, flagCode: string) => {
    if (!canEditImage(imageId)) return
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
    editRevisionRef.current++
    dirtyRef.current = true
    void saveNow(true)
  }

  // RecordTable callbacks
  const handleUpdateRecord = (recordId: number, patch: Partial<WorkRecord>) => {
    if (!canEditRecord(recordId)) return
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
    if (!canEditRecord(recordId)) return
    recordHistoryBeforeEdit(`record:${recordId}:cell:${colIndex}`)
    const nextRecords = recordsRef.current.map((rec) => {
      if (rec.id !== recordId) return rec
      const existing = rec.daily_cells || []
      if (!originalCells.current.has(recordId)) originalCells.current.set(recordId, existing)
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
    if (!canEditRecord(recordId)) return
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
    editRevisionRef.current++
    dirtyRef.current = true
    void saveNow(true)
  }

  const handleRevertRecord = (recordId: number) => {
    if (!canEditRecord(recordId)) return
    recordHistoryBeforeEdit()
    const nextRecords = recordsRef.current.map<WorkRecord>((rec) => {
      if (rec.id !== recordId || !rec.ocr_snapshot) return rec
      const snap = rec.ocr_snapshot
      return {
        ...rec,
        staff_code: snap.staff_code,
        staff_name: snap.staff_name,
        process_type: snap.process_type,
        section: snap.process_type === 'main' ? 'upper_main' : 'bottom_process',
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
    if (!canEditRecord(recordId)) return
    recordHistoryBeforeEdit()
    if (recordId > 0) deletedIdsRef.current.add(recordId)
    const nextRecords = recordsRef.current.filter((r) => r.id !== recordId)
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    scheduleAutoSave()
  }

  const handleAddRecord = (processType: ProcessType = 'main', anchorId?: number, action?: 'above' | 'below' | 'duplicate', manualImage?: SubmissionImage) => {
    if (!submission) return
    const rows = recordsRef.current
    const index = rows.findIndex(row => row.id === anchorId)
    const anchor = rows[index]
    if (anchorId !== undefined && !anchor) return
    if (anchor) processType = anchor.process_type
    const targetImg = anchor ? images.find(img => img.id === anchor.image_id) :
      manualImage || (activeImage && activeImage.id > 0 ? activeImage : images.find((i) => i.id > 0)) || null
    if (!canEditImage(targetImg?.id ?? null)) return
    recordHistoryBeforeEdit()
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
    if (anchor) {
      newRec.section = anchor.section
      newRec.block_index = anchor.block_index
      if (action === 'duplicate') {
        const { staff_code, staff_name, workshop, product_spec, quantity, unit, unit_price, daily_cells, note } = anchor
        Object.assign(newRec, { staff_code, staff_name, workshop, product_spec, quantity, unit, unit_price, daily_cells, note,
          amount: computePreviewAmount(quantity, unit_price) })
      }
    }
    const nextRecords = [...rows]
    nextRecords.splice(anchor ? index + (action === 'above' ? 0 : 1) : rows.length, 0, newRec)
    if (anchor) nextRecords.forEach((row, i) => {
      if (row.row_index !== i && !isImageOcrActive(row.image_id)) nextRecords[i] = { ...row, row_index: i }
    })
    if (onlyIssues) setPinnedRecordIds(prev => new Set(prev).add(newId))
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    setFocusedSheetField(null)
    setSelectedRecordId(newId)
    setActiveCellColIndex(null)
    setFocusTarget({ recordId: newId, field: 'staff_code', seq: Date.now() })
    scheduleAutoSave()
  }

  const verifyScopeRef = useRef({ scope, imageId: activeImage?.id, onlyIssues, pinnedRecordIds })
  verifyScopeRef.current = { scope, imageId: activeImage?.id, onlyIssues, pinnedRecordIds }

  const handleVerifyDisplayed = async (ids: number[], targetValue: boolean) => {
    if (!isEditable || isMutatingStructureRef.current) return
    const generation = pageGenerationRef.current
    const revision = editRevisionRef.current
    const needsSave = dirtyRef.current || saveInFlightRef.current
    const saved = needsSave ? await flushSave() : null
    if (needsSave && !saved) return
    if (generation !== pageGenerationRef.current || revision !== editRevisionRef.current || isMutatingStructureRef.current) return
    const rows = saved?.records ?? recordsRef.current
    const sheets = saved?.images ?? imagesRef.current
    const view = verifyScopeRef.current
    const current = view.scope === 'current' ? sheets.find(img => img.id === view.imageId) ?? sheets[0] : null
    if (current && (isOcrActive(current.ocr_status) || current.ocr_status === 'failed')) return
    const requested = saved ? null : new Set(ids)
    const visibleIds = new Set<number>()
    for (const row of rows) {
      if (requested && !requested.has(row.id)) continue
      if (current && sheets.length >= 2 && row.image_id !== current.id) continue
      if (row.is_verified === targetValue || !isVerifiable(row, sheets)) continue
      if (view.onlyIssues && !view.pinnedRecordIds.has(row.id) && !row.flags.some(f => !f.resolved && f.severity === 'warning')) continue
      visibleIds.add(row.id)
    }
    if (!visibleIds.size) return
    recordHistoryBeforeEdit()
    const nextRecords = rows.map((r) =>
      visibleIds.has(r.id) ? { ...r, is_verified: targetValue } : r,
    )
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    scheduleAutoSave()
  }

  // Submit flow: save dirty edits first so backend L3 validation is authoritative
  const handleClickSubmit = async () => {
    if (!submission || !isEditable || isMutatingStructureRef.current) return
    if (hasPendingOcr) {
      showToast('仍有单据正在识别中，请等待全部完成', 'warning')
      return
    }

    let latestDetail: SubmissionDetail = submission
    if (dirtyRef.current) {
      const saved = await flushSave()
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

  const handleConfirmSubmit = async (advance: boolean) => {
    if (!submission || submitting || isReadOnly || isMutatingStructureRef.current) return
    const generation = pageGenerationRef.current
    setSubmitting(true)
    try {
      if (submission.status === 'rejected' && resubmitNote.trim()) {
        const line = `重提说明：${resubmitNote.trim()}`
        if (!remarkRef.current.endsWith(line)) {
          recordHistoryBeforeEdit()
          remarkRef.current = [remarkRef.current, line].filter(Boolean).join('\n')
          setRemark(remarkRef.current)
          scheduleAutoSave()
        }
        setResubmitNote('')
      }
      const saved = await flushSave()
      if (!saved || generation !== pageGenerationRef.current || dirtyRef.current || isMutatingStructureRef.current || !saved.validation.can_submit) {
        if (generation === pageGenerationRef.current) setSubmitModalOpen(false)
        return
      }
      const updated = await financeApi.submitSubmission(saved.id, { version: saved.version })
      stopReplay()
      void refreshGuide()
      if (generation !== pageGenerationRef.current) return
      applySubmissionDetail(updated, true)
      dirtyRef.current = false
      setSaveState('idle')
      setSubmitModalOpen(false)
      const remaining = queueIds.filter(id => id !== submission.id)
      showToast(advance && queueIndex >= 0 && !remaining.length ? '已提交审核，本轮待办已清空' : '已提交审核', 'success')
      void refreshBadgeCount()
      if (advance && remaining.length) await openQueued(remaining[queueIndex] ?? remaining[0], remaining)
    } catch (err) {
      if (generation !== pageGenerationRef.current) return
      if (err instanceof ApiError) {
        if (err.status === 409) {
          setSubmitModalOpen(false)
          setConflictError('未提交审核，请先核对最新工单。')
          return
        }
        showToast(translateError(err), 'error')
        const refreshed = await financeApi.getSubmission(submission.id).catch(() => null)
        if (refreshed && generation === pageGenerationRef.current && !dirtyRef.current && !saveInFlightRef.current) {
          applySubmissionDetail(refreshed, false)
          const issues = collectNavigationIssues(refreshed)
          const firstErr = issues.findIndex((i) => i.severity === 'error')
          if (firstErr >= 0) {
            setSubmitModalOpen(false)
            setActiveIssueIndex(firstErr)
            navigateToIssue(issues[firstErr])
          }
        }
      } else {
        showToast(translateError(err), 'error')
      }
    } finally {
      if (generation === pageGenerationRef.current) setSubmitting(false)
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

  const uploadAlert = uploadIssues.length > 0 && (
    <div role="alert" className="max-h-32 shrink-0 overflow-auto border border-rose-300 bg-rose-50 px-4 py-2 text-xs text-rose-900">
      <button type="button" className="float-right underline" onClick={() => setUploadIssues([])}>关闭</button>
      <strong>以下 {uploadIssues.length} 个文件未上传</strong>
      <ul>{uploadIssues.map(({ name, reason }, i) => <li key={i} className="wrap-anywhere">{name}：{reason}</li>)}</ul>
    </div>
  )
  const filePicker = (
    <input ref={fileInputRef} type="file" accept={IMAGE_ACCEPT} multiple className="hidden"
      onChange={e => {
        const files = Array.from(e.target.files || [])
        if (files.length) void handleFilesSelected(files)
        e.target.value = ''
      }} />
  )

  const mobileEntry = <>
    <Button size="sm" variant="outline" onClick={openMobile}
      disabled={creatingMobile || isMutatingStructure || submitting || !(submission ? workDate : draftDate)}>
      手机扫码传图
    </Button>
    {mobile && <MobileUploadModal session={mobile} submissionNo={submission?.submission_no}
      onClose={() => {
        setMobile(null)
        if (location.state?.mobileQrSession) {
          navigate(location.pathname + location.search + location.hash, {
            replace: true, state: { ...location.state, mobileQrSession: null },
          })
        }
      }} regenerate={openMobile} />}
  </>

  // ===== State A: Finance home =====
  if (!submissionId && !submission) {
    return (
      <FinanceHomeSummary key={user?.id} chooseImage={() => fileInputRef.current?.click()}
        disabled={uploading || creatingMobile || !draftDate}>
        <section className="wl-panel space-y-4">
          <h1 className="wl-section-title">新建工单</h1>
          <div className="flex flex-wrap gap-3">
            <label className="grid max-w-full gap-1.5 text-slate-700">
              记账日期
              <input id="draft-date" type="date" required value={draftDate} disabled={uploading || creatingMobile}
                onChange={e => setDraftDate(e.target.value)}
                className="h-9 w-44 max-w-full rounded-md border border-slate-300 px-2.5 tabular-nums" />
            </label>
            <label className="grid w-80 max-w-full gap-1.5 text-slate-700">
              批次备注（选填）
              <input id="draft-remark" type="text" value={draftRemark} disabled={uploading}
                onChange={e => setDraftRemark(e.target.value)} placeholder="车间、班次或特殊说明"
                className="h-9 min-w-0 rounded-md border border-slate-300 px-2.5" />
            </label>
          </div>
          {uploadAlert}
          {filePicker}
          <button
            type="button"
            disabled={uploading || creatingMobile || !draftDate}
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault()
              if (!e.currentTarget.disabled) setIsDragging(true)
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault()
              setIsDragging(false)
              if (e.currentTarget.disabled) return
              const files = Array.from(e.dataTransfer.files)
              if (files.length > 0) void handleFilesSelected(files)
            }}
            className={`group flex w-full cursor-pointer flex-col items-center gap-3 rounded-md border border-dashed px-4 py-9 transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-60 [&>*]:pointer-events-none ${
              isDragging ? 'border-wl-primary bg-wl-soft' : 'border-slate-300 bg-slate-50 hover:border-wl-primary hover:bg-wl-soft'
            }`}
          >
            <span className="inline-flex min-h-9 items-center gap-2 rounded-md bg-wl-primary px-4 font-medium text-white transition-colors group-hover:bg-wl-strong group-active:bg-blue-900">
              <UploadCloud className="size-5" aria-hidden />
              {uploading ? '正在上传…' : !draftDate ? '请先选择记账日期' : uploadAlert ? '重新选图重试' : '选择工单图片'}
            </span>
            <span className="text-slate-700">也可拖入图片，或粘贴截图（Ctrl/⌘ + V）</span>
            <span className="wl-caption text-slate-500">JPG / PNG / WEBP / HEIC / HEIF · 单张最多 15 MB · 可多选</span>
          </button>
          <div className="flex flex-wrap items-center justify-between gap-2 [&>button]:h-9">
            {mobileEntry}
            {creatingMobile && <span role="status">正在生成二维码…</span>}
            {user?.is_mock_mode && <span className="wl-caption text-wl-warning">体验模式：识别结果为模拟数据</span>}
          </div>
        </section>
      </FinanceHomeSummary>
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
  const tasks = latestRejectAnnotations.map((ann, index) => {
    const before = returnedBaseline && annotationValue(ann, returnedBaseline.images, returnedBaseline.records)
    const after = annotationValue(ann, images, records)
    const changed = before != null && after != null && before !== after
    const key = JSON.stringify([submission.reviewed_at, ann, after])
    return { ann, changed, key, checked: checkedNotes[index] === key, comparison: before != null && after != null ? `原 ${before} → 现 ${after}` : '请人工核对' }
  })
  const progress = `退回清单 · 已改 ${tasks.filter(task => task.changed).length} 项 · 本次已核对 ${tasks.filter(task => task.checked).length} / ${tasks.length}`

  return (
    <NarrowScreenGuard backLabel="返回我的提交" onBack={() => void handleNavigateBack()}>
      <div className="flex h-[calc(100vh-var(--shell-height,56px))] w-full flex-col overflow-hidden"
        onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
        onDrop={e => {
          if (!e.dataTransfer.files.length) return
          e.preventDefault()
          if (isEditable) void handleFilesSelected(Array.from(e.dataTransfer.files))
        }}>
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
            {queueIndex >= 0 && isEditable && (
              <nav aria-label="财务待办" className="flex shrink-0 items-center text-xs tabular-nums">
                <button className="px-2 text-lg disabled:opacity-30" aria-label="上一单" disabled={queueIndex === 0 || isMutatingStructure || submitting} onClick={() => void openQueued(queueIds[queueIndex - 1])}>‹</button>
                待办 {queueIndex + 1} / {queueIds.length}
                <button className="px-2 text-lg disabled:opacity-30" aria-label="下一单" disabled={queueIndex === queueIds.length - 1 || isMutatingStructure || submitting} onClick={() => void openQueued(queueIds[queueIndex + 1])}>›</button>
              </nav>
            )}

            {isEditable ? (
              <>
                <input
                  type="date"
                  value={workDate}
                  disabled={isMutatingStructure}
                  onChange={(e) => {
                    if (isMutatingStructureRef.current) return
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
                  disabled={isMutatingStructure}
                  onChange={(e) => {
                    if (isMutatingStructureRef.current) return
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
                  disabled={history.past.length === 0 || isMutatingStructure}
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
                  disabled={history.future.length === 0 || isMutatingStructure}
                  aria-label="重做"
                  title="重做 (Ctrl/⌘ + Shift + Z / Ctrl + Y)"
                  className="max-xl:px-2"
                >
                  <Redo2 className="h-3.5 w-3.5" />
                  <span className="hidden xl:inline">重做</span>
                </Button>
              </div>
            )}
            {isEditable && <>
              {filePicker}
              <Button size="sm" variant="outline" disabled={isMutatingStructure} onClick={() => fileInputRef.current?.click()}>
                添加原图{mockLabel}
              </Button>
              {mobileEntry}
            </>}
            <ShortcutHelp />
            {isEditable ? (
              <>
                <span role="status" className="max-w-36 text-xs text-slate-600 tabular-nums">
                  {saving ? '正在保存…' : saveState === 'error' ? (
                    <button type="button" disabled={isMutatingStructure} onClick={() => void saveNow(false)}
                      className="cursor-pointer font-medium text-rose-700 underline">保存失败 · 重试</button>
                  ) : isDirty ? (
                    <span className="text-amber-800">尚未保存，请勿关闭页面</span>
                  ) : `已保存 ${lastSavedAt ? formatTimeHM(lastSavedAt) : formatDateTime(submission.updated_at).slice(-5)}`}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void saveNow(false)}
                  disabled={saveState === 'saving' || isMutatingStructure}
                >
                  暂存草稿
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void handleClickSubmit()}
                  disabled={isMutatingStructure || hasPendingOcr || submitting || saving}
                >
                  {submission.status === 'rejected' ? '修改重提' : '提交审核'}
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
                <Button variant="outline" size="sm" onClick={() => navigate('/finance/workbench', { state: location.state })}>
                  新建上传{mockLabel}
                </Button>
              </>
            )}
          </div>
        </div>

        {isEditable && <CheckGuide records={displayedRecords} hasIssues={navigationIssues.length > 0} />}
        {uploadAlert}
        {submission.rule_change_notice?.trim() && (
          <div role="status" className="shrink-0 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
            {displaySystemText(submission.rule_change_notice)}
          </div>
        )}
        {/* HTTP 409 optimistic lock conflict banner */}
        {conflictError && (
          <div className="flex max-h-[45vh] shrink-0 flex-wrap items-center justify-between gap-3 overflow-y-auto border-b border-rose-300 bg-rose-50 px-4 py-2.5 text-xs text-rose-900">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
              <div className="leading-relaxed">
                <strong role="alert">这张工单已被其他人修改 · </strong>
                <button type="button" className="font-semibold underline" disabled={resolvingConflict}
                  aria-expanded={!!conflictLatest && showDifferences}
                  onClick={() => conflictLatest ? setShowDifferences(v => !v) : void handleReloadLatestAfterConflict(true)}>
                  {showDifferences && conflictLatest ? '收起差异' : '查看差异'}
                </button>
                <span className="ml-2">{conflictError}</span>
                {(reloadOnly || merge?.blockedReason) && <p className="font-semibold">{merge?.blockedReason ?? '存在未确认身份的新增行，为防止重复计薪，请先加载最新版本核对后再编辑'}</p>}
                {conflictLatest && !latestEditable && <p>单据已不可编辑，请加载最新版本。</p>}
                {isDirty && <p>本地修改已保留，请勿刷新。{!reloadOnly && !merge?.blockedReason && latestEditable && '查看差异并合并可保留修改。'}重新加载将放弃未保存内容。</p>}
                {showDifferences && conflictLatest && <p className="wrap-anywhere">{conflictPreview({ workDate, remark, images, records }, conflictLatest)}</p>}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void handleReloadLatestAfterConflict()}
                disabled={resolvingConflict || saveState === 'saving' || isMutatingStructure}
              >
                重新加载最新版本
              </Button>
              {isDirty && showDifferences && !reloadOnly && merge?.merged && latestEditable && (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void handleOverwriteRetryAfterConflict(applyConflictResolutions(merge, choices))}
                  loading={resolvingConflict}
                  disabled={saveState === 'saving' || isMutatingStructure || merge.conflicts.some(c => !choices[c.key])}
                >
                  {merge.canAutoMerge ? '自动合并两边修改并保存' : '按选择合并并保存'}
                </Button>
              )}
            </div>
            {isDirty && showDifferences && !reloadOnly && latestEditable && merge?.conflicts.map(c => (
              <fieldset key={c.key} disabled={resolvingConflict} className="min-w-0 basis-full border-t border-rose-200 pt-1">
                <legend className="font-semibold">{c.recordId != null ? `明细 #${c.recordId}` : c.imageId != null ? `原图 #${c.imageId}` : '单据'} · {c.label}</legend>
                <div className="grid gap-2 wrap-anywhere sm:grid-cols-3">
                  <div>原值：{conflictValue(c.baseValue)}</div>
                  {(['local', 'server'] as const).map(side => {
                    const value = side === 'local' ? c.localValue : c.serverValue
                    return <div key={side}>
                      <label className="cursor-pointer font-medium">
                        <input type="radio" name={c.key} checked={choices[c.key] === side}
                          onChange={() => setChoices(prev => ({ ...prev, [c.key]: side }))} />
                        {side === 'local' ? ' 用我的' : ' 用最新'}：
                      </label>
                      {c.field === 'row' && value == null ? '删除此行' : conflictValue(value)}
                    </div>
                  })}
                </div>
              </fieldset>
            ))}
          </div>
        )}

        {/* Rejection banner */}
        {submission.status === 'rejected' && (
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-800">
            <div className="flex items-start gap-2 min-w-0 flex-1">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
              <div className="min-w-0 flex-1">
                <div className={rejectionCollapsed ? 'truncate' : 'leading-relaxed'}>
                  {tasks.length > 0 && <strong className="mr-3">{progress}</strong>}
                  <span className="font-semibold">退回原因：</span>
                  <span>{submission.review_comment || '管理员退回了此单据，请核对后重新提交'}</span>
                  {submission.reviewer_name && (
                    <span className="ml-2 text-rose-600/80 tabular-nums">
                      （{submission.reviewer_name} · {formatDateTime(submission.reviewed_at)}）
                    </span>
                  )}
                </div>
                {!rejectionCollapsed && <p>请逐项核对修改后重新提交。{tasks.length > 0 && '点击批注定位，勾选仅记录本次核对，不替代异常确认。'}</p>}
                {!rejectionCollapsed && latestRejectAnnotations.length > 0 && (
                  <div className="mt-1.5 flex max-h-28 flex-wrap gap-1.5 overflow-auto">
                    {tasks.map(({ ann, changed, comparison, key, checked }, idx) => {
                      const prefix = formatAnnotationPrefix(ann, images, records)
                      return (
                        <div key={idx} className="flex max-w-full items-center gap-1">
                        {isEditable && <input type="checkbox" checked={checked} aria-label={`已核对：${ann.message}`}
                          onChange={() => setCheckedNotes(prev => ({ ...prev, [idx]: checked ? '' : key }))} />}
                        <button
                          type="button"
                          onClick={() => handleFocusAnnotation(ann)}
                          title={`${ann.message} · ${comparison}`}
                          className="inline-flex max-w-full items-center gap-1 rounded-md border border-rose-300 bg-white/80 px-2 py-0.5 text-left text-[11px] text-rose-800 transition-colors hover:bg-rose-100 cursor-pointer"
                        >
                          {prefix && <span className="shrink-0 font-medium text-rose-700">{prefix}：</span>}
                          <span className="truncate">{ann.message}</span>
                          {changed && <span className="truncate font-medium text-emerald-700">✓ {comparison}</span>}
                        </button>
                        </div>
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
            <span className="font-semibold">已审核通过</span>
            <span className="text-emerald-700/90 tabular-nums">
              审核人：{submission.reviewer_name || EMPTY} · {formatDateTime(submission.reviewed_at)}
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
          <ReviewTimeline events={reviewEvents} images={images} records={records}
            onFocusAnnotation={handleFocusAnnotation} onClose={() => setTimelineOpen(false)} />
        )}

        {/* Main SplitPane */}
        <SplitPane
          defaultRatio={45}
          storageKey="worklog_split_finance"
          minLeftPx={340}
          minRightPx={660}
          left={
            <ImageViewer
              ref={viewerRef}
              activeRecordId={selectedRecordId}
              activeCellColIndex={activeCellColIndex}
              spotlightAutoZoomSeq={spotlightAutoZoomSeq}
              onSelectRecordByImageClick={recordId => {
                setSelectedRecordId(recordId)
                setActiveCellColIndex(null)
                setFocusedSheetField(null)
                if (!displayedRecords.some(row => row.id === recordId)) {
                  setOnlyIssues(false)
                  setReadonlyFilter('all')
                }
                setFocusTarget({ recordId, seq: Date.now() })
              }}
              activeRowAnchor={activeRow ? { staffCode: activeRow.staff_code, staffName: activeRow.staff_name, quantity: activeRow.quantity } : null}
              onAppendFiles={isReadOnly ? undefined : handleFilesSelected}
              images={images}
              activeImageId={activeImage?.id ?? null}
              flashSeq={flashSeq}
              onSelectImage={(imgId) => {
                setActiveImageId(imgId)
                setSelectedRecordId(null)
                setActiveCellColIndex(null)
                setFocusTarget(null)
                setFocusedSheetField(null)
              }}
              records={records}
              editable={isEditable}
              disabled={isMutatingStructure}
              onDeleteImage={handleDeleteImage}
              onReprocessImage={handleReprocessImage}
              onReprocessWithRotate={isEditable && activeImage ? angle => {
                if (angle === 0 || angle === 90 || angle === 180 || angle === 270) return handleReprocessImage(activeImage.id, angle)
              } : undefined}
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
                readOnly={!isEditable || isMutatingStructure}
                onlyIssues={onlyIssues}
                onToggleOnlyIssues={() => setOnlyIssues((v) => !v)}
                issueCount={navigationIssues.length}
                activeIssueIndex={activeIssueIndex}
                onPrevIssue={handlePrevIssue}
                onNextIssue={handleNextIssue}
                displayedRecords={displayedRecords}
                images={images}
                onVerifyDisplayed={handleVerifyDisplayed}
                disabledReason={isDirty || saving ? '有未保存修改，等待自动保存校验后可批量核对' : undefined}
                priceNoticeSlot={<PriceLibraryNotice recordIssues={validation.record_issues} records={records}
                  readOnly={isReadOnly} hasUnsavedChanges={isDirty || saving} onApplyStandardPrice={handleApplyStandardPrice} />}
                adminFilter={readonlyFilter}
                onAdminFilterChange={setReadonlyFilter}
                editedCount={readonlyCounts.edited}
                adminIssueCount={readonlyCounts.issues}
              />

              {isEditable && activeImage?.ocr_status === 'failed' && (
                <section className="max-h-44 shrink-0 space-y-1.5 overflow-auto bg-amber-50 px-3 py-2 text-xs text-amber-950">
                  <p className="wrap-anywhere"><strong>识别失败：</strong>{activeImage.ocr_error?.trim() || '未获取到失败原因，请检查图片方向和清晰度。'}</p>
                  <p>当前图未生成识别明细，需处理后才能提交。请对照原图选择：</p>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" disabled={isMutatingStructure} onClick={() => void handleReprocessImage(activeImage.id, 90)}>顺时针旋转 90° 后重试</Button>
                    <Button size="sm" disabled={isMutatingStructure} onClick={() => void handleReprocessImage(activeImage.id)}>直接重新识别</Button>
                    <Button size="sm" variant="outline" disabled={isMutatingStructure} onClick={() => void changeImage(activeImage.id, 'manual')}>保留原图转为手工录入</Button>
                  </div>
                </section>
              )}
              {showSheetHeader && activeImage && (
                <SheetHeaderCard
                  image={activeImage}
                  readOnly={!isEditable || isMutatingStructure}
                  focusedField={focusedSheetField}
                  onChangeHeader={handleChangeHeader}
                  records={records.filter(row => row.image_id === activeImage.id)}
                  onSyncMainPrice={(price, options) => {
                    const ids = recordsRef.current.filter(row => row.image_id === activeImage.id && row.process_type === 'main' &&
                      !(options?.skipManuallyEdited && (row.ocr_snapshot ? isCellChanged(row, 'unit_price') : row.unit_price != null)))
                    applyPrice(ids.map(row => row.id), price, activeImage.id)
                  }}
                  onToggleResolveFlag={handleToggleSheetFlag}
                />
              )}

              <RecordTable
                employees={employees}
                viewMode={viewMode}
                onViewModeChange={setViewMode}
                allBatchRecords={records}
                pinnedRecordIds={pinnedRecordIds}
                onInsertRecord={(id, position) => handleAddRecord('main', id, position)}
                onDuplicateRecord={id => handleAddRecord('main', id, 'duplicate')}
                onImageCommand={command => {
                  const viewer = viewerRef.current
                  if (!viewer) return
                  if (command === 'rotate') viewer.rotateCw()
                  else if (command === 'peekOrigStart' || command === 'peekOrigEnd') viewer.setPeekOrig(command === 'peekOrigStart')
                  else viewer[command]()
                }}
                mode={isEditable && !isMutatingStructure ? 'edit' : 'readonly'}
                images={images}
                activeImageId={activeImage?.id ?? null}
                scope={scope}
                records={displayedRecords}
                onlyIssues={isEditable ? onlyIssues : false}
                focusTarget={focusTarget}
                onFocusTargetConsumed={() => setFocusTarget(null)}
                selectedRecordId={selectedRecordId}
                onRowFocus={handleRowFocus}
                disabled={isMutatingStructure}
                lowConfidenceThreshold={submission.validation.thresholds.ocr_low_confidence}
                timedOutImageIds={timedOutImageIds}
                reprocessingImageId={reprocessingImageId}
                onSelectImage={(imgId) => {
                  setActiveImageId(imgId)
                  setFocusedSheetField(null)
                }}
                onUpdateRecord={handleUpdateRecord}
                onApplyPriceCandidate={(id, price) => handleUpdateRecord(id, { unit_price: price })}
                onOpenDuplicateSubmission={id => window.open('/finance/workbench/' + id, '_blank', 'noopener')}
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
          open={!!reprocessConfirm}
          intent="danger"
          title="确认重新识别？"
          onClose={() => setReprocessConfirm(null)}
          footer={<>
            <Button variant="outline" data-autofocus onClick={() => setReprocessConfirm(null)}>取消</Button>
            <Button variant="danger-outline" onClick={() => reprocessConfirm && void handleReprocessImage(reprocessConfirm.imageId, reprocessConfirm.extraRotateCw, true)}>确认重新识别</Button>
          </>}
        >
          将{reprocessConfirm?.extraRotateCw != null && `按顺时针旋转 ${reprocessConfirm.extraRotateCw}° 的方向`}重新识别并替换当前图片的 {reprocessConfirm?.total} 条记录。检测到 {reprocessConfirm?.manual} 项人工改动（含新增、每日数量、表头及备注，按明细行和表头计）。此操作不可撤销。
        </Modal>

        <Modal
          open={submitModalOpen}
          onClose={() => !submitting && setSubmitModalOpen(false)}
          title={submission.status === 'rejected' ? '确认修改重提' : '确认提交审核'}
          footer={
            <>
              <Button variant="outline" onClick={() => setSubmitModalOpen(false)} disabled={submitting}>
                返回检查
              </Button>
              <Button variant="outline" onClick={() => void handleConfirmSubmit(false)} disabled={submitting}>
                仅提交留在当前页
              </Button>
              <Button variant="primary" data-autofocus onClick={() => void handleConfirmSubmit(true)} loading={submitting}>
                提交并处理下一单 →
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

          {submission.status === 'rejected' && (
            <div className="mt-3 space-y-2 text-xs">
              {tasks.length > 0 && <strong>{progress}</strong>}
              <ul className="max-h-40 space-y-1 overflow-auto wrap-anywhere">
                {tasks.map(({ ann, changed, comparison }, i) => (
                  <li key={i}>{formatAnnotationPrefix(ann, images, records)} {ann.message} · {' '}
                    <span className={changed ? 'text-emerald-700' : 'text-amber-800'}>{changed && '✓ '}{comparison}</span>
                  </li>
                ))}
              </ul>
              <label className="block">重提说明（选填，追加到批次备注）
                <input className="mt-1 w-full rounded border border-slate-300 p-2" value={resubmitNote} disabled={submitting} onChange={e => setResubmitNote(e.target.value)} />
              </label>
            </div>
          )}
          <p className="mt-3 text-xs text-slate-500">
            提交后在审核完成前不能修改。
          </p>
        </Modal>
      </div>
    </NarrowScreenGuard>
  )
}

function CheckGuide({ records, hasIssues }: { records: WorkRecord[]; hasIssues: boolean }) {
  const { mode, step, loading, loadFailed, skipped, replaying, stopReplay, hasSeenHint, markHintSeen } = useGuide()
  const [collapsed, setCollapsed] = useState(false)
  if (loading || loadFailed || (mode === 'hidden' && (skipped || step !== 'completed'))) return null
  if (mode === 'device_notice' || mode === 'collapsed') return <div className="shrink-0 bg-wl-soft px-4"><GuidePrompt /></div>
  const guide = mode === 'full' && (step === 'uploaded' || replaying)
  const red = !hasSeenHint('red-price') && records.some(row => row.daily_cells.some(cell => cell.is_red_ink) || row.ocr_evidence?.price_source === 'red_ink')
  const shortcut = hasIssues && !hasSeenHint('next-issue')
  if (!guide && !red && !shortcut) return null
  const folded = guide && collapsed && !replaying && !red && !shortcut
  return <div className="flex shrink-0 items-center gap-3 bg-wl-soft px-4 text-xs text-slate-800">
    <span>{folded ? '核对引导' : <>
      {red && '红字单价不计入产量，仅作参考。'}
      {guide && '先处理红字错误与待确认提醒，'}
      {(guide || shortcut) && '按 Alt + ↓ 定位下一处问题。'}
      {guide && '核对后点右上角「提交审核」。'}
    </>}</span>
    <button type="button" className="min-h-8 shrink-0 text-wl-strong hover:underline" onClick={() => {
      if (replaying) return stopReplay()
      if (!folded && red) markHintSeen('red-price')
      if (!folded && shortcut) markHintSeen('next-issue')
      if (guide) setCollapsed(!folded)
    }}>{replaying ? '关闭回看' : folded ? '展开' : guide ? '收起' : '知道了'}</button>
  </div>
}

function FinanceHomeSummary({ children, chooseImage, disabled }: {
  children: React.ReactNode; chooseImage: () => void; disabled: boolean
}) {
  const { mode, step, replaying, stopReplay, skipGuide, hasSeenHint, markHintSeen } = useGuide()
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

  const loading = !summary && !loadFailed
  const hasTasks = !!summary && summary.rejected_count + summary.draft_count + summary.pending_review_count > 0
  const empty = summary && !hasTasks && !summary.recent.length && !summary.month.approved_count
  const full = mode === 'full'
  const closeGuide = <button type="button" className="min-h-8 shrink-0 text-slate-600 hover:underline"
    onClick={replaying ? stopReplay : skipGuide}>{replaying ? '关闭回看' : '跳过引导'}</button>
  const photoHint = (step === 'new' || step === 'started') && !hasSeenHint('upload') && (
    <span className="text-xs text-slate-600">一次拍一张 · 四角留白 · 日期清晰 · 避开反光{' '}
      <button type="button" className="min-h-8 text-wl-strong hover:underline" onClick={() => markHintSeen('upload')}>知道了</button>
    </span>
  )

  return (
    <PageFrame variant="form">
      <div className={empty && !full ? 'mx-auto max-w-3xl' : 'grid grid-cols-1 items-start gap-5 xl:grid-cols-12'}>
        <div className="min-w-0 xl:col-span-7">
          {summary && summary.rejected_count > 0 && (
            <a href="#finance-rejected" className="mb-3 flex min-h-9 items-center rounded-md bg-rose-50 px-3 font-medium text-wl-danger hover:underline xl:hidden">
              有 {formatNumber(summary.rejected_count)} 单已退回待修改 · 立即处理 ↓
            </a>
          )}
          {full && !empty && !loading && <div className="mb-3 flex flex-wrap items-center gap-x-3 rounded-md bg-wl-soft px-3 py-1">
            <span>{step === 'uploaded' && hasTasks ? '继续处理未完工单，核对识别结果后提交审核。' : '选图上传 → 核对识别结果 → 提交审核'}</span>
            {photoHint}
            {closeGuide}
          </div>}
          <GuidePrompt />
          {children}
        </div>
        {empty ? full && (
          <aside className="wl-panel space-y-4 xl:col-span-5">
            <div className="flex items-center justify-between gap-2"><h2 className="wl-section-title">第一张工单</h2>{closeGuide}</div>
            <ol className="list-decimal space-y-4 pl-5">
              <li className="space-y-2"><strong>选图上传</strong><p>确认记账日期，再选择图片。</p>
                <Button variant="outline" disabled={disabled} onClick={chooseImage}>选择工单图片</Button>
                {photoHint && <div>{photoHint}</div>}
              </li>
              <li><strong>核对识别结果</strong><p>对照原图检查工号、数量和单价。</p></li>
              <li><strong>提交审核</strong><p>处理异常，确认无误后提交。</p></li>
            </ol>
          </aside>
        ) : (
          <aside className="wl-panel min-w-0 xl:col-span-5" aria-label="工单汇总" aria-busy={loading}>
            {loading && (
              <div role="status" className="space-y-4 motion-safe:animate-pulse">
                <span className="sr-only">正在加载工单汇总…</span>
                <div className="h-6 w-24 rounded bg-slate-200" />
                {[1, 2, 3].map(row => (
                  <div key={row} className="space-y-2 border-t border-slate-100 pt-4">
                    <div className="h-4 w-2/3 rounded bg-slate-200" />
                    <div className="h-3 w-1/2 rounded bg-slate-100" />
                  </div>
                ))}
              </div>
            )}
            {loadFailed && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-wl-danger">工单汇总加载失败，仍可新建工单。</span>
                <Button variant="outline" onClick={loadSummary}>重试</Button>
              </div>
            )}
            {summary && <FinanceHomeRecords summary={summary} hasTasks={hasTasks} />}
          </aside>
        )}
      </div>
    </PageFrame>
  )
}

function FinanceHomeRecords({ summary, hasTasks }: { summary: FinanceSummaryOut; hasTasks: boolean }) {
  const { month } = summary
  const [year, monthNumber] = month.month.split('-').map(Number)
  const lastDay = new Date(year, monthNumber, 0).getDate()
  const unexportedLabel = `待导出 ${formatNumber(month.unexported_count)} 单`
  const taskGroups = [
    { status: 'rejected', label: '已退回', items: summary.rejected, count: summary.rejected_count },
    { status: 'draft', label: '未完草稿', items: summary.drafts, count: summary.draft_count },
    { status: 'pending_review', label: '等待审核', items: summary.pending, count: summary.pending_review_count },
  ] as const
  return (
    <div className="divide-y divide-wl-border">
      {hasTasks && <h2 className="wl-section-title pb-3">继续处理</h2>}
      {taskGroups.map(({ status, label, items, count }) => {
        if (!count) return null
        const rejected = status === 'rejected'
        const pending = status === 'pending_review'
        return (
          <section key={status} id={`finance-${status}`} tabIndex={-1} className="scroll-mt-24 py-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className={rejected ? 'font-semibold text-wl-danger' : pending ? 'text-slate-500' : 'font-semibold'}>{label}</h3>
              {count > 5 && (
                <Link to={`/finance/submissions?status=${status}`} aria-label={`查看全部${label}，共 ${count} 单`}
                  className="text-wl-strong hover:underline">全部 {formatNumber(count)} 单 →</Link>
              )}
            </div>
            {items.slice(0, 5).map(item => {
              const reason = item.review_comment_summary?.trim() || item.review_comment?.trim().split(/\r?\n/, 1)[0]
              return (
                <Link key={item.id} to={`/finance/workbench/${item.id}`}
                  className="-mx-2 flex min-h-12 items-center justify-between gap-3 rounded-md px-2 py-2 transition-colors hover:bg-slate-50">
                  <div className="min-w-0 space-y-1">
                    <p className={`truncate ${pending ? 'text-slate-600' : 'font-medium'}`} title={item.submission_no}>
                      {item.remark.trim() || item.submission_no}
                    </p>
                    {rejected && <p className="line-clamp-2 wrap-anywhere text-wl-danger" title={item.review_comment || undefined}>退回原因：{reason || EMPTY}</p>}
                    {!pending && <p className="wl-caption text-slate-500 tabular-nums">
                      {rejected ? `退回时间 ${formatDateTime(item.reviewed_at)}` :
                        `${formatNumber(item.image_count)} 张图 · ${formatNumber(item.record_count)} 条明细 · 上次编辑 ${formatDateTime(item.updated_at)}`}
                    </p>}
                  </div>
                  {pending ? (
                    <span className="wl-caption shrink-0 text-slate-500">已等待 {formatWait(hoursSince(item.submitted_at))}</span>
                  ) : (
                    <span className={`inline-flex h-9 shrink-0 items-center rounded-md border px-3 font-medium ${rejected ? 'border-rose-200 text-wl-danger' : 'border-slate-300 text-slate-700'}`}>
                      {rejected ? '修改重提' : '继续'}
                    </span>
                  )}
                </Link>
              )
            })}
          </section>
        )
      })}

      <section className={hasTasks ? 'pt-4' : ''}>
        <h2 className="wl-section-title">本月汇总</h2>
        <div className="my-2 flex flex-wrap items-center justify-between gap-2">
          <span>已通过 {formatNumber(month.approved_count)} 单</span>
          <div className="ml-auto text-right">
            <p className="wl-caption text-slate-500">工资合计</p>
            <p className="wl-amount wrap-anywhere">{formatMoney(month.approved_amount)}</p>
          </div>
        </div>
        <div className="flex flex-wrap justify-between gap-2 pb-2 text-slate-600">
          {month.unexported_count > 0 ? (
            <Link to={`/finance/submissions?status=approved&exported=false&date_from=${month.month}-01&date_to=${month.month}-${lastDay}`} className="text-blue-600 hover:underline">
              {unexportedLabel}
            </Link>
          ) : (
            <span>{unexportedLabel}</span>
          )}
          <Link to="/finance/submissions" className="text-wl-strong hover:underline">查看全部提交 →</Link>
        </div>
      </section>
      {!hasTasks && summary.recent.length > 0 && (
        <section className="mt-2 pt-4">
          <h2 className="wl-section-title mb-2">最近记录</h2>
          {summary.recent.slice(0, 3).map(item => (
            <Link key={item.id} to={`/finance/workbench/${item.id}`}
              className="-mx-2 flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-slate-50">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium" title={item.submission_no}>{item.remark.trim() || item.submission_no}</p>
                <p className="wl-caption text-slate-500">记账日期 {formatWorkDate(item.work_date, 'full')}</p>
              </div>
              <Badge tone={STATUS_META[item.status].tone}>{STATUS_META[item.status].label}</Badge>
              <span className="text-right font-medium tabular-nums">{formatMoney(item.total_amount)}</span>
            </Link>
          ))}
        </section>
      )}
    </div>
  )
}
