import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Image as ImageIcon,
  Info,
  Loader2,
  Plus,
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
import { formatNumber } from '../../utils/format'
import { Badge } from '../ui/Badge'
import { Button } from '../ui/Button'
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
  onSelectImage: (imageId: number) => void
  onUpdateRecord?: (recordId: number, patch: Partial<WorkRecord>) => void
  onUpdateDailyCell?: (recordId: number, colIndex: number, value: number | null) => void
  onToggleResolveFlag?: (recordId: number, flagCode: string) => void
  onRevertRecord?: (recordId: number) => void
  onDeleteRecord?: (recordId: number) => void
  onAddRecord?: (processType?: ProcessType) => void
  onDeleteFailedImage?: (imageId: number) => void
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
    badgeClass: 'bg-teal-50 text-teal-700 border-teal-200',
  },
  chengmao: {
    label: '称毛 · 底部',
    shortLabel: '称毛',
    badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  },
}

const FLAG_LABELS: Record<string, string> = {
  PRICE_CONFLICT: '单价冲突',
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

function formatMoney(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `¥${value.toFixed(2)}`
}

function parseSuggestedNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val)
    if (Number.isFinite(n)) return n
  }
  return null
}

function hasFieldError(flags: FlagItem[], fields: string[]): boolean {
  return flags.some((f) => !f.resolved && f.severity === 'error' && fields.includes(f.field))
}

function hasFieldWarning(flags: FlagItem[], fields: string[]): boolean {
  return flags.some((f) => !f.resolved && f.severity === 'warning' && fields.includes(f.field))
}

function snapshotValueText(snapshot: OCRSnapshot | null, field: keyof OCRSnapshot): string {
  if (!snapshot) return ''
  const v = snapshot[field]
  if (v === null || v === undefined || v === '') return '空'
  if (typeof v === 'number') return formatNumber(v)
  return String(v)
}

interface DailyCellsDrawerProps {
  record: WorkRecord
  dateColumns: DateColumnHeader[]
  editable: boolean
  onUpdateCell: (colIndex: number, value: number | null) => void
}

function DailyCellsDrawer({
  record,
  dateColumns,
  editable,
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
          <span className="font-semibold text-slate-700">日明细（10日格）</span>
          <span className="text-slate-400">·</span>
          <span>
            日格求和:{' '}
            <strong className="font-semibold text-slate-900 tabular-nums">
              {dailySum !== null ? formatNumber(dailySum) : '—'}
            </strong>
          </span>
          <span className="text-slate-400">vs</span>
          <span>
            行合计:{' '}
            <strong className="font-semibold text-slate-900 tabular-nums">
              {rowTotal !== null ? formatNumber(rowTotal) : '—'}
            </strong>
          </span>
          {sumMismatch && (
            <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800">
              <AlertTriangle className="h-3 w-3" />
              差值 {formatNumber(Number(((dailySum ?? 0) - (rowTotal ?? 0)).toFixed(4)))}
            </span>
          )}
        </div>
        {record.quantity_source === 'daily_sum_fallback' && (
          <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 ring-1 ring-sky-200">
            行合计为空，已自动采用日格求和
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

          return (
            <div
              key={colIndex}
              className={`flex flex-col rounded-md border p-1.5 text-[11px] ${
                isRedInk
                  ? 'border-rose-200/80 bg-rose-50/40 text-slate-400'
                  : isAltered
                    ? 'border-amber-300 bg-amber-50/80 text-amber-950'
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
                    className="shrink-0 rounded bg-amber-100 px-1 text-[9px] font-medium text-amber-800"
                  >
                    →{suggestedDay}日
                  </span>
                )}
              </div>

              {editable && !isRedInk ? (
                <input
                  type="number"
                  step="any"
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
                  placeholder="—"
                  className={`h-6 w-full rounded border px-1 text-right text-xs font-medium tabular-nums focus:outline-none focus:ring-1 focus:ring-blue-500 ${
                    isAltered
                      ? 'border-amber-300 bg-white text-amber-950'
                      : 'border-slate-200 bg-slate-50/60 text-slate-900 focus:bg-white'
                  }`}
                />
              ) : (
                <div
                  className={`flex h-6 items-center justify-end px-1 text-xs font-medium tabular-nums ${
                    isRedInk ? 'line-through text-rose-400' : 'text-slate-800'
                  }`}
                >
                  {cell?.value !== null && cell?.value !== undefined
                    ? formatNumber(cell.value)
                    : cell?.raw_text?.trim() || '—'}
                </div>
              )}

              {isRedInk && (
                <span
                  title="红字单价标注，不计入日产量"
                  className="mt-1 truncate rounded bg-rose-100/80 px-1 py-0.5 text-center text-[9px] font-medium text-rose-700"
                >
                  红字单价(不计产量)
                </span>
              )}
              {!isRedInk && isAltered && (
                <span className="mt-1 text-center text-[9px] font-medium text-amber-700">
                  涂改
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
  onSelectImage,
  onUpdateRecord,
  onUpdateDailyCell,
  onToggleResolveFlag,
  onRevertRecord,
  onDeleteRecord,
  onAddRecord,
  onDeleteFailedImage,
}: RecordTableProps) {
  const inputRefs = useRef<Map<string, HTMLInputElement>>(new Map())
  const rowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map())
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set())
  const [revertOpenId, setRevertOpenId] = useState<number | null>(null)
  const [newProcessType, setNewProcessType] = useState<ProcessType>('main')

  const isEdit = mode === 'edit'
  const activeImage = images.find((i) => i.id === activeImageId) || images[0] || null

  const imageMap = useMemo(() => {
    const map = new Map<number, SubmissionImage>()
    for (const img of images) map.set(img.id, img)
    return map
  }, [images])

  // Close revert popover on outside click
  useEffect(() => {
    if (revertOpenId === null) return
    const close = () => setRevertOpenId(null)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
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
    const timer = window.setTimeout(() => {
      const row = rowRefs.current.get(focusTarget.recordId)
      if (row) {
        row.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
      if (isEdit && focusTarget.field && focusTarget.field !== 'daily_cells') {
        const el = inputRefs.current.get(`${focusTarget.recordId}:${focusTarget.field}`)
        if (el) {
          el.focus()
          el.select()
        }
      }
    }, 50)
    return () => window.clearTimeout(timer)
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

  // Group records by process_type in canonical order
  const groups = useMemo(() => {
    const byProcess = new Map<ProcessType, WorkRecord[]>()
    for (const p of PROCESS_ORDER) byProcess.set(p, [])
    for (const rec of visibleRecords) {
      const p: ProcessType = PROCESS_ORDER.includes(rec.process_type) ? rec.process_type : 'main'
      byProcess.get(p)!.push(rec)
    }
    return PROCESS_ORDER.map((processType) => {
      const list = byProcess.get(processType) || []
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
        processType,
        records: list,
        qtySum: hasQty ? Number(qtySum.toFixed(4)) : null,
        amtSum: hasAmt ? Number(amtSum.toFixed(2)) : null,
      }
    }).filter((g) => g.records.length > 0)
  }, [visibleRecords])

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

  // Pending / processing OCR state
  if (
    scope === 'current' &&
    activeImage &&
    (activeImage.ocr_status === 'pending' || activeImage.ocr_status === 'processing')
  ) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
        <div className="flex items-center gap-2 text-sm font-medium text-blue-700">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在智能识别单据，请稍候...</span>
        </div>
        <div className="w-full max-w-lg space-y-2.5">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex items-center gap-2">
              <div className="h-7 w-7 animate-pulse rounded bg-slate-100" />
              <div className="h-7 w-16 animate-pulse rounded bg-slate-100" />
              <div className="h-7 flex-1 animate-pulse rounded bg-slate-100" />
              <div className="h-7 w-20 animate-pulse rounded bg-slate-100" />
              <div className="h-7 w-20 animate-pulse rounded bg-slate-100" />
            </div>
          ))}
        </div>
      </div>
    )
  }

  // Failed OCR state
  if (scope === 'current' && activeImage?.ocr_status === 'failed') {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-full bg-rose-50 text-rose-600">
          <AlertCircle className="h-5 w-5" />
        </div>
        <div className="max-w-md space-y-1">
          <p className="text-sm font-semibold text-slate-900">当前单据识别失败</p>
          <p className="text-xs text-slate-500">
            {activeImage.ocr_error || '请尝试点击左侧工具栏「重新识别」或删除后重新上传清晰图片。'}
          </p>
        </div>
        {isEdit && onDeleteFailedImage && activeImage.id > 0 && (
          <Button
            size="sm"
            variant="danger"
            onClick={() => onDeleteFailedImage(activeImage.id)}
          >
            <Trash2 className="h-3.5 w-3.5" />
            删除此失败图片
          </Button>
        )}
      </div>
    )
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col bg-white">
      <div className="flex-1 overflow-auto">
        {visibleRecords.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 text-slate-400">
            <p className="text-sm">
              {onlyIssues ? '当前筛选下没有待处理异常记录' : '暂无计件明细记录'}
            </p>
            {isEdit && !onlyIssues && onAddRecord && (
              <Button size="xs" variant="outline" onClick={() => onAddRecord('main')}>
                <Plus className="h-3.5 w-3.5" />
                新增一条明细
              </Button>
            )}
          </div>
        ) : (
          <table className="w-full min-w-[820px] border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500">
              <tr>
                <th className="w-7 px-1.5 py-2 text-center">▸</th>
                <th className="w-10 px-1.5 py-2 text-center">#</th>
                <th className="w-20 px-2 py-2">工号</th>
                <th className="w-28 px-2 py-2">姓名/车间</th>
                <th className="min-w-[130px] px-2 py-2">品名/工序</th>
                <th className="w-24 px-2 py-2 text-right">数量</th>
                <th className="w-20 px-2 py-2 text-right">单价</th>
                <th className="w-20 px-2 py-2 text-right">金额</th>
                <th className="min-w-[180px] px-2 py-2">状态与快捷操作</th>
                <th className="w-9 px-1.5 py-2 text-center">✓</th>
                <th className="w-20 px-1.5 py-2 text-center">操作</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-100">
              {groups.map((group) => {
                const meta = PROCESS_META[group.processType]
                return (
                  <Fragment key={group.processType}>
                    {/* Group Header */}
                    <tr className="border-y border-slate-200/80 bg-slate-100/70">
                      <td colSpan={11} className="px-3 py-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-semibold ${meta.badgeClass}`}
                            >
                              {meta.label}
                            </span>
                            <span className="text-[11px] text-slate-500 tabular-nums">
                              共 {group.records.length} 条
                            </span>
                          </div>
                          {isEdit && onAddRecord && (
                            <button
                              type="button"
                              onClick={() => onAddRecord(group.processType)}
                              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-blue-600 hover:bg-blue-50 cursor-pointer"
                            >
                              <Plus className="h-3 w-3" />
                              <span>新增{meta.shortLabel}</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>

                    {/* Group Rows */}
                    {group.records.map((rec, idxInGroup) => {
                      const flags = rec.flags || []
                      const unresolvedErrors = flags.filter(
                        (f) => !f.resolved && f.severity === 'error',
                      )
                      const unresolvedWarnings = flags.filter(
                        (f) => !f.resolved && f.severity === 'warning',
                      )
                      const isExpanded = expandedIds.has(rec.id)
                      const isFocused = focusTarget?.recordId === rec.id
                      const amt = effectiveAmount(rec)
                      const rowImage =
                        rec.image_id !== null ? imageMap.get(rec.image_id) || activeImage : activeImage
                      const dateColumns = rowImage?.date_columns || []

                      const rowBg = isFocused
                        ? 'bg-blue-50/60'
                        : unresolvedErrors.length > 0
                          ? 'bg-rose-50/40'
                          : unresolvedWarnings.length > 0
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
                            className={`align-top transition-colors ${rowBg}`}
                          >
                            {/* ▸ Expand daily cells */}
                            <td className="px-1 py-2 text-center">
                              <button
                                type="button"
                                onClick={() => toggleExpand(rec.id)}
                                title={isExpanded ? '收起日明细' : '展开10日明细'}
                                className={`inline-flex h-6 w-6 items-center justify-center rounded transition-colors cursor-pointer ${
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
                            <td className="px-1.5 py-2.5 text-center text-slate-400 tabular-nums">
                              <div className="flex flex-col items-center gap-0.5">
                                <span>{idxInGroup + 1}</span>
                                {scope === 'all' && rec.image_id !== null && (
                                  <button
                                    type="button"
                                    onClick={() => onSelectImage(rec.image_id!)}
                                    title="切换到对应原图"
                                    className="inline-flex items-center gap-0.5 rounded bg-slate-100 px-1 py-0.5 text-[9px] font-medium text-slate-600 hover:bg-blue-100 hover:text-blue-700 cursor-pointer"
                                  >
                                    <ImageIcon className="h-2.5 w-2.5" />
                                    <span>{rowImage?.sheet_no?.slice(-4) || `#${rec.image_id}`}</span>
                                  </button>
                                )}
                              </div>
                            </td>

                            {/* 工号 staff_code */}
                            <td className="px-1.5 py-2">
                              {isEdit ? (
                                <input
                                  ref={setInputRef(rec.id, 'staff_code')}
                                  type="text"
                                  value={rec.staff_code || ''}
                                  onChange={(e) =>
                                    onUpdateRecord?.(rec.id, { staff_code: e.target.value })
                                  }
                                  placeholder="工号"
                                  className={`h-7 w-full rounded border px-1.5 text-xs font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-500/25 ${
                                    staffCodeErr
                                      ? 'border-rose-400 bg-rose-50 text-rose-900'
                                      : staffCodeWarn
                                        ? 'border-amber-400 bg-amber-50/70 text-amber-950'
                                        : 'border-slate-200 bg-white text-slate-900 focus:border-blue-500'
                                  }`}
                                />
                              ) : (
                                <span
                                  title={
                                    codeChanged
                                      ? `OCR 原值: ${snapshotValueText(rec.ocr_snapshot, 'staff_code')}`
                                      : undefined
                                  }
                                  className={`inline-block rounded px-1 py-0.5 font-medium tabular-nums ${
                                    codeChanged
                                      ? 'bg-violet-100 text-violet-900 ring-1 ring-violet-200'
                                      : 'text-slate-900'
                                  }`}
                                >
                                  {rec.staff_code || '—'}
                                </span>
                              )}
                            </td>

                            {/* 姓名/车间 staff_name + workshop */}
                            <td className="px-1.5 py-2">
                              {isEdit ? (
                                <div className="space-y-0.5">
                                  <input
                                    ref={setInputRef(rec.id, 'staff_name')}
                                    type="text"
                                    value={rec.staff_name || ''}
                                    onChange={(e) =>
                                      onUpdateRecord?.(rec.id, { staff_name: e.target.value })
                                    }
                                    placeholder="姓名(选填)"
                                    className="h-7 w-full rounded border border-slate-200 bg-white px-1.5 text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25"
                                  />
                                  {rec.workshop && (
                                    <div className="truncate px-1 text-[10px] text-slate-400">
                                      {rec.workshop}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <div className="space-y-0.5">
                                  <span
                                    title={
                                      nameChanged
                                        ? `OCR 原值: ${snapshotValueText(rec.ocr_snapshot, 'staff_name')}`
                                        : undefined
                                    }
                                    className={`inline-block rounded px-1 py-0.5 ${
                                      nameChanged
                                        ? 'bg-violet-100 text-violet-900 ring-1 ring-violet-200'
                                        : 'text-slate-800'
                                    }`}
                                  >
                                    {rec.staff_name || '—'}
                                  </span>
                                  {rec.workshop && (
                                    <div className="truncate px-1 text-[10px] text-slate-400">
                                      {rec.workshop}
                                    </div>
                                  )}
                                </div>
                              )}
                            </td>

                            {/* 品名/工序 product_spec */}
                            <td className="px-1.5 py-2">
                              {isEdit ? (
                                <input
                                  ref={setInputRef(rec.id, 'product_spec')}
                                  type="text"
                                  value={rec.product_spec || ''}
                                  onChange={(e) =>
                                    onUpdateRecord?.(rec.id, { product_spec: e.target.value })
                                  }
                                  placeholder="品名/规格"
                                  className="h-7 w-full rounded border border-slate-200 bg-white px-1.5 text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25"
                                />
                              ) : (
                                <span
                                  title={
                                    specChanged
                                      ? `OCR 原值: ${snapshotValueText(rec.ocr_snapshot, 'product_spec')}`
                                      : undefined
                                  }
                                  className={`inline-block rounded px-1 py-0.5 ${
                                    specChanged
                                      ? 'bg-violet-100 text-violet-900 ring-1 ring-violet-200'
                                      : 'text-slate-700'
                                  }`}
                                >
                                  {rec.product_spec || '—'}
                                </span>
                              )}
                            </td>

                            {/* 数量 quantity + unit */}
                            <td className="px-1.5 py-2 text-right">
                              {isEdit ? (
                                <div className="flex items-center justify-end gap-1">
                                  <input
                                    ref={setInputRef(rec.id, 'quantity')}
                                    type="number"
                                    step="any"
                                    value={rec.quantity ?? ''}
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
                                    className={`h-7 w-16 rounded border px-1.5 text-right text-xs font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-500/25 ${
                                      qtyErr
                                        ? 'border-rose-400 bg-rose-50 text-rose-900'
                                        : qtyWarn
                                          ? 'border-amber-400 bg-amber-50/70 text-amber-950'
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
                                      ? `OCR 原值: ${snapshotValueText(rec.ocr_snapshot, 'quantity')}`
                                      : undefined
                                  }
                                  className={`inline-block rounded px-1 py-0.5 font-medium tabular-nums ${
                                    qtyChanged
                                      ? 'bg-violet-100 text-violet-900 ring-1 ring-violet-200'
                                      : 'text-slate-900'
                                  }`}
                                >
                                  {formatNumber(rec.quantity)}{' '}
                                  <span className="text-[10px] font-normal text-slate-400">
                                    {rec.unit || '条'}
                                  </span>
                                </span>
                              )}
                            </td>

                            {/* 单价 unit_price */}
                            <td className="px-1.5 py-2 text-right">
                              {isEdit ? (
                                <input
                                  ref={setInputRef(rec.id, 'unit_price')}
                                  type="number"
                                  step="any"
                                  value={rec.unit_price ?? ''}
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
                                  className={`h-7 w-16 rounded border px-1.5 text-right text-xs font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-500/25 ${
                                    priceErr
                                      ? 'border-rose-400 bg-rose-50 text-rose-900'
                                      : priceWarn
                                        ? 'border-amber-400 bg-amber-50/70 text-amber-950'
                                        : 'border-slate-200 bg-white text-slate-900 focus:border-blue-500'
                                  }`}
                                />
                              ) : (
                                <span
                                  title={
                                    priceChanged
                                      ? `OCR 原值: ${snapshotValueText(rec.ocr_snapshot, 'unit_price')}`
                                      : undefined
                                  }
                                  className={`inline-block rounded px-1 py-0.5 font-medium tabular-nums ${
                                    priceChanged
                                      ? 'bg-violet-100 text-violet-900 ring-1 ring-violet-200'
                                      : 'text-slate-900'
                                  }`}
                                >
                                  {rec.unit_price !== null ? `¥${formatNumber(rec.unit_price)}` : '—'}
                                </span>
                              )}
                            </td>

                            {/* 金额 amount */}
                            <td className="px-2 py-2.5 text-right font-semibold text-slate-900 tabular-nums">
                              {formatMoney(amt)}
                            </td>

                            {/* 状态与快捷操作 */}
                            <td className="px-2 py-2">
                              {flags.length === 0 ? (
                                <Badge tone="emerald" size="xs">
                                  正常
                                </Badge>
                              ) : (
                                <div className="flex flex-col gap-1">
                                  {flags.map((flag, fIdx) => {
                                    const label = FLAG_LABELS[flag.code] || flag.code
                                    const suggestedNum =
                                      flag.code === 'PRICE_CONFLICT'
                                        ? parseSuggestedNumber(flag.suggested_value)
                                        : null

                                    if (flag.severity === 'error' && !flag.resolved) {
                                      return (
                                        <div
                                          key={`${flag.code}-${fIdx}`}
                                          title={flag.message}
                                          className="inline-flex items-center gap-1 rounded border border-rose-300 bg-rose-50 px-1.5 py-0.5 text-[11px] text-rose-800"
                                        >
                                          <AlertCircle className="h-3 w-3 shrink-0" />
                                          <span className="font-medium shrink-0">{label}</span>
                                          <span className="truncate max-w-[160px] opacity-85">
                                            {flag.message}
                                          </span>
                                        </div>
                                      )
                                    }

                                    if (flag.severity === 'info') {
                                      return (
                                        <div
                                          key={`${flag.code}-${fIdx}`}
                                          title={flag.message}
                                          className="inline-flex items-center gap-1 rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[11px] text-sky-800"
                                        >
                                          <Info className="h-3 w-3 shrink-0" />
                                          <span className="truncate max-w-[180px]">
                                            {flag.message}
                                          </span>
                                        </div>
                                      )
                                    }

                                    // Warning flag (resolved or unresolved)
                                    return (
                                      <div
                                        key={`${flag.code}-${fIdx}`}
                                        title={flag.message}
                                        className={`flex flex-wrap items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] ${
                                          flag.resolved
                                            ? 'border-emerald-200 bg-emerald-50/70 text-emerald-700'
                                            : 'border-amber-300 bg-amber-50 text-amber-900'
                                        }`}
                                      >
                                        {flag.resolved ? (
                                          <Check className="h-3 w-3 shrink-0" />
                                        ) : (
                                          <AlertTriangle className="h-3 w-3 shrink-0" />
                                        )}
                                        <span
                                          className={`font-medium shrink-0 ${
                                            flag.resolved ? 'line-through opacity-80' : ''
                                          }`}
                                        >
                                          {label}
                                        </span>
                                        <span
                                          className={`truncate max-w-[140px] ${
                                            flag.resolved ? 'line-through opacity-65' : 'opacity-85'
                                          }`}
                                        >
                                          {flag.message}
                                        </span>

                                        {isEdit &&
                                          flag.code === 'PRICE_CONFLICT' &&
                                          suggestedNum !== null &&
                                          !flag.resolved && (
                                            <div className="ml-auto flex items-center gap-1">
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  onUpdateRecord?.(rec.id, {
                                                    unit_price: suggestedNum,
                                                  })
                                                }
                                                className="rounded bg-blue-600 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-blue-700 cursor-pointer whitespace-nowrap"
                                              >
                                                改用 ¥{formatNumber(suggestedNum)}
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => handleToggleFlag(rec, flag.code)}
                                                className="rounded bg-amber-200/80 px-1.5 py-0.5 text-[10px] font-medium text-amber-950 hover:bg-amber-300 cursor-pointer whitespace-nowrap"
                                              >
                                                保留图面
                                              </button>
                                            </div>
                                          )}

                                        {isEdit &&
                                          !(
                                            flag.code === 'PRICE_CONFLICT' &&
                                            suggestedNum !== null &&
                                            !flag.resolved
                                          ) && (
                                            <button
                                              type="button"
                                              onClick={() => handleToggleFlag(rec, flag.code)}
                                              className={`ml-auto rounded px-1.5 py-0.5 text-[10px] font-medium cursor-pointer whitespace-nowrap ${
                                                flag.resolved
                                                  ? 'bg-emerald-100 text-emerald-800 hover:bg-emerald-200'
                                                  : 'bg-amber-200/80 text-amber-950 hover:bg-amber-300'
                                              }`}
                                            >
                                              {flag.resolved ? '已确认' : '确认'}
                                            </button>
                                          )}
                                      </div>
                                    )
                                  })}
                                </div>
                              )}
                            </td>

                            {/* ✓ is_verified */}
                            <td className="px-1.5 py-2.5 text-center">
                              {isEdit ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onUpdateRecord?.(rec.id, { is_verified: !rec.is_verified })
                                  }
                                  title={rec.is_verified ? '已核对（点击取消）' : '标记为已核对'}
                                  className={`inline-flex h-5 w-5 items-center justify-center rounded border transition-colors cursor-pointer ${
                                    rec.is_verified
                                      ? 'border-emerald-500 bg-emerald-500 text-white'
                                      : 'border-slate-300 bg-white text-transparent hover:border-emerald-400'
                                  }`}
                                >
                                  <Check className="h-3.5 w-3.5" />
                                </button>
                              ) : (
                                <span
                                  className={`inline-flex h-5 w-5 items-center justify-center rounded ${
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
                            <td className="px-1.5 py-2 text-center">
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
                                      title="恢复为 OCR 原始识别结果"
                                      className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-amber-50 hover:text-amber-700 cursor-pointer"
                                    >
                                      <RotateCcw className="h-3.5 w-3.5" />
                                    </button>
                                    {revertOpenId === rec.id && (
                                      <div
                                        onClick={(e) => e.stopPropagation()}
                                        className="absolute right-0 top-7 z-30 w-44 rounded-lg border border-slate-200 bg-white p-2.5 text-left shadow-lg"
                                      >
                                        <p className="mb-2 text-[11px] text-slate-600">
                                          确认恢复为 OCR 原始值？
                                        </p>
                                        <div className="flex justify-end gap-1.5">
                                          <button
                                            type="button"
                                            onClick={() => setRevertOpenId(null)}
                                            className="rounded px-2 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100 cursor-pointer"
                                          >
                                            取消
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              onRevertRecord(rec.id)
                                              setRevertOpenId(null)
                                            }}
                                            className="rounded bg-amber-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-700 cursor-pointer"
                                          >
                                            恢复
                                          </button>
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                )}

                                {isEdit && onDeleteRecord && (
                                  <button
                                    type="button"
                                    onClick={() => onDeleteRecord(rec.id)}
                                    title="删除此行"
                                    className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>

                          {/* Expandable Daily Cells Drawer */}
                          {isExpanded && (
                            <tr>
                              <td colSpan={11} className="p-0">
                                <DailyCellsDrawer
                                  record={rec}
                                  dateColumns={dateColumns}
                                  editable={isEdit}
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

                    {/* Group Subtotal Row */}
                    <tr className="border-t border-slate-200/80 bg-slate-50/70 text-[11px] font-semibold text-slate-700">
                      <td colSpan={5} className="px-3 py-1.5 text-right text-slate-500">
                        {meta.shortLabel}小计（{group.records.length} 条）
                      </td>
                      <td className="px-2 py-1.5 text-right tabular-nums text-slate-900">
                        {group.qtySum !== null ? formatNumber(group.qtySum) : '—'}
                      </td>
                      <td className="px-2 py-1.5" />
                      <td className="px-2 py-1.5 text-right tabular-nums text-slate-900">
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
                className="h-7 rounded border border-slate-200 bg-white px-2 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
              >
                <option value="main">主加工</option>
                <option value="chemao">车毛</option>
                <option value="chengmao">称毛</option>
              </select>
              <Button size="xs" variant="outline" onClick={() => onAddRecord(newProcessType)}>
                <Plus className="h-3.5 w-3.5" />
                新增记录
              </Button>
            </>
          )}
        </div>

        <div className="flex items-center gap-4 text-slate-600 tabular-nums">
          <span>
            共 <strong className="font-semibold text-slate-900">{grandTotals.count}</strong> 条
          </span>
          <span>
            总数量{' '}
            <strong className="font-semibold text-slate-900">
              {grandTotals.qty !== null ? formatNumber(grandTotals.qty) : '—'}
            </strong>
          </span>
          <span>
            总金额{' '}
            <strong className="font-semibold text-blue-700">{formatMoney(grandTotals.amt)}</strong>
          </span>
        </div>
      </div>
    </div>
  )
}
