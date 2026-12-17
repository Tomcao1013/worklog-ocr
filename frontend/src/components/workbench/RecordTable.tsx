import { Fragment, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  Image as ImageIcon,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import type { SubmissionImage, WorkRecord } from '../../api/types'
import { isCellChanged, type ClientValidationSummary } from '../../api/validation'
import { formatNumber } from '../../utils/format'
import { Badge } from '../ui/Badge'
import { Button } from '../ui/Button'
import { NotePopover } from './NotePopover'
import type { ViewScope } from './ValidationBar'

export interface FocusTarget {
  clientKey: string
  field?: 'staff_name' | 'staff_code' | 'workload'
  seq: number
}

interface RecordTableProps {
  mode: 'edit' | 'readonly'
  images: SubmissionImage[]
  activeImageId: number | null
  scope: ViewScope
  records: WorkRecord[]
  validation: ClientValidationSummary
  focusTarget?: FocusTarget | null
  onSelectImage: (imageId: number) => void
  onUpdateRecord?: (clientKey: string, patch: Partial<WorkRecord>) => void
  onRevertRecord?: (clientKey: string) => void
  onDeleteRecord?: (clientKey: string) => void
  onAddRecord?: () => void
  onDeleteFailedImage?: (imageId: number) => void
}

type EditableField = 'staff_name' | 'staff_code' | 'workload' | 'unit'

export function RecordTable({
  mode,
  images,
  activeImageId,
  scope,
  records,
  validation,
  focusTarget,
  onSelectImage,
  onUpdateRecord,
  onRevertRecord,
  onDeleteRecord,
  onAddRecord,
  onDeleteFailedImage,
}: RecordTableProps) {
  const inputRefs = useRef<Map<string, HTMLInputElement>>(new Map())
  const rowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map())
  const [revertOpenKey, setRevertOpenKey] = useState<string | null>(null)

  const activeImage = images.find((i) => i.id === activeImageId) || images[0] || null
  const isEdit = mode === 'edit'

  // Close revert popover on outside click
  useEffect(() => {
    if (!revertOpenKey) return
    const close = () => setRevertOpenKey(null)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [revertOpenKey])

  // Focus & scroll target row/cell
  useEffect(() => {
    if (!focusTarget) return
    const timer = window.setTimeout(() => {
      const row = rowRefs.current.get(focusTarget.clientKey)
      if (row) {
        row.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
      if (isEdit && focusTarget.field) {
        const el = inputRefs.current.get(`${focusTarget.clientKey}:${focusTarget.field}`)
        if (el) {
          el.focus()
          el.select()
        }
      }
    }, 40)
    return () => window.clearTimeout(timer)
  }, [focusTarget, isEdit])

  const setInputRef = (clientKey: string, field: EditableField) => (el: HTMLInputElement | null) => {
    const k = `${clientKey}:${field}`
    if (el) inputRefs.current.set(k, el)
    else inputRefs.current.delete(k)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>, rowIdx: number, field: EditableField) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      const nextRec = records[rowIdx + 1]
      if (nextRec) {
        const el = inputRefs.current.get(`${nextRec.client_key}:${field}`)
        el?.focus()
        el?.select()
      }
    }
  }

  // OCR pending / failed state when viewing current image
  if (scope === 'current' && activeImage?.ocr_status === 'pending') {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8">
        <div className="w-full max-w-md space-y-2.5">
          <div className="h-4 w-40 animate-pulse rounded bg-slate-200" />
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex items-center gap-2">
              <div className="h-8 w-8 animate-pulse rounded bg-slate-100" />
              <div className="h-8 flex-1 animate-pulse rounded bg-slate-100" />
              <div className="h-8 w-24 animate-pulse rounded bg-slate-100" />
              <div className="h-8 w-20 animate-pulse rounded bg-slate-100" />
            </div>
          ))}
        </div>
        <p className="text-sm text-slate-500">正在识别当前单据...</p>
      </div>
    )
  }

  const showFailedBanner = scope === 'current' && activeImage?.ocr_status === 'failed'
  if (showFailedBanner && records.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
        <div className="max-w-sm rounded-xl border border-rose-200 bg-rose-50/70 p-6">
          <AlertCircle className="mx-auto mb-2.5 h-8 w-8 text-rose-500" />
          <h4 className="text-sm font-semibold text-rose-900">OCR 识别失败</h4>
          <p className="mt-1 text-xs text-rose-700">
            {activeImage.ocr_error || '无法从该图片提取明细，可删除重传或改为手动录入。'}
          </p>
          {isEdit && (
            <div className="mt-4 flex items-center justify-center gap-2">
              {onDeleteFailedImage && (
                <Button size="xs" variant="danger-outline" onClick={() => onDeleteFailedImage(activeImage.id)}>
                  删除重传
                </Button>
              )}
              {onAddRecord && (
                <Button size="xs" variant="primary" onClick={onAddRecord}>
                  <Plus className="h-3.5 w-3.5" />
                  手动新增录入
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    )
  }

  const imageIndexMap = new Map<number, { idx: number; name: string }>()
  images.forEach((img, idx) => imageIndexMap.set(img.id, { idx: idx + 1, name: img.original_filename }))

  const shouldGroup = scope === 'all' && images.length >= 2

  const renderStatusCell = (rec: WorkRecord) => {
    const issues = validation.record_issues[rec.client_key]
    const errors = issues?.errors || []
    const warnings = issues?.warnings || []
    const isManualNew = rec.ocr_snapshot === null
    const isEdited = !isManualNew && rec.is_manually_edited

    const dupWarn = warnings.find((w) => w.code === 'duplicate_staff_code')
    const lowConfWarn = warnings.find((w) => w.code === 'low_confidence')
    const zeroWarn = warnings.find((w) => w.code === 'zero_workload')
    const highWarn = warnings.find((w) => w.code === 'high_workload')

    if (errors.length === 0 && warnings.length === 0 && !isManualNew && !isEdited) {
      return <span className="text-xs text-slate-300">—</span>
    }

    return (
      <div className="flex flex-wrap items-center gap-1">
        {errors.length > 0 && (
          <Badge tone="rose" size="xs" title={errors.map((e) => e.message).join('；')}>
            错误
          </Badge>
        )}
        {lowConfWarn && rec.confidence !== null && (
          <Badge tone="amber" size="xs" title={lowConfWarn.message} className="tabular-nums">
            低 {Math.round(rec.confidence * 100)}%
          </Badge>
        )}
        {dupWarn && (
          <Badge tone="amber" size="xs" title={dupWarn.message}>
            重复
          </Badge>
        )}
        {zeroWarn && (
          <Badge tone="amber" size="xs" title={zeroWarn.message}>
            零值
          </Badge>
        )}
        {highWarn && (
          <Badge tone="amber" size="xs" title={highWarn.message}>
            偏大
          </Badge>
        )}
        {isManualNew && (
          <Badge tone="violet" size="xs" title="由财务手动新增的行（无 OCR 原值）">
            {isEdit ? '新增' : '手工新增'}
          </Badge>
        )}
        {isEdited && rec.ocr_snapshot && (
          <div className="relative inline-flex">
            <button
              type="button"
              onClick={(e) => {
                if (!isEdit) return
                e.stopPropagation()
                setRevertOpenKey((prev) => (prev === rec.client_key ? null : rec.client_key))
              }}
              title={
                isEdit
                  ? `点击查看 OCR 原值并可还原`
                  : `原值：${rec.ocr_snapshot.staff_name} / ${rec.ocr_snapshot.staff_code} / ${formatNumber(rec.ocr_snapshot.workload)}`
              }
              className={isEdit ? 'cursor-pointer' : 'cursor-default'}
            >
              <Badge tone="violet" size="xs">
                已改
              </Badge>
            </button>
            {isEdit && revertOpenKey === rec.client_key && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute right-0 bottom-full z-30 mb-1.5 w-56 rounded-lg border border-violet-200 bg-white p-2.5 text-left text-xs shadow-lg"
              >
                <p className="mb-1 font-medium text-violet-800">OCR 原始识别值</p>
                <dl className="space-y-0.5 text-[11px] text-slate-600">
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-400">姓名</dt>
                    <dd className="font-medium text-slate-800">{rec.ocr_snapshot.staff_name || '—'}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-400">编号</dt>
                    <dd className="font-medium tabular-nums text-slate-800">{rec.ocr_snapshot.staff_code || '—'}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-400">工作量</dt>
                    <dd className="font-medium tabular-nums text-slate-800">
                      {formatNumber(rec.ocr_snapshot.workload)} {rec.ocr_snapshot.unit || ''}
                    </dd>
                  </div>
                </dl>
                {onRevertRecord && (
                  <button
                    type="button"
                    onClick={() => {
                      onRevertRecord(rec.client_key)
                      setRevertOpenKey(null)
                    }}
                    className="mt-2 flex w-full items-center justify-center gap-1 rounded-md border border-violet-200 bg-violet-50 py-1 text-[11px] font-medium text-violet-700 hover:bg-violet-100 cursor-pointer"
                  >
                    <RotateCcw className="h-3 w-3" />
                    还原为 OCR 原值
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  let lastGroupImageId: number | null | undefined = undefined

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden bg-white">
      {showFailedBanner && records.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-b border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800">
          <span>当前图片 OCR 识别失败，以下为您手动录入的明细。</span>
          {isEdit && onDeleteFailedImage && activeImage && (
            <button
              type="button"
              onClick={() => onDeleteFailedImage(activeImage.id)}
              className="font-medium text-rose-700 underline hover:text-rose-900 cursor-pointer"
            >
              删除重传
            </button>
          )}
        </div>
      )}

      <div className="flex-1 overflow-y-auto">
        <table className="w-full table-fixed border-collapse text-left text-[13px]">
          <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
            <tr>
              <th className="w-10 py-2 pl-3 pr-1 text-center">#</th>
              <th className="w-[21%] px-1.5 py-2">姓名</th>
              <th className="w-[18%] px-1.5 py-2">编号</th>
              <th className="w-[22%] px-1.5 py-2">工作量</th>
              <th className="px-1.5 py-2">状态</th>
              <th className="w-11 px-1 py-2 text-center" title="财务人工已核对">
                ✓
              </th>
              <th className="w-16 py-2 pl-1 pr-2.5 text-right">{isEdit ? '操作' : '备注'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {records.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-12 text-center text-xs text-slate-400">
                  {isEdit ? '当前视图暂无明细记录，可点击下方「新增一行」录入' : '当前筛选条件下无匹配明细'}
                </td>
              </tr>
            ) : (
              records.map((rec, rowIdx) => {
                const issues = validation.record_issues[rec.client_key]
                const errors = issues?.errors || []
                const warnings = issues?.warnings || []
                const hasError = errors.length > 0
                const hasWarning = warnings.length > 0
                const isManualNew = rec.ocr_snapshot === null
                const isEdited = !isManualNew && rec.is_manually_edited

                const nameErr = errors.some((e) => e.field === 'staff_name')
                const codeErr = errors.some((e) => e.field === 'staff_code')
                const wlErr = errors.some((e) => e.field === 'workload')
                const codeWarn = warnings.some((w) => w.field === 'staff_code')
                const wlWarn = warnings.some((w) => w.field === 'workload')

                const nameChanged = isCellChanged('staff_name', rec)
                const codeChanged = isCellChanged('staff_code', rec)
                const wlChanged = isCellChanged('workload', rec) || isCellChanged('unit', rec)

                let leftBorder = 'border-l-[3px] border-l-transparent'
                if (hasError) leftBorder = 'border-l-[3px] border-l-rose-500'
                else if (isManualNew || isEdited) leftBorder = 'border-l-[3px] border-l-violet-500'
                else if (hasWarning) leftBorder = 'border-l-[3px] border-l-amber-400'
                else if (rec.is_verified) leftBorder = 'border-l-[3px] border-l-emerald-500'

                const groupChanged = shouldGroup && rec.image_id !== lastGroupImageId
                lastGroupImageId = rec.image_id
                const imgMeta = rec.image_id !== null ? imageIndexMap.get(rec.image_id) : undefined

                return (
                  <Fragment key={rec.client_key}>
                    {groupChanged && (
                      <tr className="bg-slate-100/80">
                        <td colSpan={7} className="px-3 py-1.5 text-xs font-medium text-slate-600">
                          <div className="flex items-center gap-1.5">
                            <ImageIcon className="h-3.5 w-3.5 text-slate-400" />
                            <span>
                              {imgMeta ? `图 ${imgMeta.idx} · ${imgMeta.name}` : '未关联原图'}
                            </span>
                          </div>
                        </td>
                      </tr>
                    )}

                    <tr
                      ref={(el) => {
                        if (el) rowRefs.current.set(rec.client_key, el)
                        else rowRefs.current.delete(rec.client_key)
                      }}
                      onClick={() => {
                        if (rec.image_id !== null && rec.image_id !== activeImageId) {
                          onSelectImage(rec.image_id)
                        }
                      }}
                      onFocus={() => {
                        if (rec.image_id !== null && rec.image_id !== activeImageId) {
                          onSelectImage(rec.image_id)
                        }
                      }}
                      className={`group bg-white transition-colors hover:bg-slate-50/70 ${leftBorder} ${
                        shouldGroup && rec.image_id === activeImageId ? 'bg-blue-50/20' : ''
                      }`}
                    >
                      <td className="py-1.5 pl-2.5 pr-1 text-center text-xs text-slate-400 tabular-nums">
                        {rowIdx + 1}
                      </td>

                      {/* staff_name */}
                      <td className="px-1 py-1.5">
                        {isEdit ? (
                          <input
                            ref={setInputRef(rec.client_key, 'staff_name')}
                            type="text"
                            value={rec.staff_name}
                            onChange={(e) => onUpdateRecord?.(rec.client_key, { staff_name: e.target.value })}
                            onKeyDown={(e) => handleKeyDown(e, rowIdx, 'staff_name')}
                            placeholder="必填"
                            className={`h-7 w-full rounded border px-1.5 text-[13px] transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500/25 ${
                              nameErr
                                ? 'border-rose-400 bg-rose-50/80 text-rose-900 placeholder:text-rose-400 focus:border-rose-500'
                                : nameChanged
                                  ? 'border-violet-200 bg-violet-50/50 text-slate-900 focus:border-blue-500'
                                  : 'border-transparent bg-transparent text-slate-900 hover:border-slate-200 focus:border-blue-500 focus:bg-white'
                            }`}
                          />
                        ) : (
                          <div className={`rounded px-1.5 py-0.5 ${nameChanged ? 'bg-violet-50/70 ring-1 ring-inset ring-violet-200' : ''}`}>
                            <div className={`truncate ${nameChanged ? 'font-medium text-slate-900' : 'text-slate-800'}`}>
                              {rec.staff_name || '—'}
                            </div>
                            {nameChanged && rec.ocr_snapshot && (
                              <div className="truncate text-[11px] text-slate-400 line-through">
                                原: {rec.ocr_snapshot.staff_name || '空'}
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      {/* staff_code */}
                      <td className="px-1 py-1.5">
                        {isEdit ? (
                          <input
                            ref={setInputRef(rec.client_key, 'staff_code')}
                            type="text"
                            value={rec.staff_code}
                            onChange={(e) => onUpdateRecord?.(rec.client_key, { staff_code: e.target.value })}
                            onKeyDown={(e) => handleKeyDown(e, rowIdx, 'staff_code')}
                            placeholder="必填"
                            className={`h-7 w-full rounded border px-1.5 text-[13px] tabular-nums transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500/25 ${
                              codeErr
                                ? 'border-rose-400 bg-rose-50/80 text-rose-900 placeholder:text-rose-400 focus:border-rose-500'
                                : codeWarn
                                  ? 'border-amber-300 bg-amber-50/60 text-amber-900 focus:border-blue-500'
                                  : codeChanged
                                    ? 'border-violet-200 bg-violet-50/50 text-slate-900 focus:border-blue-500'
                                    : 'border-transparent bg-transparent text-slate-900 hover:border-slate-200 focus:border-blue-500 focus:bg-white'
                            }`}
                          />
                        ) : (
                          <div className={`rounded px-1.5 py-0.5 tabular-nums ${codeChanged ? 'bg-violet-50/70 ring-1 ring-inset ring-violet-200' : ''}`}>
                            <div className={`truncate ${codeChanged ? 'font-medium text-slate-900' : 'text-slate-800'}`}>
                              {rec.staff_code || '—'}
                            </div>
                            {codeChanged && rec.ocr_snapshot && (
                              <div className="truncate text-[11px] text-slate-400 line-through">
                                原: {rec.ocr_snapshot.staff_code || '空'}
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      {/* workload + unit */}
                      <td className="px-1 py-1.5">
                        {isEdit ? (
                          <div className="flex items-center gap-0.5">
                            <input
                              ref={setInputRef(rec.client_key, 'workload')}
                              type="text"
                              inputMode="decimal"
                              value={rec.workload_input}
                              onChange={(e) => onUpdateRecord?.(rec.client_key, { workload_input: e.target.value })}
                              onKeyDown={(e) => handleKeyDown(e, rowIdx, 'workload')}
                              placeholder="0"
                              className={`h-7 min-w-0 flex-1 rounded border px-1.5 text-right text-[13px] tabular-nums transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500/25 ${
                                wlErr
                                  ? 'border-rose-400 bg-rose-50/80 text-rose-900 placeholder:text-rose-400 focus:border-rose-500'
                                  : wlWarn
                                    ? 'border-amber-300 bg-amber-50/60 text-amber-900 focus:border-blue-500'
                                    : wlChanged
                                      ? 'border-violet-200 bg-violet-50/50 text-slate-900 focus:border-blue-500'
                                      : 'border-transparent bg-transparent text-slate-900 hover:border-slate-200 focus:border-blue-500 focus:bg-white'
                              }`}
                            />
                            <input
                              ref={setInputRef(rec.client_key, 'unit')}
                              type="text"
                              value={rec.unit || ''}
                              onChange={(e) =>
                                onUpdateRecord?.(rec.client_key, {
                                  unit: e.target.value || null,
                                })
                              }
                              onKeyDown={(e) => handleKeyDown(e, rowIdx, 'unit')}
                              placeholder="单位"
                              className="h-7 w-10 shrink-0 rounded border border-transparent bg-transparent px-1 text-xs text-slate-400 hover:border-slate-200 focus:border-blue-500 focus:bg-white focus:text-slate-700 focus:outline-none"
                            />
                          </div>
                        ) : (
                          <div className={`rounded px-1.5 py-0.5 text-right tabular-nums ${wlChanged ? 'bg-violet-50/70 ring-1 ring-inset ring-violet-200' : ''}`}>
                            <div className="truncate">
                              <span className={wlChanged ? 'font-medium text-slate-900' : 'text-slate-800'}>
                                {formatNumber(rec.workload)}
                              </span>
                              {rec.unit && <span className="ml-1 text-xs text-slate-400">{rec.unit}</span>}
                            </div>
                            {wlChanged && rec.ocr_snapshot && (
                              <div className="truncate text-[11px] text-slate-400 line-through">
                                原: {formatNumber(rec.ocr_snapshot.workload)}
                                {rec.ocr_snapshot.unit ? ` ${rec.ocr_snapshot.unit}` : ''}
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      {/* status */}
                      <td className="px-1.5 py-1.5">{renderStatusCell(rec)}</td>

                      {/* verified */}
                      <td className="px-1 py-1.5 text-center">
                        {isEdit ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              onUpdateRecord?.(rec.client_key, { is_verified: !rec.is_verified })
                            }}
                            title={rec.is_verified ? '已核对（点击取消）' : '标记为已核对'}
                            className={`inline-flex h-5.5 w-5.5 items-center justify-center rounded-full border transition-colors cursor-pointer ${
                              rec.is_verified
                                ? 'border-emerald-500 bg-emerald-500 text-white'
                                : 'border-slate-300 bg-white text-transparent hover:border-emerald-400'
                            }`}
                          >
                            <Check className="h-3 w-3 stroke-[3]" />
                          </button>
                        ) : rec.is_verified ? (
                          <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-emerald-50 text-emerald-600" title="财务已核对">
                            <Check className="h-3 w-3 stroke-[2.5]" />
                          </span>
                        ) : (
                          <span className="text-xs text-slate-300" title="未标记核对">
                            —
                          </span>
                        )}
                      </td>

                      {/* actions / note */}
                      <td className="py-1.5 pl-1 pr-2.5 text-right">
                        <div className="inline-flex items-center justify-end gap-0.5">
                          <NotePopover
                            value={rec.note}
                            editable={isEdit}
                            onChange={(note) => onUpdateRecord?.(rec.client_key, { note })}
                          />
                          {isEdit && onDeleteRecord && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                onDeleteRecord(rec.client_key)
                              }}
                              title="删除此行"
                              className="rounded p-1 text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  </Fragment>
                )
              })
            )}
          </tbody>
        </table>
      </div>

      {isEdit && onAddRecord && (
        <div className="border-t border-slate-100 bg-slate-50/50 px-3 py-2">
          <button
            type="button"
            onClick={onAddRecord}
            className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium text-blue-600 transition-colors hover:bg-blue-50 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新增一行</span>
          </button>
        </div>
      )}
    </div>
  )
}
