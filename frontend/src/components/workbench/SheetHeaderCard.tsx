import { useEffect, useState } from 'react'
import { AlertCircle, AlertTriangle, Check, Info, Undo2 } from 'lucide-react'
import type { FlagItem, SubmissionImage, TriageStatus } from '../../api/types'
import { formatNumber } from '../../utils/format'
import { Badge, type BadgeTone } from '../ui/Badge'

export interface SheetHeaderCardProps {
  image: SubmissionImage
  readOnly?: boolean
  focusedField?: string | null
  onChangeHeader?: (
    imageId: number,
    patch: Partial<Pick<SubmissionImage, 'sheet_no' | 'normalized_product' | 'main_unit_price'>>,
  ) => void
  onApplyMainPrice?: (imageId: number, price: number) => void
  onToggleResolveFlag?: (imageId: number, flagCode: string) => void
}

const TRIAGE_META: Record<TriageStatus, { label: string; tone: BadgeTone; dot: string }> = {
  green: { label: '绿灯', tone: 'emerald', dot: 'bg-emerald-500' },
  yellow: { label: '黄灯待核', tone: 'amber', dot: 'bg-amber-400' },
  red: { label: '红灯阻断', tone: 'rose', dot: 'bg-rose-500' },
}

const SHEET_FLAG_LABELS: Record<string, string> = {
  OCR_FAILED: '识别失败',
  MISSING_SHEET_NO: '缺少单号',
  SPEC_UNRESOLVED: '规格待确认',
  MULTIPLE_MAIN_PRICES: '多主单价',
  SUSPICIOUS_PRICE: '可疑单价',
  GRAND_TOTAL_MISMATCH: '总计差异',
  CROSS_PROCESS_DIFF: '跨工序差异',
  DUPLICATE_SHEET_NO: '单号重复',
  LOW_RESOLUTION: '低分辨率',
  DATE_SEQ_ANOMALY: '日期异常',
  GRAND_TOTAL_MISSING: '无底部总计',
}

function buildRawSpecText(image: SubmissionImage): string {
  const parts: string[] = []
  if (image.product_name_raw?.trim()) parts.push(image.product_name_raw.trim())
  if (image.price_field_text_raw?.trim()) parts.push(image.price_field_text_raw.trim())
  for (const spec of image.extra_specs || []) {
    if (spec.text_raw?.trim()) parts.push(spec.text_raw.trim())
  }
  return parts.join(' / ')
}

function isUnresolvedWarning(flags: FlagItem[], code: string): boolean {
  return flags.some((f) => f.code === code && f.severity === 'warning' && !f.resolved)
}

export function SheetHeaderCard({
  image,
  readOnly = false,
  focusedField = null,
  onChangeHeader,
  onApplyMainPrice,
  onToggleResolveFlag,
}: SheetHeaderCardProps) {
  const [priceDraft, setPriceDraft] = useState(
    image.main_unit_price !== null && image.main_unit_price !== undefined
      ? String(image.main_unit_price)
      : '',
  )

  // Keep draft synced when switching images or receiving external updates
  useEffect(() => {
    const incoming =
      image.main_unit_price !== null && image.main_unit_price !== undefined
        ? String(image.main_unit_price)
        : ''
    setPriceDraft((prev) => {
      const prevTrim = prev.trim()
      const prevNum = prevTrim === '' ? null : Number(prevTrim)
      const incomingNum = image.main_unit_price ?? null
      if (prevNum === incomingNum && prevTrim !== '') return prev
      return incoming
    })
  }, [image.id, image.main_unit_price])

  const rawSpecText = buildRawSpecText(image)
  const triage = TRIAGE_META[image.triage_status] || TRIAGE_META.yellow
  const flags = image.flags || []

  const upperSum = image.process_totals?.upper_sum ?? image.process_totals?.main_sum ?? null
  const chemaoSum = image.process_totals?.chemao_sum ?? null
  const chengmaoSum = image.process_totals?.chengmao_sum ?? null
  const grandTotal = image.upper_grand_total ?? null

  const grandMismatch = isUnresolvedWarning(flags, 'GRAND_TOTAL_MISMATCH')
  const crossDiff = isUnresolvedWarning(flags, 'CROSS_PROCESS_DIFF')

  const parsedMainPrice = (() => {
    const t = priceDraft.trim()
    if (t === '') return null
    const n = Number(t)
    return Number.isFinite(n) ? n : null
  })()

  const handlePriceChange = (raw: string) => {
    setPriceDraft(raw)
    const trimmed = raw.trim()
    if (trimmed === '') {
      onChangeHeader?.(image.id, { main_unit_price: null })
      return
    }
    const n = Number(trimmed)
    if (Number.isFinite(n)) {
      onChangeHeader?.(image.id, { main_unit_price: n })
    }
  }

  return (
    <div className="border-b border-slate-200 bg-white px-3.5 py-2.5 text-xs">
      {/* Row 1: Editable sheet header fields */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Badge tone={triage.tone} size="xs" className="shrink-0">
          <span className={`h-1.5 w-1.5 rounded-full ${triage.dot}`} />
          <span>{triage.label}</span>
        </Badge>

        {/* sheet_no */}
        <label className="flex items-center gap-1.5">
          <span className="shrink-0 text-slate-500">单号</span>
          {readOnly ? (
            <span className="font-semibold text-slate-900 tabular-nums">
              {image.sheet_no?.trim() || '未填写'}
            </span>
          ) : (
            <input
              type="text"
              value={image.sheet_no || ''}
              onChange={(e) => onChangeHeader?.(image.id, { sheet_no: e.target.value })}
              placeholder="如 0018537"
              className={`h-7 w-24 rounded border px-2 text-xs font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-500/25 ${
                focusedField === 'sheet_no'
                  ? 'border-blue-500 bg-blue-50/40 ring-2 ring-blue-500/20'
                  : !image.sheet_no?.trim()
                    ? 'border-rose-300 bg-rose-50/60 text-rose-900'
                    : 'border-slate-200 bg-slate-50/60 text-slate-900 focus:border-blue-500 focus:bg-white'
              }`}
            />
          )}
        </label>

        {/* normalized_product */}
        <label className="flex min-w-[180px] flex-1 items-center gap-1.5">
          <span className="shrink-0 text-slate-500">品名/规格</span>
          {readOnly ? (
            <span className="truncate font-medium text-slate-800" title={rawSpecText || undefined}>
              {image.normalized_product?.trim() || rawSpecText || '—'}
            </span>
          ) : (
            <input
              type="text"
              value={image.normalized_product || ''}
              onChange={(e) => onChangeHeader?.(image.id, { normalized_product: e.target.value })}
              placeholder="规范品名/规格"
              title={rawSpecText ? `规格原文：${rawSpecText}` : undefined}
              className={`h-7 min-w-0 flex-1 rounded border px-2 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500/25 ${
                focusedField === 'normalized_product' || focusedField === 'product_spec'
                  ? 'border-blue-500 bg-blue-50/40 ring-2 ring-blue-500/20'
                  : 'border-slate-200 bg-slate-50/60 text-slate-900 focus:border-blue-500 focus:bg-white'
              }`}
            />
          )}
        </label>

        {/* main_unit_price + sync button */}
        <div className="flex items-center gap-1.5">
          <label className="flex items-center gap-1.5">
            <span className="shrink-0 text-slate-500">主单价</span>
            {readOnly ? (
              <span className="font-semibold text-slate-900 tabular-nums">
                {image.main_unit_price !== null && image.main_unit_price !== undefined
                  ? `¥${formatNumber(image.main_unit_price)}`
                  : '—'}
              </span>
            ) : (
              <div className="relative flex items-center">
                <span className="pointer-events-none absolute left-2 text-[11px] text-slate-400">¥</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={priceDraft}
                  onChange={(e) => handlePriceChange(e.target.value)}
                  onBlur={() => {
                    setPriceDraft(
                      image.main_unit_price !== null && image.main_unit_price !== undefined
                        ? String(image.main_unit_price)
                        : '',
                    )
                  }}
                  placeholder="0.00"
                  className={`h-7 w-20 rounded border pl-5 pr-1.5 text-right text-xs font-medium tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-500/25 ${
                    focusedField === 'main_unit_price'
                      ? 'border-blue-500 bg-blue-50/40 ring-2 ring-blue-500/20'
                      : 'border-slate-200 bg-slate-50/60 text-slate-900 focus:border-blue-500 focus:bg-white'
                  }`}
                />
              </div>
            )}
          </label>

          {!readOnly && onApplyMainPrice && (
            <button
              type="button"
              disabled={parsedMainPrice === null || parsedMainPrice <= 0}
              onClick={() => {
                if (parsedMainPrice !== null && parsedMainPrice > 0) {
                  onApplyMainPrice(image.id, parsedMainPrice)
                }
              }}
              title="将主单价同步应用到本单所有主加工行"
              className="h-7 rounded border border-blue-200 bg-blue-50 px-2 text-[11px] font-medium text-blue-700 transition-colors hover:bg-blue-100 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-50 disabled:text-slate-400 cursor-pointer whitespace-nowrap"
            >
              同步主单价
            </button>
          )}
        </div>
      </div>

      {/* Raw spec muted subtext */}
      {rawSpecText && (
        <p className="mt-1 truncate text-[11px] text-slate-400" title={rawSpecText}>
          规格原文：{rawSpecText}
        </p>
      )}

      {/* Row 2: Three-way reconciliation strip */}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-slate-100 bg-slate-50/80 px-2.5 py-1.5 text-[11px] text-slate-600 tabular-nums">
        <span
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 ${
            grandMismatch ? 'bg-amber-100 font-medium text-amber-900 ring-1 ring-amber-300' : ''
          }`}
        >
          <span>上表合计</span>
          <strong className="font-semibold text-slate-900">{formatNumber(upperSum)}</strong>
          <span className="text-slate-400">vs</span>
          <span>底部总计</span>
          <strong className={grandTotal === null ? 'font-normal text-slate-400' : 'font-semibold text-slate-900'}>
            {grandTotal === null ? '未写' : formatNumber(grandTotal)}
          </strong>
        </span>

        <span className="h-3 w-px bg-slate-200" />

        <span
          className={`inline-flex items-center gap-2 rounded px-1.5 py-0.5 ${
            crossDiff ? 'bg-amber-100 font-medium text-amber-900 ring-1 ring-amber-300' : ''
          }`}
        >
          <span>
            车毛 <strong className="font-semibold text-slate-900">{formatNumber(chemaoSum)}</strong>
          </span>
          <span className="text-slate-300">|</span>
          <span>
            称毛 <strong className="font-semibold text-slate-900">{formatNumber(chengmaoSum)}</strong>
          </span>
        </span>
      </div>

      {/* Row 3: Sheet flags */}
      {flags.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {flags.map((flag, idx) => {
            const label = SHEET_FLAG_LABELS[flag.code] || flag.code
            const isError = flag.severity === 'error'
            const isInfo = flag.severity === 'info'
            const isWarning = flag.severity === 'warning'
            const resolved = Boolean(flag.resolved)

            let chipClass = 'border-slate-200 bg-slate-50 text-slate-600'
            let Icon = Info
            if (resolved) {
              chipClass = 'border-emerald-200 bg-emerald-50/70 text-emerald-700'
              Icon = Check
            } else if (isError) {
              chipClass = 'border-rose-300 bg-rose-50 text-rose-800'
              Icon = AlertCircle
            } else if (isWarning) {
              chipClass = 'border-amber-300 bg-amber-50 text-amber-900'
              Icon = AlertTriangle
            } else if (isInfo) {
              chipClass = 'border-sky-200 bg-sky-50 text-sky-800'
              Icon = Info
            }

            return (
              <div
                key={`${flag.code}-${idx}`}
                title={flag.message}
                className={`inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${chipClass}`}
              >
                <Icon className="h-3 w-3 shrink-0" />
                <span className={`font-medium shrink-0 ${resolved ? 'line-through opacity-80' : ''}`}>
                  {label}
                </span>
                <span className={`truncate max-w-[260px] ${resolved ? 'line-through opacity-65' : 'opacity-85'}`}>
                  {flag.message}
                </span>
                {!readOnly && isWarning && onToggleResolveFlag && (
                  <button
                    type="button"
                    onClick={() => onToggleResolveFlag(image.id, flag.code)}
                    className={`ml-1 inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors cursor-pointer ${
                      resolved
                        ? 'bg-emerald-100 text-emerald-800 hover:bg-emerald-200'
                        : 'bg-amber-200/80 text-amber-950 hover:bg-amber-300'
                    }`}
                  >
                    {resolved ? (
                      <>
                        <Undo2 className="h-2.5 w-2.5" />
                        <span>撤销确认</span>
                      </>
                    ) : (
                      <>
                        <Check className="h-2.5 w-2.5" />
                        <span>确认无误</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
