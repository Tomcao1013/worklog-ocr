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

function parseDecimal(num: number): { value: bigint; scale: number } {
  const str = num.toString().toLowerCase()
  const [mantissa, expPart] = str.split('e')
  const exp = expPart ? parseInt(expPart, 10) : 0
  const negative = mantissa.startsWith('-')
  const unsigned = negative ? mantissa.slice(1) : mantissa
  const [intPart, fracPart = ''] = unsigned.split('.')
  const digits = BigInt(intPart + fracPart)
  const rawScale = fracPart.length - exp
  if (rawScale >= 0) {
    return { value: negative ? -digits : digits, scale: rawScale }
  }
  return {
    value: (negative ? -digits : digits) * 10n ** BigInt(-rawScale),
    scale: 0,
  }
}

/**
 * UI-only instant preview calculation rounded to 2 decimal places (ROUND_HALF_UP).
 * Backend Decimal calculation remains the authoritative source of truth.
 */
export function computePreviewAmount(quantity: number | null, unitPrice: number | null): number | null {
  if (quantity === null || unitPrice === null) return null
  if (!Number.isFinite(quantity) || !Number.isFinite(unitPrice)) return null

  const q = parseDecimal(quantity)
  const p = parseDecimal(unitPrice)
  const product = q.value * p.value
  const totalScale = q.scale + p.scale

  if (totalScale <= 2) {
    const scaled = product * 10n ** BigInt(2 - totalScale)
    return Number(scaled) / 100
  }

  const divisor = 10n ** BigInt(totalScale - 2)
  const absProduct = product < 0n ? -product : product
  const roundedAbs = (absProduct + divisor / 2n) / divisor
  const signed = product < 0n ? -roundedAbs : roundedAbs
  return Number(signed) / 100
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
