import {
  Fragment,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import type {
  DailyCell,
  DateColumnHeader,
  FlagItem,
  OCRSnapshot,
  ProcessType,
  SubmissionImage,
  WorkRecord,
} from '../../api/types'
import { computePreviewAmount, isCellChanged } from '../../api/validation'
import { EMPTY, formatMoney, formatNumber, formatPercent, formatUnitPrice } from '../../utils/format'
import { isDialogOpen } from '../../utils/keyboard'
import { Badge, type BadgeTone } from '../ui/Badge'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'
import { NotePopover } from './NotePopover'
import type { ViewScope } from './ValidationBar'

export type FocusField =
  | 'staff_code'
  | 'staff_name'
  | 'product_spec'
  | 'quantity'
  | 'unit_price'
  | 'daily_cells'

export interface FocusTarget {
  recordId: number
  field?: FocusField
  seq: number
}

export interface RecordTableProps {
  mode: 'edit' | 'readonly'
  images: SubmissionImage[]
  activeImageId: number | null
  scope: ViewScope
  records: WorkRecord[]
  onlyIssues?: boolean
  focusTarget?: FocusTarget | null
  selectedRecordId?: number | null
  onRowFocus?: (recordId: number, imageId: number | null) => void
  disabled?: boolean
  lowConfidenceThreshold?: number
  timedOutImageIds?: Set<number> | number[]
  reprocessingImageId?: number | null
  onSelectImage: (imageId: number) => void
  onUpdateRecord?: (recordId: number, patch: Partial<WorkRecord>) => void
  onUpdateDailyCell?: (recordId: number, colIndex: number, value: number | null) => void
  onToggleResolveFlag?: (recordId: number, flagCode: string) => void
  onRevertRecord?: (recordId: number) => void
  onDeleteRecord?: (recordId: number) => void
  onAddRecord?: (processType?: ProcessType) => void
  onDeleteFailedImage?: (imageId: number) => void
  onReprocessImage?: (imageId: number) => void
}

const PROCESS_ORDER: ProcessType[] = ['main', 'chemao', 'chengmao']

const PROCESS_META: Record<ProcessType, { label: string; shortLabel: string; badgeClass: string }> = {
  main: {
    label: '主加工 · 上表',
    shortLabel: '主加工',
    badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
  },
  chemao: {
    label: '车毛 · 底部',
    shortLabel: '车毛',
    badgeClass: 'bg-slate-50 text-slate-700 border-slate-200',
  },
  chengmao: {
    label: '称毛 · 底部',
    shortLabel: '称毛',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-300',
  },
}

const FLAG_LABELS: Record<string, string> = {
  PRICE_CONFLICT: '与工价库不同',
  ALTERED_HANDWRITING: '字迹涂改',
  ROW_SUM_MISMATCH: '日格与合计不符',
  UNKNOWN_EMP_ID: '未知工号',
  MISSING_ROW_TOTAL: '合计缺失',
  LOW_CONFIDENCE: '低置信度',
  RATE_NOT_IN_MASTER: '工价库未匹配',
  DUPLICATE_ENTRY: '疑似重复录入',
  MISSING_STAFF_CODE: '缺少工号',
  INVALID_QUANTITY: '数量异常',
  INVALID_PRICE: '单价异常',
  INVALID_EMP_LABEL: '工号异常',
  INVALID_UNIT_PRICE: '单价异常',
  MISSING_QUANTITY: '缺少数量',
  MISSING_UNIT_PRICE: '缺少单价',
  PRICE_INFERRED_BY_PROCESS: '工序单价',
  SUSPICIOUS_PRICE: '可疑单价',
}

function hasUnresolvedIssue(record: WorkRecord): boolean {
  return (record.flags || []).some(
    (f) => !f.resolved && (f.severity === 'error' || f.severity === 'warning'),
  )
}

function effectiveAmount(record: WorkRecord): number | null {
  const preview = computePreviewAmount(record.quantity, record.unit_price)
  if (preview !== null) return preview
  return record.amount ?? null
}

function parseSuggestedNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val)
    if (Number.isFinite(n)) return n
  }
  return null
}

interface StatusItem {
  label: string
  tone: BadgeTone
  flag?: FlagItem
}

function getRecordStatus(record: WorkRecord, lowConfidenceThreshold: number) {
  const errors: StatusItem[] = []
  const warnings: StatusItem[] = []
  const notes: StatusItem[] = []
  const details: StatusItem[] = []
  const flags = record.flags || []
  const confidenceLabel = `低置信 ${formatPercent(record.confidence)}`
  for (const flag of flags) {
    const label = flag.code === 'LOW_CONFIDENCE' && record.confidence != null
      ? confidenceLabel
      : FLAG_LABELS[flag.code] || { error: '错误', warning: '待确认', info: '提醒' }[flag.severity]
    if (flag.resolved) details.push({ label, tone: 'emerald', flag })
    else if (flag.severity === 'error') errors.push({ label, tone: 'rose', flag })
    else if (flag.severity === 'warning') warnings.push({ label, tone: 'amber', flag })
    else if (flag.severity === 'info' && flag.code === 'PRICE_CONFLICT') {
      notes.push({ label, tone: 'slate', flag })
    } else details.push({ label, tone: 'blue', flag })
  }
  // During local edits the server may not have supplied a validation flag yet.
  if (
    record.confidence != null &&
    record.confidence < lowConfidenceThreshold &&
    !flags.some((flag) => flag.code === 'LOW_CONFIDENCE')
  ) {
    warnings.push({ label: confidenceLabel, tone: 'amber' })
  }
  const items = [...errors, ...warnings, ...notes]
  if (record.is_manually_edited) items.push({ label: '已改', tone: 'violet' })
  if (record.ocr_snapshot === null) items.push({ label: '新增', tone: 'violet' })
  return { items, details }
}

function RecordIssues({
  items,
  onToggleFlag,
  onApplyPrice,
}: {
  items: StatusItem[]
  onToggleFlag?: (code: string) => void
  onApplyPrice?: (price: number) => void
}) {
  if (!items.length) return null
  return (
    <div className="space-y-1.5 border-t border-slate-200 bg-white px-4 py-2.5">
      <h4 className="text-[11px] font-semibold text-slate-700">问题</h4>
      {items.map(({ flag, label, tone }, index) => {
        const price = flag?.code === 'PRICE_CONFLICT' && !flag.resolved
          ? parseSuggestedNumber(flag.suggested_value)
          : null
        const canApplyPrice = price !== null && !!onApplyPrice
        const canToggleFlag = flag?.severity === 'warning' && !!onToggleFlag
        return (
          <div key={`${flag?.code || label}-${index}`} className="flex items-start gap-2 text-[11px]">
            <Badge size="xs" tone={tone}>
              {flag?.resolved ? `${label} · 已确认` : label}
            </Badge>
            {flag && <span className="min-w-0 flex-1 wrap-anywhere text-slate-600">{flag.message}</span>}
            {(canApplyPrice || canToggleFlag) && (
              <div className="flex shrink-0 items-center gap-1">
                {canApplyPrice && (
                  <button
                    type="button"
                    onClick={() => onApplyPrice(price)}
                    className="cursor-pointer rounded-md bg-blue-600 px-1.5 py-0.5 font-medium text-white hover:bg-blue-700"
                  >
                    改用 {formatUnitPrice(price)}
                  </button>
                )}
                {canToggleFlag && (
                  <button
                    type="button"
                    onClick={() => onToggleFlag(flag.code)}
                    className={`cursor-pointer rounded-md px-1.5 py-0.5 font-medium ${
                      flag.resolved
                        ? 'bg-emerald-100 text-emerald-800 hover:bg-emerald-200'
                        : 'bg-amber-200/80 text-amber-950 hover:bg-amber-300'
                    }`}
                  >
                    {flag.resolved ? '撤销确认' : price !== null ? '保留图面' : '确认无误'}
                  </button>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function observeTableHead(head: HTMLTableSectionElement | null) {
  const container = head?.closest('table')?.parentElement
  if (!head || !container) return
  const measure = () => {
    container.style.setProperty('--thead-h', `${head.getBoundingClientRect().height}px`)
  }
  measure()
  const observer = new ResizeObserver(measure)
  observer.observe(head)
  return () => observer.disconnect()
}

function hasFieldError(flags: FlagItem[], fields: string[]): boolean {
  return flags.some((f) => !f.resolved && f.severity === 'error' && fields.includes(f.field))
}

function hasFieldWarning(flags: FlagItem[], fields: string[]): boolean {
  return flags.some((f) => !f.resolved && f.severity === 'warning' && fields.includes(f.field))
}

function snapshotValueText(snapshot: OCRSnapshot | null, field: keyof OCRSnapshot): string {
  if (!snapshot) return EMPTY
  const v = snapshot[field]
  if (v === null || v === undefined || v === '') return EMPTY
  if (field === 'unit_price') return formatUnitPrice(snapshot.unit_price)
  if (typeof v === 'number') return formatNumber(v)
  return String(v)
}

interface RecordCategoryMeta {
  key: string
  productLabel: string
  specDetail: string
  unitPrice: number | null
  unit: string
}

interface CategoryGroup extends RecordCategoryMeta {
  records: WorkRecord[]
  qtySum: number | null
  amtSum: number | null
}

interface ProcessGroup {
  processType: ProcessType
  records: WorkRecord[]
  categories: CategoryGroup[]
  qtySum: number | null
  amtSum: number | null
}

interface FrozenCategoryBucket extends RecordCategoryMeta {
  recordIds: number[]
}

function resolveProductLabel(
  rec: WorkRecord,
  img: SubmissionImage | null | undefined,
): string {
  const spec = (rec.product_spec || '').trim()
  if (spec) return spec
  if (rec.process_type === 'chemao') return '车毛'
  if (rec.process_type === 'chengmao') return '称毛'
  const norm = (img?.normalized_product || '').trim()
  if (norm) return norm
  return '主加工'
}

function resolveSpecDetail(img: SubmissionImage | null | undefined): string {
  if (!img) return ''
  return (
    (img.price_field_text_raw || '').trim() ||
    (img.product_name_raw || '').trim() ||
    (img.normalized_product || '').trim() ||
    ''
  )
}

function resolveRecordCategory(
  rec: WorkRecord,
  img: SubmissionImage | null | undefined,
): RecordCategoryMeta {
  const productLabel = resolveProductLabel(rec, img)
  const specDetail = resolveSpecDetail(img)
  const unitPrice =
    rec.unit_price !== null && Number.isFinite(rec.unit_price)
      ? Number(rec.unit_price.toFixed(4))
      : null
  const unit = (rec.unit || '').trim()
  const key = `${productLabel}\u0000${specDetail}\u0000${unitPrice === null ? 'null' : unitPrice.toFixed(4)}\u0000${unit}`
  return { key, productLabel, specDetail, unitPrice, unit }
}

function summarizeRecords(list: WorkRecord[]): { qtySum: number | null; amtSum: number | null } {
  let qtySum = 0
  let hasQty = false
  let amtSum = 0
  let hasAmt = false
  for (const rec of list) {
    if (rec.quantity !== null && Number.isFinite(rec.quantity)) {
      qtySum += rec.quantity
      hasQty = true
    }
    const amt = effectiveAmount(rec)
    if (amt !== null && Number.isFinite(amt)) {
      amtSum += amt
      hasAmt = true
    }
  }
  return {
    qtySum: hasQty ? Number(qtySum.toFixed(4)) : null,
    amtSum: hasAmt ? Number(amtSum.toFixed(2)) : null,
  }
}

interface DailyCellsDrawerProps {
  record: WorkRecord
  dateColumns: DateColumnHeader[]
  editable: boolean
  disabled?: boolean
  lowConfidenceThreshold: number
  onUpdateCell: (colIndex: number, value: number | null) => void
}

function DailyCellsDrawer({
  record,
  dateColumns,
  editable,
  disabled = false,
  lowConfidenceThreshold,
  onUpdateCell,
}: DailyCellsDrawerProps) {
  const cellByCol = useMemo(() => {
    const map = new Map<number, DailyCell>()
    for (const c of record.daily_cells || []) {
      map.set(c.col_index, c)
    }
    return map
  }, [record.daily_cells])

  const columns: { colIndex: number; header?: DateColumnHeader; cell?: DailyCell }[] = useMemo(() => {
    if (dateColumns.length > 0) {
      return dateColumns.map((h) => ({
        colIndex: h.col_index,
        header: h,
        cell: cellByCol.get(h.col_index),
      }))
    }
    if (record.daily_cells && record.daily_cells.length > 0) {
      return [...record.daily_cells]
        .sort((a, b) => a.col_index - b.col_index)
        .map((c) => ({ colIndex: c.col_index, cell: c }))
    }
    return Array.from({ length: 10 }, (_, idx) => ({ colIndex: idx }))
  }, [dateColumns, record.daily_cells, cellByCol])

  const dailySum = useMemo(() => {
    let sum = 0
    let hasAny = false
    for (const col of columns) {
      const cell = col.cell
      if (!cell || cell.is_red_ink) continue
      if (cell.value !== null && cell.value !== undefined && Number.isFinite(cell.value)) {
        sum += cell.value
        hasAny = true
      }
    }
    return hasAny ? Number(sum.toFixed(4)) : null
  }, [columns])

  const rowTotal = record.quantity
  const sumMismatch =
    dailySum !== null && rowTotal !== null && Math.abs(dailySum - rowTotal) > 1e-6

  return (
    <div className="border-t border-slate-200/80 bg-slate-50/90 px-4 py-2.5">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-2 text-slate-600">
          <span className="font-semibold text-slate-700">日明细（{columns.length} 日格）</span>
          <span className="text-slate-400">·</span>
          <span>
            日格合计{' '}
            <strong className={`font-semibold tabular-nums ${dailySum === null ? 'text-slate-300' : 'text-slate-900'}`}>
              {formatNumber(dailySum)}
            </strong>
          </span>
          <span className="text-slate-400">·</span>
          <span>
            行合计{' '}
            <strong className={`font-semibold tabular-nums ${rowTotal === null ? 'text-slate-300' : 'text-slate-900'}`}>
              {formatNumber(rowTotal)}
            </strong>
          </span>
          {sumMismatch && (
            <span className="inline-flex items-center gap-1 rounded-md bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800">
              差值 {formatNumber(Number(((dailySum ?? 0) - (rowTotal ?? 0)).toFixed(4)))}
            </span>
          )}
        </div>
        {record.quantity_source === 'daily_sum_fallback' && (
          <span className="rounded-md bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700 ring-1 ring-blue-200">
            行合计为空，按日格合计
          </span>
        )}
      </div>

      <div className="grid grid-cols-5 gap-1.5 sm:grid-cols-10">
        {columns.map(({ colIndex, header, cell }) => {
          const headerText =
            header?.raw_text?.trim() ||
            (header?.day_number !== null && header?.day_number !== undefined
              ? `${header.day_number}日`
              : cell?.date_header_raw?.trim() ||
                (cell?.day_number !== null && cell?.day_number !== undefined
                  ? `${cell.day_number}日`
                  : `列${colIndex + 1}`))

          const suggestedDay = header?.suggested_day ?? null
          const isAltered = Boolean(cell?.is_altered)
          const isRedInk = Boolean(cell?.is_red_ink)
          const isLowConf =
            cell?.confidence !== null &&
            cell?.confidence !== undefined &&
            cell.confidence < lowConfidenceThreshold

          return (
            <div
              key={colIndex}
              className={`flex flex-col rounded-md border p-1.5 text-[11px] ${
                isRedInk
                  ? 'border-rose-200/80 bg-rose-50/40 text-slate-400'
                  : isAltered
                    ? 'border-amber-300 bg-amber-50/80 text-amber-950'
                    : isLowConf
                      ? 'border-amber-300 bg-amber-50/60 text-amber-950'
                      : 'border-slate-200 bg-white text-slate-700'
              }`}
            >
              <div className="mb-1 flex items-center justify-between gap-1">
                <span className="truncate font-medium text-slate-500 tabular-nums" title={headerText}>
                  {headerText}
                </span>
                {suggestedDay !== null && (
                  <span
                    title={`${headerText} → 建议 ${suggestedDay}日`}
                    className="shrink-0 rounded-md bg-amber-100 px-1 text-[11px] font-medium text-amber-800"
                  >
                    →{suggestedDay}日
                  </span>
                )}
              </div>

              {editable && !isRedInk ? (
                <input
                  type="number"
                  step="any"
                  disabled={disabled}
                  aria-label={headerText}
                  value={cell?.value ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value.trim()
                    if (raw === '') {
                      onUpdateCell(colIndex, null)
                      return
                    }
                    const n = Number(raw)
                    if (Number.isFinite(n)) onUpdateCell(colIndex, n)
                  }}
                  placeholder={EMPTY}
                  className={`h-6 w-full rounded-md border px-1 text-right text-xs font-medium tabular-nums focus:outline-none focus:ring-1 focus:ring-blue-500 ${
                    isAltered
                      ? 'border-amber-300 bg-white text-amber-950'
                      : 'border-slate-200 bg-slate-50/60 text-slate-900 focus:bg-white'
                  }`}
                />
              ) : (
                <div
                  className={`flex h-6 items-center justify-end px-1 text-xs font-medium tabular-nums ${
                    cell?.value == null && !cell?.raw_text?.trim()
                      ? 'text-slate-300'
                      : isRedInk ? 'line-through text-rose-400' : 'text-slate-800'
                  }`}
                >
                  {cell?.value !== null && cell?.value !== undefined
                    ? (isRedInk ? formatUnitPrice(cell.value) : formatNumber(cell.value))
                    : cell?.raw_text?.trim() || EMPTY}
                </div>
              )}

              {isRedInk && (
                <span
                  className="mt-1 truncate rounded-md bg-rose-100/80 px-1 py-0.5 text-center text-[11px] font-medium text-rose-700"
                >
                  红字单价
                </span>
              )}
              {!isRedInk && isAltered && (
                <span className="mt-1 text-center text-[11px] font-medium text-amber-700">
                  涂改
                </span>
              )}
              {!isRedInk && isLowConf && cell?.confidence != null && (
                <span
                  className="mt-1 rounded-md bg-amber-100 px-1 py-0.5 text-center text-[11px] font-medium text-amber-800"
                >
                  低置信 {formatPercent(cell.confidence)}
                </span>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function RecordTable({
  mode,
  images,
  activeImageId,
  scope,
  records,
  onlyIssues = false,
  focusTarget,
  selectedRecordId,
  onRowFocus,
  disabled = false,
  lowConfidenceThreshold = 0.85,
  timedOutImageIds,
  reprocessingImageId = null,
  onSelectImage,
  onUpdateRecord,
  onUpdateDailyCell,
  onToggleResolveFlag,
  onRevertRecord,
  onDeleteRecord,
  onAddRecord,
  onDeleteFailedImage,
  onReprocessImage,
}: RecordTableProps) {
  const inputRefs = useRef<Map<string, HTMLInputElement>>(new Map())
  const rowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map())
  const pendingRowFocus = useRef<number | null>(null)
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set())
  const [revertOpenId, setRevertOpenId] = useState<number | null>(null)
  const [newProcessType, setNewProcessType] = useState<ProcessType>('main')
  const [deleteRecordTarget, setDeleteRecordTarget] = useState<WorkRecord | null>(null)
  const [deleteFailedImageTarget, setDeleteFailedImageTarget] = useState<SubmissionImage | null>(null)
  const [focusedGroupKeyRecordId, setFocusedGroupKeyRecordId] = useState<number | null>(null)
  const [frozenLayout, setFrozenLayout] = useState<Map<ProcessType, FrozenCategoryBucket[]> | null>(
    null,
  )
  const groupsRef = useRef<ProcessGroup[]>([])

  const isEdit = mode === 'edit'
  const activeImage = images.find((i) => i.id === activeImageId) || images[0] || null
  const timedOutSet = useMemo(() => {
    if (!timedOutImageIds) return new Set<number>()
    return timedOutImageIds instanceof Set ? timedOutImageIds : new Set(timedOutImageIds)
  }, [timedOutImageIds])

  const imageMap = useMemo(() => {
    const map = new Map<number, SubmissionImage>()
    for (const img of images) map.set(img.id, img)
    return map
  }, [images])

  const imageIndexes = useMemo(
    () => new Map(images.map((image, index) => [image.id, index])),
    [images],
  )

  useEffect(() => {
    if (revertOpenId === null) return
    const close = () => setRevertOpenId(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || isDialogOpen()) return
      const row = rowRefs.current.get(revertOpenId)
      if (event.target instanceof HTMLElement && event.target.closest('[data-revert-popover]')) {
        row?.focus({ preventScroll: true })
      }
      close()
    }
    document.addEventListener('click', close)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('click', close)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [revertOpenId])

  // Focus & scroll target row/cell
  useEffect(() => {
    if (!focusTarget) return
    if (focusTarget.field === 'daily_cells') {
      setExpandedIds((prev) => {
        if (prev.has(focusTarget.recordId)) return prev
        const next = new Set(prev)
        next.add(focusTarget.recordId)
        return next
      })
    }
    const row = rowRefs.current.get(focusTarget.recordId)
    if (!row || isDialogOpen()) return
    row.scrollIntoView({ block: 'center', inline: 'nearest' })
    const input = isEdit && focusTarget.field
      ? inputRefs.current.get(`${focusTarget.recordId}:${focusTarget.field}`)
      : null
    if (input && !input.disabled) {
      input.focus()
      input.select()
    } else {
      row.focus({ preventScroll: true })
    }
  }, [focusTarget, isEdit])

  const setInputRef = (recordId: number, field: FocusField) => (el: HTMLInputElement | null) => {
    const k = `${recordId}:${field}`
    if (el) inputRefs.current.set(k, el)
    else inputRefs.current.delete(k)
  }

  const toggleExpand = (recordId: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(recordId)) next.delete(recordId)
      else next.add(recordId)
      return next
    })
  }

  const handleToggleFlag = (record: WorkRecord, flagCode: string) => {
    if (onToggleResolveFlag) {
      onToggleResolveFlag(record.id, flagCode)
      return
    }
    if (!onUpdateRecord) return
    const current = new Set(record.resolved_flags || [])
    if (current.has(flagCode)) current.delete(flagCode)
    else current.add(flagCode)
    const nextResolved = Array.from(current)
    const nextFlags = (record.flags || []).map((f) =>
      f.code === flagCode ? { ...f, resolved: current.has(flagCode) } : f,
    )
    onUpdateRecord(record.id, { resolved_flags: nextResolved, flags: nextFlags })
  }

  const handleUpdateCell = (record: WorkRecord, colIndex: number, value: number | null) => {
    if (onUpdateDailyCell) {
      onUpdateDailyCell(record.id, colIndex, value)
      return
    }
    if (!onUpdateRecord) return
    const existing = record.daily_cells || []
    const idx = existing.findIndex((c) => c.col_index === colIndex)
    let nextCells: DailyCell[]
    if (idx >= 0) {
      nextCells = existing.map((c, i) => (i === idx ? { ...c, value } : c))
    } else {
      nextCells = [
        ...existing,
        {
          col_index: colIndex,
          value,
          is_altered: false,
          is_red_ink: false,
        },
      ]
    }
    onUpdateRecord(record.id, { daily_cells: nextCells })
  }

  // Filter records if onlyIssues is enabled
  const visibleRecords = useMemo(() => {
    if (!onlyIssues) return records
    return records.filter(hasUnresolvedIssue)
  }, [records, onlyIssues])

  // Group records by process_type in canonical order, then cluster by category key
  const activeFrozenLayout = useMemo(() => {
    if (!isEdit || focusedGroupKeyRecordId === null || frozenLayout === null) return null
    return visibleRecords.some((r) => r.id === focusedGroupKeyRecordId) ? frozenLayout : null
  }, [isEdit, focusedGroupKeyRecordId, frozenLayout, visibleRecords])

  const groups = useMemo<ProcessGroup[]>(() => {
    const byProcess = new Map<ProcessType, WorkRecord[]>()
    for (const p of PROCESS_ORDER) byProcess.set(p, [])
    for (const rec of visibleRecords) {
      const p: ProcessType = PROCESS_ORDER.includes(rec.process_type) ? rec.process_type : 'main'
      byProcess.get(p)!.push(rec)
    }

    const clusterLive = (list: WorkRecord[]): CategoryGroup[] => {
      const bucketMap = new Map<string, { meta: RecordCategoryMeta; records: WorkRecord[] }>()
      for (const rec of list) {
        const img = rec.image_id !== null ? imageMap.get(rec.image_id) ?? null : null
        const meta = resolveRecordCategory(rec, img)
        let entry = bucketMap.get(meta.key)
        if (!entry) {
          entry = { meta, records: [] }
          bucketMap.set(meta.key, entry)
        }
        entry.records.push(rec)
      }
      return Array.from(bucketMap.values()).map(({ meta, records: catRecords }) => ({
        ...meta,
        records: catRecords,
        ...summarizeRecords(catRecords),
      }))
    }

    return PROCESS_ORDER.map((processType): ProcessGroup => {
      const list = byProcess.get(processType) || []
      let categories: CategoryGroup[]

      const frozenBuckets = activeFrozenLayout?.get(processType)
      if (frozenBuckets && frozenBuckets.length > 0) {
        const remainingById = new Map<number, WorkRecord>()
        for (const rec of list) remainingById.set(rec.id, rec)

        categories = []
        for (const bucket of frozenBuckets) {
          const catRecords: WorkRecord[] = []
          for (const id of bucket.recordIds) {
            const rec = remainingById.get(id)
            if (rec) {
              catRecords.push(rec)
              remainingById.delete(id)
            }
          }
          if (catRecords.length > 0) {
            categories.push({
              key: bucket.key,
              productLabel: bucket.productLabel,
              specDetail: bucket.specDetail,
              unitPrice: bucket.unitPrice,
              unit: bucket.unit,
              records: catRecords,
              ...summarizeRecords(catRecords),
            })
          }
        }
        if (remainingById.size > 0) {
          categories.push(...clusterLive(Array.from(remainingById.values())))
        }
      } else {
        categories = clusterLive(list)
      }

      const orderedRecords = categories.flatMap((cat) => cat.records)
      return {
        processType,
        records: orderedRecords,
        categories,
        ...summarizeRecords(orderedRecords),
      }
    }).filter((g) => g.records.length > 0)
  }, [visibleRecords, imageMap, activeFrozenLayout])

  // group.records follows the rendered category order, including frozen groups.
  const visibleOrder = useMemo(
    () => groups.flatMap((group) => group.records.map((record) => record.id)),
    [groups],
  )

  // Editing a category key can remount the row when blur releases its frozen group.
  useLayoutEffect(() => {
    if (pendingRowFocus.current === null || activeFrozenLayout) return
    rowRefs.current.get(pendingRowFocus.current)?.focus()
    pendingRowFocus.current = null
  }, [activeFrozenLayout])

  const handleCellKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const input = event.currentTarget
    const recordId = Number(input.dataset.recordId)
    if (event.key === 'Escape') {
      event.preventDefault()
      if (activeFrozenLayout) pendingRowFocus.current = recordId
      input.blur()
      rowRefs.current.get(recordId)?.focus({ preventScroll: true })
      return
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && event.key !== 'Enter') return
    event.preventDefault() // Prevent number inputs from stepping even at the first/last row.
    const index = visibleOrder.indexOf(recordId)
    const nextId = visibleOrder[index + (event.key === 'ArrowUp' ? -1 : 1)]
    if (index < 0 || nextId === undefined) return
    const target = inputRefs.current.get(`${nextId}:${input.dataset.field}`)
    if (!target || target.disabled) return
    target.focus({ preventScroll: true })
    target.select()
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  useEffect(() => {
    groupsRef.current = groups
  }, [groups])

  useEffect(() => {
    if (focusedGroupKeyRecordId !== null && activeFrozenLayout === null) {
      setFocusedGroupKeyRecordId(null)
      setFrozenLayout(null)
    }
  }, [focusedGroupKeyRecordId, activeFrozenLayout])

  const handleGroupKeyFocus = (recordId: number) => {
    setFocusedGroupKeyRecordId(recordId)
    setFrozenLayout((prev) => {
      if (prev !== null) return prev
      const snap = new Map<ProcessType, FrozenCategoryBucket[]>()
      for (const g of groupsRef.current) {
        snap.set(
          g.processType,
          g.categories.map((cat) => ({
            key: cat.key,
            productLabel: cat.productLabel,
            specDetail: cat.specDetail,
            unitPrice: cat.unitPrice,
            unit: cat.unit,
            recordIds: cat.records.map((r) => r.id),
          })),
        )
      }
      return snap
    })
  }

  const handleGroupKeyBlur = (recordId: number, e: FocusEvent<HTMLInputElement>) => {
    const next = e.relatedTarget
    if (next instanceof HTMLElement && next.dataset.groupKeyInput === String(recordId)) {
      return
    }
    setFocusedGroupKeyRecordId((prev) => (prev === recordId ? null : prev))
    setFrozenLayout(null)
  }

  // Grand totals across visible records
  const grandTotals = useMemo(() => {
    let qty = 0
    let hasQty = false
    let amt = 0
    let hasAmt = false
    for (const g of groups) {
      if (g.qtySum !== null) {
        qty += g.qtySum
        hasQty = true
      }
      if (g.amtSum !== null) {
        amt += g.amtSum
        hasAmt = true
      }
    }
    return {
      count: visibleRecords.length,
      qty: hasQty ? Number(qty.toFixed(4)) : null,
      amt: hasAmt ? Number(amt.toFixed(2)) : null,
    }
  }, [groups, visibleRecords.length])

  const isProcessing = activeImage?.ocr_status === 'pending' || activeImage?.ocr_status === 'processing'
  const isTimedOut = isProcessing && timedOutSet.has(activeImage.id)
  if (scope === 'current' && isProcessing && !isTimedOut) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
        <div className="flex items-center gap-2 text-sm font-medium text-blue-700">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>识别中…</span>
        </div>
        <div className="w-full max-w-lg space-y-2.5">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex items-center gap-2">
              <div className="h-7 w-7 animate-pulse rounded-md bg-slate-100" />
              <div className="h-7 w-16 animate-pulse rounded-md bg-slate-100" />
              <div className="h-7 flex-1 animate-pulse rounded-md bg-slate-100" />
              <div className="h-7 w-20 animate-pulse rounded-md bg-slate-100" />
              <div className="h-7 w-20 animate-pulse rounded-md bg-slate-100" />
            </div>
          ))}
        </div>
      </div>
    )
  }

  // Both failure states require the same confirmation before deleting an image.
  if (scope === 'current' && activeImage && (isTimedOut || activeImage.ocr_status === 'failed')) {
    const StatusIcon = isTimedOut ? Clock : AlertCircle
    return (
      <>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <div className={`flex h-11 w-11 items-center justify-center rounded-full ${
            isTimedOut ? 'bg-amber-50 text-amber-600' : 'bg-rose-50 text-rose-600'
          }`}>
            <StatusIcon className="h-5 w-5" />
          </div>
          <p className="text-sm font-semibold text-slate-900">{isTimedOut ? '识别超时' : '识别失败'}</p>
          {!isTimedOut && activeImage.ocr_error && (
            <p className="max-w-md text-xs text-slate-500">{activeImage.ocr_error}</p>
          )}
          <div className="flex items-center gap-2">
            {onReprocessImage && activeImage.id > 0 && (
              <Button
                size="sm"
                variant="primary"
                disabled={disabled || reprocessingImageId === activeImage.id}
                loading={reprocessingImageId === activeImage.id}
                onClick={() => onReprocessImage(activeImage.id)}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                重新识别
              </Button>
            )}
            {isEdit && onDeleteFailedImage && activeImage.id > 0 && (
              <Button
                size="sm"
                variant={isTimedOut ? 'outline' : 'danger'}
                disabled={disabled}
                onClick={() => setDeleteFailedImageTarget(activeImage)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                删除此图片
              </Button>
            )}
          </div>
        </div>

        <Modal
          open={deleteFailedImageTarget?.id === activeImage.id}
          onClose={() => setDeleteFailedImageTarget(null)}
          title="确认删除图片"
          maxWidthClass="max-w-sm"
          footer={
            <>
              <Button variant="outline" size="sm" onClick={() => setDeleteFailedImageTarget(null)}>
                取消
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  if (deleteFailedImageTarget?.id === activeImage.id) onDeleteFailedImage?.(activeImage.id)
                  setDeleteFailedImageTarget(null)
                }}
              >
                确认删除
              </Button>
            </>
          }
        >
          <p className="text-sm text-slate-600">
            删除「{deleteFailedImageTarget?.original_filename}」后需重新上传。
          </p>
        </Modal>
      </>
    )
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col bg-white">
      <div className="flex-1 overflow-auto scroll-pt-[calc(var(--thead-h)+40px)]">
        {visibleRecords.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 text-slate-400">
            <p className="text-sm">
              {onlyIssues ? '没有待处理的问题' : '还没有计件明细'}
            </p>
            {isEdit && !onlyIssues && onAddRecord && (
              <Button size="xs" variant="outline" onClick={() => onAddRecord('main')}>
                <Plus className="h-3.5 w-3.5" />
                新增一条明细
              </Button>
            )}
          </div>
        ) : (
          <table className="w-full min-w-[760px] table-fixed border-collapse text-left text-xs">
            <thead ref={observeTableHead} className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500">
              <tr>
                <th className="w-7 px-1 py-2 text-center" aria-label="展开明细">▸</th>
                <th className="w-10 px-1 py-2 text-center">#</th>
                <th className="w-[68px] px-1.5 py-2">工号</th>
                <th className="w-[76px] px-1.5 py-2">姓名/车间</th>
                <th className="px-1 py-2">品名/工序</th>
                <th className="w-[84px] px-1 py-2 text-right">数量</th>
                <th className="w-[72px] px-1 py-2 text-right">单价</th>
                <th className="w-[84px] px-1 py-2 text-right">金额</th>
                <th className="w-[120px] px-1 py-2">状态</th>
                <th className="w-7 px-1 py-2 text-center" aria-label="已核对">✓</th>
                <th className="w-20 px-1 py-2 text-center">操作</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-100">
              {groups.map((group) => {
                const meta = PROCESS_META[group.processType]
                const hasMultipleCategories = group.categories.length >= 2
                const singleCat = group.categories.length === 1 ? group.categories[0] : null
                return (
                  <Fragment key={group.processType}>
                    {/* Group Header */}
                    <tr
                      className="sticky z-[5] border-y border-slate-200/80 bg-slate-50"
                      style={{ top: 'var(--thead-h)' }}
                    >
                      <td colSpan={11} className="px-3 py-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${meta.badgeClass}`}
                            >
                              {meta.label}
                            </span>
                            <span className="text-[11px] text-slate-500 tabular-nums">
                              共 {formatNumber(group.records.length)} 条
                            </span>
                          </div>
                          {isEdit && onAddRecord && (
                            <button
                              type="button"
                              onClick={() => onAddRecord(group.processType)}
                              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-blue-600 hover:bg-blue-50 cursor-pointer"
                            >
                              <Plus className="h-3 w-3" />
                              <span>新增{meta.shortLabel}</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>

                    {/* Group Rows clustered by category */}
                    {group.categories.map((cat) => (
                      <Fragment key={cat.key}>
                        {cat.records.map((rec) => {
                          const flags = rec.flags || []
                          const { items, details } = getRecordStatus(rec, lowConfidenceThreshold)
                          const firstItem = items[0]
                          const isExpanded = expandedIds.has(rec.id)
                          const isFocused = (selectedRecordId ?? focusTarget?.recordId) === rec.id
                          const amt = effectiveAmount(rec)
                          const rowImage = rec.image_id !== null ? imageMap.get(rec.image_id) : undefined
                          const imageIndex = rec.image_id !== null ? imageIndexes.get(rec.image_id) : undefined
                          const dateColumns = (rowImage ?? activeImage)?.date_columns || []

                          const rowBg = isFocused
                            ? 'bg-blue-50/60'
                            : firstItem?.tone === 'rose'
                              ? 'bg-rose-50/40'
                              : firstItem?.tone === 'amber'
                                ? 'bg-amber-50/30'
                                : 'hover:bg-slate-50/70'

                          const staffCodeErr = hasFieldError(flags, ['staff_code'])
                          const staffCodeWarn = hasFieldWarning(flags, ['staff_code'])
                          const qtyErr = hasFieldError(flags, ['quantity'])
                          const qtyWarn = hasFieldWarning(flags, ['quantity'])
                          const priceErr = hasFieldError(flags, ['unit_price'])
                          const priceWarn = hasFieldWarning(flags, ['unit_price'])

                          const codeChanged = isCellChanged(rec, 'staff_code')
                          const nameChanged = isCellChanged(rec, 'staff_name')
                          const specChanged = isCellChanged(rec, 'product_spec')
                          const qtyChanged = isCellChanged(rec, 'quantity')
                          const priceChanged = isCellChanged(rec, 'unit_price')

                          return (
                            <Fragment key={rec.id}>
                              <tr
                                ref={(el) => {
                                  if (el) rowRefs.current.set(rec.id, el)
                                  else rowRefs.current.delete(rec.id)
                                }}
                                tabIndex={-1}
                                data-record-id={rec.id}
                                aria-selected={isFocused}
                                onFocusCapture={() => onRowFocus?.(rec.id, rec.image_id)}
                                onKeyDown={(event) => {
                                  if (event.key !== ' ' || event.target !== event.currentTarget) return
                                  if (!isEdit || disabled || event.nativeEvent.isComposing) return
                                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
                                  event.preventDefault()
                                  if (!event.repeat) {
                                    onUpdateRecord?.(rec.id, { is_verified: !rec.is_verified })
                                  }
                                }}
                                className={`align-top transition-colors ${rowBg}`}
                              >
                                {/* Expand issues and daily cells */}
                                <td className="px-0.5 py-2 text-center">
                                  <button
                                    type="button"
                                    onClick={() => toggleExpand(rec.id)}
                                    aria-expanded={isExpanded}
                                    title={isExpanded ? '收起明细' : '展开问题与日明细'}
                                    className={`inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors cursor-pointer ${
                                      isExpanded
                                        ? 'bg-blue-100 text-blue-700'
                                        : 'text-slate-400 hover:bg-slate-100 hover:text-slate-700'
                                    }`}
                                  >
                                    {isExpanded ? (
                                      <ChevronDown className="h-3.5 w-3.5" />
                                    ) : (
                                      <ChevronRight className="h-3.5 w-3.5" />
                                    )}
                                  </button>
                                </td>

                                {/* # */}
                                <td className="px-0.5 py-2.5 text-center text-slate-400 tabular-nums">
                                  <div className="flex flex-col items-center gap-0.5">
                                    <span>{formatNumber(rec.row_index + 1)}</span>
                                    {scope === 'all' && rowImage && imageIndex !== undefined && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (onRowFocus) onRowFocus(rec.id, rowImage.id)
                                          else onSelectImage(rowImage.id)
                                        }}
                                        title={rowImage.sheet_no ? 'No.' + rowImage.sheet_no : undefined}
                                        className="whitespace-nowrap rounded-md bg-slate-100 px-0.5 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-blue-100 hover:text-blue-700 cursor-pointer"
                                      >
                                        图 {imageIndex + 1}
                                      </button>
                                    )}
                                  </div>
                                </td>

                                {/* 工号 staff_code */}
                                <td className="px-1 py-2">
                                  {isEdit ? (
                                    <input
                                      ref={setInputRef(rec.id, 'staff_code')}
                                      data-field="staff_code"
                                      data-record-id={rec.id}
                                      aria-label="工号"
                                      onKeyDown={handleCellKeyDown}
                                      type="text"
                                      disabled={disabled}
                                      value={rec.staff_code || ''}
                                      title={
                                        codeChanged
                                          ? `原值：${snapshotValueText(rec.ocr_snapshot, 'staff_code')}`
                                          : rec.staff_code || undefined
                                      }
                                      onChange={(e) =>
                                        onUpdateRecord?.(rec.id, { staff_code: e.target.value })
                                      }
                                      placeholder="工号"
                                      className={`h-7 w-full rounded-md border px-1 text-xs font-medium font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-500/25 disabled:bg-slate-100 disabled:text-slate-400 ${
                                        staffCodeErr
                                          ? 'border-rose-400 bg-rose-50 text-rose-900'
                                          : staffCodeWarn
                                            ? 'border-amber-400 bg-amber-50/70 text-amber-950'
                                            : codeChanged
                                              ? 'border-violet-300 ring-1 ring-violet-300 bg-violet-50/70 text-violet-950 focus:border-violet-500'
                                              : 'border-slate-200 bg-white text-slate-900 focus:border-blue-500'
                                      }`}
                                    />
                                  ) : (
                                    <span
                                      title={
                                        codeChanged
                                          ? `原值：${snapshotValueText(rec.ocr_snapshot, 'staff_code')}`
                                          : rec.staff_code || undefined
                                      }
                                      className={`inline-block max-w-full wrap-anywhere rounded-md px-1 py-0.5 font-medium font-mono tabular-nums ${
                                        !rec.staff_code ? 'text-slate-300' : codeChanged
                                          ? 'bg-violet-100 text-violet-900 ring-1 ring-violet-200'
                                          : 'text-slate-900'
                                      }`}
                                    >
                                      {rec.staff_code || EMPTY}
                                    </span>
                                  )}
                                </td>

                                {/* 姓名/车间 staff_name + workshop */}
                                <td className="px-1 py-2">
                                  {isEdit ? (
                                    <div className="space-y-0.5">
                                      <input
                                        ref={setInputRef(rec.id, 'staff_name')}
                                        data-field="staff_name"
                                        data-record-id={rec.id}
                                        aria-label="姓名"
                                        onKeyDown={handleCellKeyDown}
                                        type="text"
                                        disabled={disabled}
                                        value={rec.staff_name || ''}
                                        title={
                                          nameChanged
                                            ? `原值：${snapshotValueText(rec.ocr_snapshot, 'staff_name')}`
                                            : undefined
                                        }
                                        onChange={(e) =>
                                          onUpdateRecord?.(rec.id, { staff_name: e.target.value })
                                        }
                                        placeholder="姓名(选填)"
                                        className={`h-7 w-full rounded-md border px-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500/25 disabled:bg-slate-100 disabled:text-slate-400 ${
                                          nameChanged
                                            ? 'border-violet-300 ring-1 ring-violet-300 bg-violet-50/70 text-violet-950 focus:border-violet-500'
                                            : 'border-slate-200 bg-white text-slate-800 focus:border-blue-500'
                                        }`}
                                      />
                                      {rec.workshop && (
                                        <div className="truncate px-1 text-[11px] text-slate-400">
                                          {rec.workshop}
                                        </div>
                                      )}
                                    </div>
                                  ) : (
                                    <div className="space-y-0.5">
                                      <span
                                        title={
                                          nameChanged
                                            ? `原值：${snapshotValueText(rec.ocr_snapshot, 'staff_name')}`
                                            : undefined
                                        }
                                        className={`inline-block max-w-full wrap-anywhere rounded-md px-1 py-0.5 ${
                                          !rec.staff_name ? 'text-slate-300' : nameChanged
                                            ? 'bg-violet-100 text-violet-900 ring-1 ring-violet-200'
                                            : 'text-slate-800'
                                        }`}
                                      >
                                        {rec.staff_name || EMPTY}
                                      </span>
                                      {rec.workshop && (
                                        <div className="truncate px-1 text-[11px] text-slate-400">
                                          {rec.workshop}
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </td>

                                {/* 品名/工序 product_spec */}
                                <td className="px-1 py-2">
                                  {isEdit ? (
                                    <input
                                      ref={setInputRef(rec.id, 'product_spec')}
                                      data-field="product_spec"
                                      data-record-id={rec.id}
                                      aria-label="品名/规格"
                                      onKeyDown={handleCellKeyDown}
                                      data-group-key-input={rec.id}
                                      type="text"
                                      disabled={disabled}
                                      value={rec.product_spec || ''}
                                      title={
                                        specChanged
                                          ? `原值：${snapshotValueText(rec.ocr_snapshot, 'product_spec')}`
                                          : undefined
                                      }
                                      onFocus={() => handleGroupKeyFocus(rec.id)}
                                      onBlur={(e) => handleGroupKeyBlur(rec.id, e)}
                                      onChange={(e) =>
                                        onUpdateRecord?.(rec.id, { product_spec: e.target.value })
                                      }
                                      placeholder="品名/规格"
                                      className={`h-7 w-full rounded-md border px-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500/25 disabled:bg-slate-100 disabled:text-slate-400 ${
                                        specChanged
                                          ? 'border-violet-300 ring-1 ring-violet-300 bg-violet-50/70 text-violet-950 focus:border-violet-500'
                                          : 'border-slate-200 bg-white text-slate-800 focus:border-blue-500'
                                      }`}
                                    />
                                  ) : (
                                    <span
                                      title={
                                        specChanged
                                          ? `原值：${snapshotValueText(rec.ocr_snapshot, 'product_spec')}`
                                          : undefined
                                      }
                                      className={`inline-block max-w-full wrap-anywhere rounded-md px-1 py-0.5 ${
                                        !rec.product_spec ? 'text-slate-300' : specChanged
                                          ? 'bg-violet-100 text-violet-900 ring-1 ring-violet-200'
                                          : 'text-slate-700'
                                      }`}
                                    >
                                      {rec.product_spec || EMPTY}
                                    </span>
                                  )}
                                </td>

                                {/* 数量 quantity + unit */}
                                <td className="px-1 py-2 text-right">
                                  {isEdit ? (
                                    <div className="flex items-center justify-end gap-1">
                                      <input
                                        ref={setInputRef(rec.id, 'quantity')}
                                        data-field="quantity"
                                        data-record-id={rec.id}
                                        aria-label="数量"
                                        onKeyDown={handleCellKeyDown}
                                        type="number"
                                        step="any"
                                        disabled={disabled}
                                        value={rec.quantity ?? ''}
                                        title={
                                          qtyChanged
                                            ? `原值：${snapshotValueText(rec.ocr_snapshot, 'quantity')}`
                                            : undefined
                                        }
                                        onChange={(e) => {
                                          const raw = e.target.value.trim()
                                          if (raw === '') {
                                            onUpdateRecord?.(rec.id, { quantity: null })
                                            return
                                          }
                                          const n = Number(raw)
                                          if (Number.isFinite(n)) {
                                            onUpdateRecord?.(rec.id, {
                                              quantity: n,
                                              quantity_source: 'manual',
                                            })
                                          }
                                        }}
                                        placeholder="0"
                                        className={`h-7 w-full min-w-0 rounded-md border px-1 text-right text-xs font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-500/25 disabled:bg-slate-100 disabled:text-slate-400 ${
                                          qtyErr
                                            ? 'border-rose-400 bg-rose-50 text-rose-900'
                                            : qtyWarn
                                              ? 'border-amber-400 bg-amber-50/70 text-amber-950'
                                              : qtyChanged
                                                ? 'border-violet-300 ring-1 ring-violet-300 bg-violet-50/70 text-violet-950 focus:border-violet-500'
                                                : 'border-slate-200 bg-white text-slate-900 focus:border-blue-500'
                                        }`}
                                      />
                                      <span className="shrink-0 text-[11px] text-slate-400">
                                        {rec.unit || '条'}
                                      </span>
                                    </div>
                                  ) : (
                                    <span
                                      title={
                                        qtyChanged
                                          ? `原值：${snapshotValueText(rec.ocr_snapshot, 'quantity')}`
                                          : undefined
                                      }
                                      className={`inline-block max-w-full wrap-anywhere rounded-md px-0.5 py-0.5 font-medium tabular-nums ${
                                        rec.quantity === null ? 'text-slate-300' : qtyChanged
                                          ? 'bg-violet-100 text-violet-900 ring-1 ring-violet-200'
                                          : 'text-slate-900'
                                      }`}
                                    >
                                      {formatNumber(rec.quantity)}{' '}
                                      {rec.quantity !== null && (
                                        <span className="text-[11px] font-normal text-slate-400">
                                          {rec.unit || '条'}
                                        </span>
                                      )}
                                    </span>
                                  )}
                                </td>

                                {/* 单价 unit_price */}
                                <td className="px-1 py-2 text-right">
                                  {isEdit ? (
                                    <input
                                      ref={setInputRef(rec.id, 'unit_price')}
                                      data-field="unit_price"
                                      data-record-id={rec.id}
                                      aria-label="单价"
                                      onKeyDown={handleCellKeyDown}
                                      data-group-key-input={rec.id}
                                      type="number"
                                      step="any"
                                      disabled={disabled}
                                      value={rec.unit_price ?? ''}
                                      title={
                                        priceChanged
                                          ? `原值：${snapshotValueText(rec.ocr_snapshot, 'unit_price')}`
                                          : undefined
                                      }
                                      onFocus={() => handleGroupKeyFocus(rec.id)}
                                      onBlur={(e) => handleGroupKeyBlur(rec.id, e)}
                                      onChange={(e) => {
                                        const raw = e.target.value.trim()
                                        if (raw === '') {
                                          onUpdateRecord?.(rec.id, { unit_price: null })
                                          return
                                        }
                                        const n = Number(raw)
                                        if (Number.isFinite(n)) {
                                          onUpdateRecord?.(rec.id, { unit_price: n })
                                        }
                                      }}
                                      placeholder="0.00"
                                      className={`h-7 w-full min-w-0 rounded-md border px-1 text-right text-xs font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-500/25 disabled:bg-slate-100 disabled:text-slate-400 ${
                                        priceErr
                                          ? 'border-rose-400 bg-rose-50 text-rose-900'
                                          : priceWarn
                                            ? 'border-amber-400 bg-amber-50/70 text-amber-950'
                                            : priceChanged
                                              ? 'border-violet-300 ring-1 ring-violet-300 bg-violet-50/70 text-violet-950 focus:border-violet-500'
                                              : 'border-slate-200 bg-white text-slate-900 focus:border-blue-500'
                                      }`}
                                    />
                                  ) : (
                                    <span
                                      title={
                                        priceChanged
                                          ? `原值：${snapshotValueText(rec.ocr_snapshot, 'unit_price')}`
                                          : undefined
                                      }
                                      className={`inline-block max-w-full wrap-anywhere rounded-md px-0.5 py-0.5 font-medium tabular-nums ${
                                        rec.unit_price === null ? 'text-slate-300' : priceChanged
                                          ? 'bg-violet-100 text-violet-900 ring-1 ring-violet-200'
                                          : 'text-slate-900'
                                      }`}
                                    >
                                      {formatUnitPrice(rec.unit_price)}
                                    </span>
                                  )}
                                </td>

                                {/* 金额 amount */}
                                <td className={`wrap-anywhere px-1 py-2.5 text-right font-semibold tabular-nums ${amt === null ? 'text-slate-300' : 'text-slate-900'}`}>
                                  {formatMoney(amt)}
                                </td>

                                {/* Most severe issue first, with all details in the drawer. */}
                                <td className="px-1 py-2.5">
                                  {firstItem && (
                                    <button
                                      type="button"
                                      onClick={() => toggleExpand(rec.id)}
                                      aria-expanded={isExpanded}
                                      title={isExpanded ? '收起明细' : '展开问题与日明细'}
                                      className="flex max-w-full cursor-pointer items-center gap-1 rounded-md"
                                    >
                                      <Badge tone={firstItem.tone} size="xs" className="min-w-0">
                                        <span className="truncate">{firstItem.label}</span>
                                      </Badge>
                                      {items.length > 1 && (
                                        <span className="shrink-0 text-[11px] text-slate-400 tabular-nums">
                                          +{formatNumber(items.length - 1)}
                                        </span>
                                      )}
                                    </button>
                                  )}
                                </td>

                                {/* ✓ is_verified */}
                                <td className="px-1 py-2.5 text-center">
                                  {isEdit ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        onUpdateRecord?.(rec.id, { is_verified: !rec.is_verified })
                                      }
                                      disabled={disabled}
                                      aria-pressed={rec.is_verified}
                                      title={rec.is_verified ? '取消已核对' : '标为已核对'}
                                      className={`inline-flex h-5 w-5 items-center justify-center rounded-md border transition-colors cursor-pointer ${
                                        rec.is_verified
                                          ? 'border-emerald-500 bg-emerald-500 text-white'
                                          : 'border-slate-300 bg-white text-transparent hover:border-emerald-400'
                                      }`}
                                    >
                                      <Check className="h-3.5 w-3.5" />
                                    </button>
                                  ) : (
                                    <span
                                      className={`inline-flex h-5 w-5 items-center justify-center rounded-md ${
                                        rec.is_verified
                                          ? 'bg-emerald-100 text-emerald-700'
                                          : 'bg-slate-100 text-slate-300'
                                      }`}
                                    >
                                      <Check className="h-3.5 w-3.5" />
                                    </span>
                                  )}
                                </td>

                                {/* 操作: Note, Revert, Delete */}
                                <td className="px-1 py-2 text-center">
                                  <div className="relative flex items-center justify-center gap-0.5">
                                    <NotePopover
                                      value={rec.note}
                                      editable={isEdit}
                                      onChange={(next) => onUpdateRecord?.(rec.id, { note: next })}
                                    />

                                    {isEdit && rec.ocr_snapshot && rec.is_manually_edited && onRevertRecord && (
                                      <div className="relative">
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            setRevertOpenId(revertOpenId === rec.id ? null : rec.id)
                                          }}
                                          disabled={disabled}
                                          aria-expanded={revertOpenId === rec.id}
                                          title="还原"
                                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-400 hover:bg-amber-50 hover:text-amber-700 cursor-pointer"
                                        >
                                          <RotateCcw className="h-3.5 w-3.5" />
                                        </button>
                                        {revertOpenId === rec.id && (
                                          <div
                                            data-revert-popover
                                            onClick={(e) => e.stopPropagation()}
                                            className="absolute right-0 top-7 z-30 w-44 rounded-lg border border-slate-200 bg-white p-2.5 text-left shadow-sm"
                                          >
                                            <p className="mb-2 text-[11px] text-slate-600">
                                              还原为识别值？
                                            </p>
                                            <div className="flex justify-end gap-1.5">
                                              <button
                                                type="button"
                                                onClick={() => setRevertOpenId(null)}
                                                className="rounded-md px-2 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100 cursor-pointer"
                                              >
                                                取消
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  onRevertRecord(rec.id)
                                                  setRevertOpenId(null)
                                                }}
                                                className="rounded-md bg-amber-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-700 cursor-pointer"
                                              >
                                                还原
                                              </button>
                                            </div>
                                          </div>
                                        )}
                                      </div>
                                    )}

                                    {isEdit && onDeleteRecord && (
                                      <button
                                        type="button"
                                        disabled={disabled}
                                        onClick={() => setDeleteRecordTarget(rec)}
                                        title="删除此行"
                                        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40 cursor-pointer"
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>

                              {isExpanded && (
                                <tr
                                onFocusCapture={() => onRowFocus?.(rec.id, rec.image_id)}
                                onKeyDown={(event) => {
                                  if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                                    rowRefs.current.get(rec.id)?.focus()
                                  }
                                }}
                              >
                                  <td colSpan={11} className="p-0">
                                    <RecordIssues
                                      items={[...items, ...details]}
                                      onToggleFlag={isEdit && !disabled
                                        ? (code) => handleToggleFlag(rec, code)
                                        : undefined}
                                      onApplyPrice={isEdit && !disabled
                                        ? (price) => onUpdateRecord?.(rec.id, { unit_price: price })
                                        : undefined}
                                    />
                                    <DailyCellsDrawer
                                      record={rec}
                                      dateColumns={dateColumns}
                                      editable={isEdit}
                                      disabled={disabled}
                                      lowConfidenceThreshold={lowConfidenceThreshold}
                                      onUpdateCell={(colIndex, val) =>
                                        handleUpdateCell(rec, colIndex, val)
                                      }
                                    />
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          )
                        })}

                        {/* Per-Category Subtotal Row (when 2+ distinct categories exist in this process group) */}
                        {hasMultipleCategories && (
                          <tr className="border-t border-slate-200/70 bg-blue-50/40 text-[11px] font-medium text-slate-700">
                            <td colSpan={5} className="wrap-anywhere px-3 py-1.5 text-right text-slate-600">
                              <span>小计 · {cat.productLabel}</span>
                              {cat.specDetail && cat.specDetail !== cat.productLabel && (
                                <span className="ml-1 font-normal text-slate-400">
                                  ({cat.specDetail})
                                </span>
                              )}
                              <span className="ml-1 text-slate-500">（{formatNumber(cat.records.length)} 条）</span>
                            </td>
                            <td className="wrap-anywhere px-1 py-1.5 text-right tabular-nums text-slate-900">
                              {cat.qtySum !== null ? (
                                <>
                                  {formatNumber(cat.qtySum)}{' '}
                                  <span className="text-[11px] font-normal text-slate-400">
                                    {cat.unit || '条'}
                                  </span>
                                </>
                              ) : (
                                <span className="text-slate-300">{EMPTY}</span>
                              )}
                            </td>
                            <td className={`wrap-anywhere px-1 py-1.5 text-right tabular-nums ${cat.unitPrice === null ? 'text-slate-300' : 'text-slate-700'}`}>
                              {formatUnitPrice(cat.unitPrice)}
                            </td>
                            <td className={`wrap-anywhere px-1 py-1.5 text-right font-semibold tabular-nums ${cat.amtSum === null ? 'text-slate-300' : 'text-slate-900'}`}>
                              {formatMoney(cat.amtSum)}
                            </td>
                            <td colSpan={3} />
                          </tr>
                        )}
                      </Fragment>
                    ))}

                    {/* Group Subtotal Row */}
                    <tr className="border-t border-slate-200/80 bg-slate-50/70 text-[11px] font-semibold text-slate-700">
                      <td colSpan={5} className="wrap-anywhere px-3 py-1.5 text-right text-slate-500">
                        {singleCat ? (
                          <>
                            <span>
                              {meta.shortLabel}小计
                              {singleCat.productLabel !== meta.shortLabel
                                ? ` · ${singleCat.productLabel}`
                                : ''}
                            </span>
                            {singleCat.specDetail &&
                              singleCat.specDetail !== singleCat.productLabel && (
                                <span className="ml-1 font-normal text-slate-400">
                                  ({singleCat.specDetail})
                                </span>
                              )}
                            <span>（{formatNumber(group.records.length)} 条）</span>
                          </>
                        ) : (
                          <>
                            {meta.shortLabel}小计（{formatNumber(group.records.length)} 条）
                          </>
                        )}
                      </td>
                      <td className="wrap-anywhere px-1 py-1.5 text-right tabular-nums text-slate-900">
                        {group.qtySum !== null ? (
                          <>
                            {formatNumber(group.qtySum)}
                            {singleCat && (
                              <>
                                {' '}
                                <span className="text-[11px] font-normal text-slate-400">
                                  {singleCat.unit || '条'}
                                </span>
                              </>
                            )}
                          </>
                        ) : (
                          <span className="text-slate-300">{EMPTY}</span>
                        )}
                      </td>
                      <td className={`wrap-anywhere px-1 py-1.5 text-right tabular-nums ${singleCat?.unitPrice == null ? 'text-slate-300' : 'text-slate-700'}`}>
                        {singleCat ? formatUnitPrice(singleCat.unitPrice) : null}
                      </td>
                      <td className={`wrap-anywhere px-1 py-1.5 text-right tabular-nums ${group.amtSum === null ? 'text-slate-300' : 'text-slate-900'}`}>
                        {formatMoney(group.amtSum)}
                      </td>
                      <td colSpan={3} />
                    </tr>
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Bottom footer: Add record & grand totals */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-3.5 py-2 text-xs">
        <div className="flex items-center gap-2">
          {isEdit && onAddRecord && (
            <>
              <select
                value={newProcessType}
                onChange={(e) => setNewProcessType(e.target.value as ProcessType)}
                className="h-7 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
              >
                <option value="main">主加工</option>
                <option value="chemao">车毛</option>
                <option value="chengmao">称毛</option>
              </select>
              <Button
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={() => onAddRecord(newProcessType)}
              >
                <Plus className="h-3.5 w-3.5" />
                新增记录
              </Button>
            </>
          )}
        </div>

        <div className="flex items-center gap-4 text-slate-600 tabular-nums">
          <span>
            共 <strong className="font-semibold text-slate-900">{formatNumber(grandTotals.count)}</strong> 条
          </span>
          <span>
            总数量{' '}
            <strong className={`font-semibold ${grandTotals.qty === null ? 'text-slate-300' : 'text-slate-900'}`}>
              {formatNumber(grandTotals.qty)}
            </strong>
          </span>
          <span>
            总金额{' '}
            <strong className={`font-semibold ${grandTotals.amt === null ? 'text-slate-300' : 'text-blue-700'}`}>
              {formatMoney(grandTotals.amt)}
            </strong>
          </span>
        </div>
      </div>

      {/* Delete record confirmation modal */}
      <Modal
        open={deleteRecordTarget !== null}
        onClose={() => setDeleteRecordTarget(null)}
        title="确认删除明细行"
        maxWidthClass="max-w-sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setDeleteRecordTarget(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() => {
                if (deleteRecordTarget && onDeleteRecord) {
                  onDeleteRecord(deleteRecordTarget.id)
                }
                setDeleteRecordTarget(null)
              }}
            >
              确认删除
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-600">
          确定删除工号「<span className="font-mono tabular-nums">{deleteRecordTarget?.staff_code || EMPTY}</span>」
          {deleteRecordTarget?.staff_name ? `（${deleteRecordTarget.staff_name}）` : ''}
          的计件明细行吗？
        </p>
      </Modal>
    </div>
  )
}
