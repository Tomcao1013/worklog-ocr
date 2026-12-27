import { useEffect, useId, useRef, useState } from 'react'
import type { ProcessType, SubmissionImage, WorkRecord } from '../../api/types'
import { computeProcessTotalsExact, isCellChanged, summarizeQuantitiesByUnit } from '../../api/validation'
import { EMPTY, formatMoney, formatNumber, formatUnitPrice } from '../../utils/format'

export interface SheetHeaderCardProps {
  image: SubmissionImage
  records?: WorkRecord[]
  workDate?: string
  readOnly?: boolean
  focusedField?: string | null
  onChangeHeader?: (
    imageId: number,
    patch: Partial<Pick<SubmissionImage, 'sheet_no' | 'normalized_product' | 'main_unit_price'>>,
  ) => void
  onApplyMainPrice?: (imageId: number, price: number) => void
  onSyncMainPrice?: (price: number, options?: { skipManuallyEdited: boolean }) => void
  onToggleResolveFlag?: (imageId: number, flagCode: string) => void
}

const processes = { main: '主加工', chemao: '车毛', chengmao: '称毛' }
const inputClass = 'h-7 min-w-0 rounded border border-transparent bg-transparent px-1 font-medium text-slate-900 hover:border-slate-200 focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-blue-500/20'

function displayQuantities(quantities: ReturnType<typeof summarizeQuantitiesByUnit>) {
  return quantities.map(({ total, unit }) => `${formatNumber(total)} ${unit}`).join(' + ') || EMPTY
}

export function SheetHeaderCard({
  image, records, workDate, readOnly = false, focusedField, onChangeHeader,
  onApplyMainPrice, onSyncMainPrice, onToggleResolveFlag,
}: SheetHeaderCardProps) {
  const header = useRef<HTMLDivElement>(null)
  const preview = useRef<HTMLDivElement>(null)
  const previewId = useId()
  const [skip, setSkip] = useState(true)
  const [expanded, setExpanded] = useState<boolean | null>(null)
  const [priceDraft, setPriceDraft] = useState(String(image.main_unit_price ?? ''))
  useEffect(() => {
    setPriceDraft(prev => prev.trim() && Number(prev) === image.main_unit_price ? prev : String(image.main_unit_price ?? ''))
  }, [image.id, image.main_unit_price])
  useEffect(() => {
    setExpanded(null)
    preview.current?.hidePopover?.()
  }, [image.id])
  useEffect(() => {
    const name = focusedField === 'product_spec' ? 'normalized_product' : focusedField
    const field = Array.from(header.current?.querySelectorAll('input') ?? []).find(input => input.name === name)
    field?.focus()
    field?.select()
    if (['totals', 'process_sums', 'upper_grand_total'].includes(name ?? '')) setExpanded(true)
  }, [focusedField, image.id])

  const rows = records?.filter(r => r.image_id === image.id)
  const main = rows?.filter(r => r.process_type === 'main')
  const edited = main?.filter(r => r.ocr_snapshot ? isCellChanged(r, 'unit_price') : r.unit_price != null).length ?? 0
  const price = Number(priceDraft)
  const validPrice = Number.isFinite(price) && price > 0
  const totals = computeProcessTotalsExact(rows ?? [])
  const upper = summarizeQuantitiesByUnit(rows?.filter(r => r.section === 'upper_main') ?? [])
  const mixed = new Set(rows?.map(r => r.unit.trim() || '条')).size > 1
  const present = Object.values(totals).flatMap(t => t.quantity == null ? [] : [t.quantity])
  const grand = image.upper_grand_total
  const compareGrand = grand != null && upper.length === 1
  const crossDiff = !mixed && present.some(q => q !== present[0])
  const grandDiff = !mixed && compareGrand && upper[0].total !== grand
  const comparable = !mixed && rows?.every(r => Number.isFinite(r.quantity)) && (present.length >= 2 || compareGrand)
  const saved = image.process_totals
  const flags = (image.flags ?? []).filter(f => !rows || (
    (f.code !== 'CROSS_PROCESS_DIFF' || crossDiff) && (f.code !== 'GRAND_TOTAL_MISMATCH' || grandDiff)
  ))
  const resolved = (code: string) => image.resolved_sheet_flags?.includes(code) || flags.some(f => f.code === code && f.resolved)
  const imbalance = (crossDiff && !resolved('CROSS_PROCESS_DIFF')) || (grandDiff && !resolved('GRAND_TOTAL_MISMATCH'))
  const pending = flags.filter(f => !resolved(f.code) && f.severity !== 'info')
  const showDetails = expanded ?? (mixed || imbalance)
  const raw = [image.product_name_raw, image.price_field_text_raw, ...(image.extra_specs ?? []).map(s => s.text_raw)].filter(Boolean).join(' / ')
  const dates = (image.date_columns ?? []).map(d => d.raw_text || d.day_number).filter(Boolean)
  const date = workDate || (dates.length > 1 ? `${dates[0]}–${dates[dates.length - 1]}` : String(dates[0] ?? EMPTY))

  return (
    <div className="shrink-0 border-b border-slate-200 bg-white text-xs text-slate-600 tabular-nums">
      <div ref={header} className="flex h-[43px] items-center gap-2 overflow-x-auto px-2 whitespace-nowrap">
        <span role="img" aria-label={{ green: '已就绪', yellow: '待确认', red: '有错误' }[image.triage_status]}
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${image.triage_status === 'green' ? 'bg-emerald-500' : image.triage_status === 'red' ? 'bg-rose-500' : 'bg-amber-400'}`} />
        <label className="flex items-center">单号
          <input name="sheet_no" readOnly={readOnly} value={image.sheet_no ?? ''} placeholder={EMPTY} title={image.sheet_no ?? ''}
            onChange={e => onChangeHeader?.(image.id, { sheet_no: e.target.value })}
            className={`${inputClass} w-20 font-mono ${!image.sheet_no?.trim() ? 'bg-rose-50' : ''}`} />
        </label>
        <label className="flex items-center">日期<input name="date_month" readOnly value={date} title={date} className={`${inputClass} w-20`} /></label>
        <label className="flex min-w-24 flex-1 items-center">品名
          <input name="normalized_product" readOnly={readOnly} value={image.normalized_product || (readOnly ? raw : '')}
            placeholder="品名/规格" title={raw ? `规格原文：${raw}` : image.normalized_product ?? ''}
            onChange={e => onChangeHeader?.(image.id, { normalized_product: e.target.value })} className={`${inputClass} flex-1`} />
        </label>
        <label className="flex items-center">主单价
          <input name="main_unit_price" readOnly={readOnly} inputMode="decimal" placeholder="0.00"
            value={readOnly ? formatUnitPrice(image.main_unit_price) : priceDraft} className={`${inputClass} w-16 text-right`}
            onBlur={() => setPriceDraft(String(image.main_unit_price ?? ''))}
            onChange={e => {
              const value = e.target.value
              setPriceDraft(value)
              if (Number.isFinite(Number(value))) onChangeHeader?.(image.id, { main_unit_price: value.trim() ? Number(value) : null })
            }} />
        </label>
        {!readOnly && (onSyncMainPrice || onApplyMainPrice) && <>
          <button type="button" disabled={!validPrice || main?.length === 0} popoverTarget={previewId}
            className="rounded border border-slate-200 px-2 py-1 hover:bg-slate-50 disabled:opacity-50"
            onClick={e => {
              setSkip(true)
              const rect = e.currentTarget.getBoundingClientRect()
              if (preview.current) {
                preview.current.style.left = `${Math.max(8, rect.right - 260)}px`
                preview.current.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 200))}px`
              }
            }}>同步</button>
          <div ref={preview} id={previewId} popover="auto" className="fixed inset-auto m-0 max-h-[90vh] w-[260px] overflow-auto rounded-lg border border-slate-200 bg-white p-3 text-xs whitespace-normal text-slate-700 shadow-lg">
            <strong>同步主单价 {formatUnitPrice(price)}</strong>
            <p className="my-2">{main ? `共 ${main.length} 条主加工记录（其中 ${edited} 条已人工改价）` : '无法统计人工改价，确认后将覆盖本图全部主加工单价。'}</p>
            {main && new Set(main.map(r => r.unit_price).filter(p => p != null)).size > 1 && <p className="mb-2 text-amber-800">本图存在多个主单价，请核实。</p>}
            {main && <label className="flex items-center gap-1"><input type="checkbox" checked={skip} onChange={e => setSkip(e.target.checked)} />跳过已人工改价的 {edited} 条</label>}
            {!onSyncMainPrice && skip && edited > 0 && <p className="text-amber-800">当前页面仅支持全部覆盖。</p>}
            <div className="mt-3 flex justify-end gap-3">
              <button type="button" popoverTarget={previewId} popoverTargetAction="hide">取消</button>
              <button type="button" className="rounded bg-blue-600 px-2 py-1 text-white disabled:opacity-50"
                disabled={!validPrice || main?.length === 0 || (skip && edited > 0 && (!onSyncMainPrice || edited === main?.length))}
                onClick={() => {
                  if (onSyncMainPrice) onSyncMainPrice(price, { skipManuallyEdited: skip })
                  else onApplyMainPrice?.(image.id, price)
                  preview.current?.hidePopover()
                }}>确认同步</button>
            </div>
          </div>
        </>}
        <button type="button" aria-expanded={showDetails} onClick={() => setExpanded(showDetails ? (mixed || imbalance ? false : null) : true)}
          className={`rounded-full px-2 py-1 ${imbalance || pending.length ? 'bg-amber-50 text-amber-900' : 'bg-slate-100'}`}>
          {mixed ? '混合单位，请分单位核对' : imbalance ? '对账差异' : crossDiff || grandDiff ? '差异已确认' : comparable ? '✓ 对账平' : '对账详情'}
          {pending.length > 0 && ` · ${pending.length} 项`}
        </button>
      </div>
      {showDetails && <div className="flex flex-wrap gap-x-3 gap-y-1 bg-slate-50 px-3 py-1.5">
        {(Object.keys(processes) as ProcessType[]).map(type => {
          const { quantities, amount } = totals[type]
          const quantity = rows ? displayQuantities(quantities) : formatNumber(saved?.[`${type}_sum`] ?? (type === 'main' ? saved?.upper_sum : null))
          const complete = quantities.length > 0 && !rows?.some(r => r.process_type === type && (r.quantity == null || r.unit_price == null))
          return <span key={type}>{processes[type]} {quantity} {rows && formatMoney(complete ? amount : null)}</span>
        })}
        <span>上表合计 {rows ? displayQuantities(upper) : formatNumber(saved?.upper_sum ?? saved?.main_sum)}{!mixed && ` / 底部总计 ${formatNumber(grand)}`}</span>
        {raw && <span className="truncate" title={raw}>规格原文：{raw}</span>}
      </div>}
      {(showDetails ? flags : pending).map((flag, i) => (
        <div key={`${flag.code}-${i}`} className={`flex items-center gap-2 px-3 py-1 ${resolved(flag.code) || flag.severity === 'info' ? 'text-slate-500' : flag.severity === 'error' ? 'text-rose-800' : 'text-amber-900'}`}>
          <span className="truncate" title={flag.message}>{rows && flag.code === 'CROSS_PROCESS_DIFF' ? '跨工序合计存在差异' : rows && flag.code === 'GRAND_TOTAL_MISMATCH' ? '上表合计与底部总计不一致' : flag.message}</span>
          {!readOnly && flag.severity === 'warning' && onToggleResolveFlag && <button type="button" className="shrink-0 rounded border px-1.5 py-0.5" onClick={() => {
            setExpanded(null)
            onToggleResolveFlag(image.id, flag.code)
          }}>{resolved(flag.code) ? '撤销确认' : '确认无误'}</button>}
        </div>
      ))}
    </div>
  )
}
