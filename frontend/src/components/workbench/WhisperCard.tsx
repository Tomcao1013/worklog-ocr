import type { EmployeeSuggestion, DuplicateSubmissionRef, RedInkCandidate, SubmissionImage, WorkRecord } from '../../api/types'
import { summarizeQuantitiesByUnit } from '../../api/validation'
import { formatPercent, formatUnitPrice } from '../../utils/format'
import { resolveLowConfidenceCellCol } from '../../utils/imageCacheLru'
import { formatLogicalBreadcrumb } from '../../utils/conflictMerge'

const titles = { confidence: '识别结果不确定', price: '单价证据', quantity: '数量对账', duplicate: '重复单据对照' }
export type WhisperKind = keyof typeof titles
const action = 'rounded px-1.5 py-0.5 font-medium text-blue-700 hover:bg-blue-50 cursor-pointer'
const zones = { header_or_title: '表头', in_grid: '日格区', bottom_process: '底部工序区', spec_or_other: '规格或其他' }
const sources: Record<string, string> = { master_rate: '工价库', process_inferred: '工序推断', red_ink: '红字', missing: '缺失' }

export function dailyTotal(record: WorkRecord) {
  return summarizeQuantitiesByUnit(record.daily_cells.map(c => ({
    quantity: c.is_red_ink ? null : c.value ?? null, unit: '',
  })))[0]?.total ?? null
}

export function rowEvidence(record: WorkRecord, image?: SubmissionImage) {
  const evidence = record.ocr_evidence
  const sheet = image?.ocr_evidence
  const main = record.section === 'upper_main' ? sheet : undefined
  const duplicateFlags = [...record.flags, ...(image?.flags ?? [])].filter(f =>
    f.code === 'DUPLICATE_SHEET_NO' || f.code === 'DUPLICATE_SHEET')
  const duplicates: DuplicateSubmissionRef[] = duplicateFlags.flatMap(f => f.meta?.existing_submissions ?? [])
    .map(ref => typeof ref === 'string' ? { submission_no: ref } : ref)
  if (!duplicates.length) {
    for (const flag of duplicateFlags) {
      const id = Number(flag.meta?.duplicate_submission_id)
      if (Number.isSafeInteger(id) && id > 0) duplicates.push({ id, submission_no: '原单' })
    }
  }
  const arbitration = evidence?.price_arbitration ?? main?.price_arbitration
  const reds = evidence?.red_ink_candidates ?? sheet?.red_ink_candidates ?? []
  const candidates = arbitration?.applicable_candidates ?? reds
  const sheetCandidates = arbitration?.applicable_candidates != null
    ? evidence?.price_arbitration == null : evidence?.red_ink_candidates == null
  return {
    source: evidence?.price_source ?? main?.price_source,
    arbitration, reds, candidates, sheetCandidates, duplicates,
  }
}

export function EmployeeSuggestions({ record, onApply }: {
  record: WorkRecord
  onApply?: (suggestion: EmployeeSuggestion) => void
}) {
  const suggestions = record.flags.flatMap(flag => {
    if (flag.code !== 'UNKNOWN_EMP_ID' && flag.code !== 'INVALID_EMP_LABEL') return []
    const list = flag.meta?.suggestions
    return Array.isArray(list) ? list.filter((s): s is EmployeeSuggestion =>
      typeof s?.emp_code === 'string' && typeof s.name === 'string' &&
      (s.workshop == null || typeof s.workshop === 'string') &&
      (s.reason == null || typeof s.reason === 'string')) : []
  }).slice(0, 3)
  if (!suggestions.length) return null
  return <div className="flex flex-wrap items-center gap-1 px-3 py-1 text-xs text-slate-600">
    可能是：{suggestions.map((s, index) => {
      const label = `${s.emp_code} ${s.name}${s.reason ? ` · ${s.reason}` : ''}`
      return onApply
        ? <button key={index} type="button" className={`${action} border border-slate-200 bg-white`} onClick={() => onApply(s)}>{label}</button>
        : <span key={index} className="rounded bg-slate-100 px-1.5 py-0.5">{label}</span>
    })}
  </div>
}

interface Props {
  kind: WhisperKind
  record: WorkRecord
  evidence: ReturnType<typeof rowEvidence>
  imageIndex?: number
  onLocate: () => void
  onClose: () => void
  onPrice?: (value: number) => void
  onQuantity?: (value: number) => void
  onOpenDuplicateSubmission?: (id: number) => void
}

export function WhisperCard({ kind, record, evidence, imageIndex, onLocate, onClose, onPrice, onQuantity, onOpenDuplicateSubmission }: Props) {
  const { source, arbitration, reds, candidates, duplicates } = evidence
  const day = resolveLowConfidenceCellCol(record)
  const confidence = record.daily_cells.find(c => c.col_index === day)?.confidence
  const breakdown = record.ocr_evidence?.confidence_breakdown
  const conflict = record.flags.find(f => f.code === 'PRICE_CONFLICT')
  const master = parsePrice(conflict?.meta?.master_price ?? conflict?.suggested_value ?? (source === 'master_rate' ? arbitration?.selected ?? record.ocr_snapshot?.unit_price : null))
  const mismatch = record.flags.find(f => f.code === 'ROW_SUM_MISMATCH')
  const fallback = (record.ocr_evidence?.quantity_source ?? record.quantity_source) === 'daily_sum_fallback'
  const paper = fallback ? null : record.ocr_snapshot?.quantity ?? (typeof mismatch?.meta?.row_total === 'number' ? mismatch.meta.row_total : record.quantity_source === 'row_total' ? record.quantity : null)
  const sum = dailyTotal(record) ?? (typeof mismatch?.meta?.daily_sum === 'number' ? mismatch.meta.daily_sum : null)
  const diff = sum != null && paper != null ? summarizeQuantitiesByUnit([sum, -paper].map(quantity => ({ quantity, unit: '' })))[0]?.total : null
  const crumbs = formatLogicalBreadcrumb(imageIndex ?? -1, record, kind === 'confidence' ? day : null)

  function applicable(red: RedInkCandidate): red is RedInkCandidate & { numeric_value: number } {
    const price = red.numeric_value
    return red.applicable === true && typeof price === 'number' && Number.isFinite(price) && price > 0
  }
  const originalProcess = record.ocr_snapshot?.process_type
  const processChanged = originalProcess && originalProcess !== record.process_type
  const mismatched = (red: RedInkCandidate) =>
    'process_type' in red && red.process_type != null && red.process_type !== record.process_type
  const canAdopt = !processChanged && (!evidence.sheetCandidates || record.process_type === 'main')
  const eligible = candidates.filter(applicable)
  const excluded = reds.filter(red => !applicable(red))

  return (
    <aside aria-label={titles[kind]} className="m-2 max-w-xl rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs leading-6 text-slate-600 tabular-nums wrap-anywhere">
      <div className="flex justify-between"><strong className="text-slate-800">{titles[kind]}</strong><button type="button" onClick={onClose} className={action}>关闭</button></div>
      {kind === 'confidence' && <>
        <div>整行 {formatPercent(breakdown?.overall ?? record.confidence, 0)} · 行合计 {formatPercent(breakdown?.row_total, 0)}</div>
        <div>{day != null && `第 ${day} 日格置信度 ${formatPercent(confidence, 0)} `}<button type="button" className={action} onClick={onLocate}>{day != null ? '定位并高亮该日格' : '定位并高亮该行'}</button></div>
      </>}
      {kind === 'price' && <>
        <div>来源：{source ? sources[source] ?? source : '未记录'} · 仲裁选中：{arbitration?.selected_text} {formatUnitPrice(parsePrice(arbitration?.selected))}</div>
        {!!arbitration?.candidates?.length && <div>仲裁候选：{arbitration.candidates.map(formatUnitPrice).join('、')}</div>}
        {master != null && <div>工价库 · {record.product_spec} · 置信度未提供 {formatUnitPrice(master)}</div>}
        {(processChanged || candidates.some(mismatched)) && <div>已切换工序，原识别单价候选仅供参考</div>}
        {!!eligible.length && <strong>单价候选</strong>}
        {eligible.map((red, i) => <div key={i}>红字「{red.text_raw}」 · {zones[red.zone]} {red.location_hint} · 置信度 {formatPercent(red.confidence, 0)}{' '}
          {onPrice && canAdopt && !mismatched(red) ? <button type="button" className={action} onClick={() => onPrice(red.numeric_value)}>采纳 {formatUnitPrice(red.numeric_value)}</button> : formatUnitPrice(red.numeric_value)}
        </div>)}
        {!!excluded.length && <strong>其他纸面观察（已排除）</strong>}
        {excluded.map((red, i) => <div key={i}>红字「{red.text_raw}」 · {zones[red.zone]} {red.location_hint} · {red.exclude_reason || '未标记为可采纳的正数单价'}</div>)}
      </>}
      {kind === 'quantity' && <>
        <div>日格合计 {sum ?? '—'} − 纸面合计 {paper ?? '缺失'} · 差值 {diff ?? '—'}</div>
        {onQuantity && sum != null && <button type="button" className={action} onClick={() => onQuantity(sum)}>改用日格求和 {sum}</button>}
        {onQuantity && paper != null && <button type="button" className={action} onClick={() => onQuantity(paper)}>保留纸面 {paper}</button>}
      </>}
      {kind === 'duplicate' && duplicates.map(({ id, submission_no, can_view }, i) => {
        if (can_view === false || !id || !Number.isSafeInteger(id) || id < 1) {
          return <div key={i}>{submission_no || '重复单据'}{can_view === false && '（无权查看）'}</div>
        }
        return <a key={i} className={action} target="_blank" rel="noopener noreferrer"
          href={`${globalThis.location?.pathname.startsWith('/admin/') ? '/admin/submissions' : '/finance/workbench'}/${id}`}
          onClick={onOpenDuplicateSubmission ? e => { e.preventDefault(); onOpenDuplicateSubmission(id) } : undefined}>新标签对照 {submission_no || '原单'} ↗</a>
      })}
      <footer className="mt-1 border-t border-slate-100 text-[11px] text-slate-500">{crumbs}</footer>
    </aside>
  )
}

export function parsePrice(value: unknown) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}
