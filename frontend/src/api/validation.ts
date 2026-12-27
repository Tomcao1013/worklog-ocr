import type { FlagSeverity, OCRSnapshot, SubmissionDetail, WorkRecord } from './types'

const SNAPSHOT_FIELDS: (keyof OCRSnapshot)[] = [
  'staff_code',
  'staff_name',
  'process_type',
  'product_spec',
  'quantity',
  'unit',
  'unit_price',
]

type DecimalInput = number | string | null | undefined

function parseDecimal(input: DecimalInput) {
  if (input == null) return null
  const match = /^([+-]?)(\d+\.?\d*|\.\d+)(?:e([+-]?\d+))?$/i.exec(String(input).trim())
  if (!match) return null
  const [, sign, mantissa, exponent = '0'] = match
  const exp = BigInt(exponent)
  // Bound powers of ten from untrusted scientific notation.
  if (exp < -10000n || exp > 10000n) return null
  const [whole, fraction = ''] = mantissa.split('.')
  const value = BigInt(sign + whole + fraction)
  const scale = BigInt(fraction.length) - exp
  return scale < 0n ? { value: value * 10n ** -scale, scale: 0n } : { value, scale }
}

/**
 * UI-only instant preview calculation rounded to 2 decimal places (ROUND_HALF_UP).
 * Backend Decimal calculation remains the authoritative source of truth.
 */
export function computePreviewAmount(quantity: number | null, unitPrice: number | null): number | null {
  const cents = computeRecordAmountCentsBigInt(quantity, unitPrice)
  return cents === null ? null : Number(`${cents}e-2`)
}

function roundToCents(value: bigint, scale: bigint): bigint {
  if (scale <= 2n) return value * 10n ** (2n - scale)
  const divisor = 10n ** (scale - 2n)
  const rounded = ((value < 0n ? -value : value) + divisor / 2n) / divisor
  return value < 0n ? -rounded : rounded
}

export function computeRecordAmountCentsBigInt(quantity: DecimalInput, unitPrice: DecimalInput): bigint | null {
  const q = parseDecimal(quantity)
  const p = parseDecimal(unitPrice)
  return q && p ? roundToCents(q.value * p.value, q.scale + p.scale) : null
}

export function parseAmountToCentsBigInt(val: DecimalInput): bigint | null {
  const amount = parseDecimal(val)
  return amount && roundToCents(amount.value, amount.scale)
}

export function formatCentsBigInt(cents: bigint, { signed = false, currency = true }: { signed?: boolean; currency?: boolean } = {}): string {
  const magnitude = cents < 0n ? -cents : cents
  const sign = cents < 0n ? '-' : signed && cents > 0n ? '+' : ''
  return `${sign}${currency ? '¥' : ''}${(magnitude / 100n).toLocaleString('zh-CN')}.${String(magnitude % 100n).padStart(2, '0')}`
}

type AmountRow = Pick<WorkRecord, 'quantity' | 'unit_price' | 'amount'>

// Round each line before adding, just as the backend does.
export function sumRecordAmountsExact(records: readonly AmountRow[]): number {
  let cents = 0n
  for (const row of records) {
    cents += computeRecordAmountCentsBigInt(row.quantity, row.unit_price) ?? parseAmountToCentsBigInt(row.amount) ?? 0n
  }
  return Number(`${cents}e-2`)
}

export function summarizeQuantitiesByUnit(records: readonly Pick<WorkRecord, 'unit' | 'quantity'>[]) {
  const sums = new Map<string, { value: bigint; scale: bigint }>()
  for (const { unit, quantity } of records) {
    const next = parseDecimal(quantity)
    if (!next) continue
    const key = unit.trim() || '条'
    const prev = sums.get(key) ?? { value: 0n, scale: 0n }
    const scale = prev.scale > next.scale ? prev.scale : next.scale
    const value = prev.value * 10n ** (scale - prev.scale) + next.value * 10n ** (scale - next.scale)
    sums.set(key, { value, scale })
  }
  return Array.from(sums, ([unit, { value, scale }]) => ({ unit, total: Number(`${value}e-${scale}`) }))
}

export function computeProcessTotalsExact(records: readonly WorkRecord[]) {
  function totals(process: WorkRecord['process_type']) {
    const rows = records.filter(row => row.process_type === process)
    const quantities = summarizeQuantitiesByUnit(rows)
    return {
      quantity: quantities.length === 1 ? quantities[0].total : null,
      quantities,
      amount: sumRecordAmountsExact(rows),
    }
  }
  return { main: totals('main'), chemao: totals('chemao'), chengmao: totals('chengmao') }
}

function numbersEqual(a: number | null | undefined, b: number | null | undefined, tol: number): boolean {
  const na = a ?? null
  const nb = b ?? null
  if (na === null && nb === null) return true
  if (na === null || nb === null) return false
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return false
  return Math.abs(na - nb) <= tol
}

export function isCellChanged(
  record: Pick<WorkRecord, keyof OCRSnapshot | 'ocr_snapshot'>,
  field: keyof OCRSnapshot,
): boolean {
  const snap = record.ocr_snapshot
  if (!snap) return false

  switch (field) {
    case 'staff_code':
    case 'staff_name':
    case 'product_spec':
    case 'unit':
      return (record[field] || '').trim() !== (snap[field] || '').trim()
    case 'process_type':
      return (record.process_type || 'main').trim() !== (snap.process_type || 'main').trim()
    case 'quantity':
      return !numbersEqual(record.quantity, snap.quantity, 1e-9)
    case 'unit_price':
      return !numbersEqual(record.unit_price, snap.unit_price, 1e-6)
  }
}

export function computeRecordManuallyEdited(
  record: Pick<WorkRecord, keyof OCRSnapshot | 'ocr_snapshot'>,
): boolean {
  if (!record.ocr_snapshot) return true
  return SNAPSHOT_FIELDS.some((field) => isCellChanged(record, field))
}

export interface IssueTarget {
  kind: 'sheet' | 'record'
  imageId: number | null
  recordId?: number
  field: string
  severity: FlagSeverity
  code: string
  message: string
}

/**
 * Collect ordered navigation targets for unresolved error/warning flags
 * directly from the backend L3 validation output on SubmissionDetail.
 */
export function collectNavigationIssues(detail: SubmissionDetail): IssueTarget[] {
  const targets: IssueTarget[] = []

  const recordsByImage = new Map<number, WorkRecord[]>()
  const orphanRecords: WorkRecord[] = []
  for (const rec of detail.records) {
    if (rec.image_id === null) {
      orphanRecords.push(rec)
    } else {
      const list = recordsByImage.get(rec.image_id) || []
      list.push(rec)
      recordsByImage.set(rec.image_id, list)
    }
  }

  for (const img of detail.images) {
    for (const flag of img.flags) {
      if (flag.resolved || flag.severity === 'info') continue
      targets.push({
        kind: 'sheet',
        imageId: img.id,
        field: flag.field,
        severity: flag.severity,
        code: flag.code,
        message: flag.message,
      })
    }

    const imgRecords = recordsByImage.get(img.id) || []
    for (const rec of imgRecords) {
      for (const flag of rec.flags) {
        if (flag.resolved || flag.severity === 'info') continue
        targets.push({
          kind: 'record',
          imageId: img.id,
          recordId: rec.id,
          field: flag.field,
          severity: flag.severity,
          code: flag.code,
          message: flag.message,
        })
      }
    }
  }

  for (const rec of orphanRecords) {
    for (const flag of rec.flags) {
      if (flag.resolved || flag.severity === 'info') continue
      targets.push({
        kind: 'record',
        imageId: null,
        recordId: rec.id,
        field: flag.field,
        severity: flag.severity,
        code: flag.code,
        message: flag.message,
      })
    }
  }

  return targets
}
