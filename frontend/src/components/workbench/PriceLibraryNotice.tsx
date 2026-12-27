import { useEffect, useId, useState } from 'react'
import type { FlagItem, WorkRecord } from '../../api/types'
import { computeRecordAmountCentsBigInt as cents } from '../../api/validation'
import { formatUnitPrice } from '../../utils/format'

const PROCESS_LABELS: Record<string, string> = {
  main: '主加工', chemao: '车毛', chengmao: '称毛',
}

interface PriceLibraryNoticeProps {
  recordIssues: Record<string, FlagItem[]> | undefined
  records?: WorkRecord[]
  readOnly?: boolean
  hasUnsavedChanges?: boolean
  onApplyStandardPrice?: (recordIds: number[], unitPrice: number) => void
}

interface PriceGroup {
  label: string
  standard: number
  prices: Set<number>
  ids: Set<number>
  delta: bigint | null
}

function impact(delta: bigint | null) {
  if (delta == null) return '缺数量，暂无法估算金额影响（差额待核算）'
  const abs = delta < 0n ? -delta : delta
  return `改用标准价差额 ${delta < 0n ? '-' : delta > 0n ? '+' : ''}¥${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`
}

export default function PriceLibraryNotice({ recordIssues, records, readOnly, hasUnsavedChanges, onApplyStandardPrice }: PriceLibraryNoticeProps) {
  const panelId = useId()
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    if (feedback !== '已复制') return
    const timer = window.setTimeout(() => setFeedback(''), 2000)
    return () => window.clearTimeout(timer)
  }, [feedback])
  const byId = new Map(records?.map(r => [String(r.id), r]))
  const missing = new Set<string>()
  const groups = new Map<string, PriceGroup>()
  const ungrouped: string[] = []
  const affected = new Set<string>()
  for (const [id, flags] of Object.entries(recordIssues ?? {})) {
    const row = byId.get(id)
    if (records && !row) continue
    for (const flag of flags) {
      if (flag.code !== 'PRICE_CONFLICT' && flag.code !== 'RATE_NOT_IN_MASTER') continue
      const product = String(flag.meta?.product_key || row?.product_spec?.trim() || '未归一品名')
      const process = String(flag.meta?.process_type || row?.process_type || '未知工序')
      const label = `${product} / ${PROCESS_LABELS[process] ?? process}`
      if (flag.code === 'RATE_NOT_IN_MASTER') {
        missing.add(label)
        affected.add(id)
        continue
      }
      const standard = Number(flag.meta?.master_price ?? flag.suggested_value)
      if (row?.unit_price === standard) continue
      affected.add(id)
      if (!row || !Number.isFinite(standard) || standard <= 0) {
        ungrouped.push(`记录 #${id}：${flag.message}`)
        continue
      }
      // The same product and process can have different workshop rates.
      const key = JSON.stringify([product, process, standard])
      let group = groups.get(key)
      if (!group) {
        group = { label, standard, prices: new Set(), ids: new Set(), delta: 0n }
        groups.set(key, group)
      }
      if (group.ids.has(row.id)) continue
      group.ids.add(row.id)
      if (row.unit_price != null) group.prices.add(row.unit_price)
      const before = cents(row.quantity, row.unit_price)
      const after = cents(row.quantity, standard)
      group.delta = group.delta == null || before == null || after == null ? null : group.delta + after - before
    }
  }
  if (!affected.size) return null

  async function copyMissing() {
    try {
      setFeedback('复制中…')
      await navigator.clipboard.writeText([...missing].join('\n'))
      setFeedback('已复制')
    } catch {
      setFeedback('复制失败，请手动复制')
    }
  }

  return (
    <>
      <button type="button" popoverTarget={panelId} onClick={() => setFeedback('')}
        className="shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-xs text-slate-600 hover:bg-slate-200">
        本批工价参考 ({affected.size})
      </button>
      <div id={panelId} popover="auto" aria-label="本批工价参考"
        className="fixed inset-0 m-auto max-h-[75vh] w-[420px] max-w-[95vw] overflow-auto rounded-lg border border-slate-200 bg-white px-4 pb-4 text-left text-xs whitespace-normal text-slate-700 shadow-lg">
        <div className="sticky top-0 flex items-center justify-between bg-white py-3 font-semibold">
          本批工价参考 · 涉及 {affected.size} 条记录
          <button type="button" popoverTarget={panelId} popoverTargetAction="hide" className="cursor-pointer p-1">关闭</button>
        </div>
        {hasUnsavedChanges && !readOnly && onApplyStandardPrice && groups.size > 0 && (
          <p role="status" className="mb-2 text-amber-800">有未保存修改，等待自动保存重新校验后可批量改用</p>
        )}
        {Array.from(groups, ([key, group]) => (
          <section key={key} className="space-y-1.5 border-t border-slate-200 py-3 tabular-nums">
            <strong className="wrap-anywhere">{group.label}</strong>
            <p>当前单价 {Array.from(group.prices, formatUnitPrice).join('、') || '—'} · 工价库参考价 {formatUnitPrice(group.standard)}</p>
            <p>涉及 {group.ids.size} 条，{impact(group.delta)}</p>
            {!readOnly && onApplyStandardPrice && <>
            <button type="button" disabled={hasUnsavedChanges}
              className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              onClick={() => onApplyStandardPrice([...group.ids], group.standard)}>
              同类 {group.ids.size} 条改用参考价 {formatUnitPrice(group.standard)}
            </button>
            <button type="button" popoverTarget={panelId} popoverTargetAction="hide" className="ml-2 rounded px-2 py-1 hover:bg-slate-100">保留当前价</button>
            <p className="text-slate-600">保留仅关闭面板，仍需在明细中逐项核对并确认提醒。</p>
            </>}
          </section>
        ))}
        {ungrouped.map((message, i) => <p key={i} className="mb-2 wrap-anywhere">{message}</p>)}
        {missing.size > 0 && <section className="border-t border-slate-200 pt-3">
          <div className="flex items-center justify-between">
            <strong>工价库未收录 ({missing.size})</strong>
            <button type="button" className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-50" disabled={feedback === '复制中…' || feedback === '已复制'} onClick={copyMissing} aria-live="polite">
              {feedback && feedback !== '复制失败，请手动复制' ? feedback : '复制未收录清单'}
            </button>
          </div>
          <p className="my-2">系统无法校验标准工价，请将清单交给管理员补充工价库。</p>
          {feedback === '复制失败，请手动复制' && <p role="alert">{feedback}</p>}
          <div className="select-all whitespace-pre-wrap wrap-anywhere">{[...missing].join('\n')}</div>
        </section>}
      </div>
    </>
  )
}
