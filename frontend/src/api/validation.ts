import type {
  BatchErrorItem,
  OCRSnapshot,
  RecordIssueItem,
  RecordIssues,
  SubmissionImage,
  ValidationThresholds,
  WorkRecord,
  WorkRecordAPI,
} from './types'

export const DEFAULT_THRESHOLDS: ValidationThresholds = {
  ocr_low_confidence: 0.85,
  workload_high_warning: 500,
}

export interface ClientValidationSummary {
  can_submit: boolean
  error_count: number
  warning_count: number
  batch_errors: BatchErrorItem[]
  /** Keyed by record.client_key */
  record_issues: Record<string, RecordIssues>
  thresholds: ValidationThresholds
}

export function apiRecordToClient(rec: WorkRecordAPI): WorkRecord {
  return {
    ...rec,
    client_key: `rec_${rec.id}`,
    workload_input: rec.workload === null || rec.workload === undefined ? '' : String(rec.workload),
  }
}

export function parseWorkloadInput(raw: string): { value: number | null; valid: boolean } {
  const trimmed = raw.trim()
  if (trimmed === '') return { value: null, valid: false }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0) return { value: null, valid: false }
  return { value: num, valid: true }
}

export function isCellChanged(
  field: 'staff_name' | 'staff_code' | 'workload' | 'unit',
  record: Pick<WorkRecord, 'staff_name' | 'staff_code' | 'workload' | 'unit' | 'ocr_snapshot'>,
): boolean {
  const snap = record.ocr_snapshot
  if (!snap) return false
  if (field === 'staff_name') return (record.staff_name || '').trim() !== (snap.staff_name || '').trim()
  if (field === 'staff_code') return (record.staff_code || '').trim() !== (snap.staff_code || '').trim()
  if (field === 'unit') return (record.unit || '').trim() !== (snap.unit || '').trim()
  if (field === 'workload') {
    const a = record.workload
    const b = snap.workload
    if (a === null && b === null) return false
    if (a === null || b === null) return true
    return Math.abs(a - b) > 1e-9
  }
  return false
}

export function computeRecordManuallyEdited(
  record: Pick<WorkRecord, 'staff_name' | 'staff_code' | 'workload' | 'unit'>,
  snapshot: OCRSnapshot | null,
): boolean {
  if (!snapshot) return true
  return (
    (record.staff_name || '').trim() !== (snapshot.staff_name || '').trim() ||
    (record.staff_code || '').trim() !== (snapshot.staff_code || '').trim() ||
    (record.unit || '').trim() !== (snapshot.unit || '').trim() ||
    (record.workload === null ? snapshot.workload !== null : snapshot.workload === null || Math.abs(record.workload - snapshot.workload) > 1e-9)
  )
}

export function validateClientSubmission(
  images: SubmissionImage[],
  records: WorkRecord[],
  thresholds: ValidationThresholds = DEFAULT_THRESHOLDS,
): ClientValidationSummary {
  const batch_errors: BatchErrorItem[] = []
  if (images.length === 0) {
    batch_errors.push({ code: 'no_images', message: '至少需要上传 1 张单据原图' })
  }
  if (records.length === 0) {
    batch_errors.push({ code: 'no_records', message: '至少需要包含 1 条工作量明细' })
  }

  const imageIndexMap = new Map<number, number>()
  images.forEach((img, idx) => imageIndexMap.set(img.id, idx + 1))

  const codeLocations = new Map<string, { clientKey: string; label: string }[]>()
  records.forEach((rec, idx) => {
    const norm = (rec.staff_code || '').trim().toUpperCase()
    if (norm) {
      const imgNum = rec.image_id !== null ? imageIndexMap.get(rec.image_id) : undefined
      const label = imgNum ? `图${imgNum}第${idx + 1}行` : `第${idx + 1}行`
      const list = codeLocations.get(norm) || []
      list.push({ clientKey: rec.client_key, label })
      codeLocations.set(norm, list)
    }
  })

  const record_issues: Record<string, RecordIssues> = {}
  let error_count = batch_errors.length
  let warning_count = 0

  records.forEach((rec) => {
    const errors: RecordIssueItem[] = []
    const warnings: RecordIssueItem[] = []

    if (!(rec.staff_name || '').trim()) {
      errors.push({ field: 'staff_name', code: 'empty_staff_name', message: '工作人员姓名不能为空' })
    }
    if (!(rec.staff_code || '').trim()) {
      errors.push({ field: 'staff_code', code: 'empty_staff_code', message: '工作人员编号不能为空' })
    }

    const parsed = parseWorkloadInput(rec.workload_input)
    if (!parsed.valid || parsed.value === null) {
      errors.push({ field: 'workload', code: 'invalid_workload', message: '工作量必须为非负数字' })
    }

    const norm = (rec.staff_code || '').trim().toUpperCase()
    if (norm) {
      const locs = codeLocations.get(norm) || []
      if (locs.length > 1) {
        const others = locs
          .filter((l) => l.clientKey !== rec.client_key)
          .map((l) => l.label)
          .join('、')
        warnings.push({
          field: 'staff_code',
          code: 'duplicate_staff_code',
          message: `编号 ${rec.staff_code.trim()} 重复（另见 ${others}）`,
        })
      }
    }

    if (rec.confidence !== null && rec.confidence < thresholds.ocr_low_confidence) {
      warnings.push({
        field: 'confidence',
        code: 'low_confidence',
        message: `OCR 置信度偏低（${Math.round(rec.confidence * 100)}%），建议优先对照原图`,
      })
    }

    if (parsed.valid && parsed.value !== null) {
      if (parsed.value === 0) {
        warnings.push({ field: 'workload', code: 'zero_workload', message: '工作量为 0，请确认' })
      } else if (parsed.value > thresholds.workload_high_warning) {
        warnings.push({
          field: 'workload',
          code: 'high_workload',
          message: `工作量超过提醒阈值（${thresholds.workload_high_warning}），请核对`,
        })
      }
    }

    if (errors.length > 0 || warnings.length > 0) {
      record_issues[rec.client_key] = { errors, warnings }
      error_count += errors.length
      warning_count += warnings.length
    }
  })

  return {
    can_submit: error_count === 0,
    error_count,
    warning_count,
    batch_errors,
    record_issues,
    thresholds,
  }
}
