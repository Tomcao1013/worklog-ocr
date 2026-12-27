import type { DailyCell, SubmissionDetail, SubmissionImage, WorkRecord } from '../api/types'

export interface MergeDraft {
  workDate: string
  remark: string
  images: SubmissionImage[]
  records: WorkRecord[]
  deletedIds: Set<number>
}

export interface CellConflict {
  key: string
  recordId: number | null
  imageId?: number
  field: string
  label: string
  baseValue: unknown
  localValue: unknown
  serverValue: unknown
}

export interface MergeResult {
  canAutoMerge: boolean
  blockedReason?: string
  conflicts: CellConflict[]
  merged: MergeDraft | null
}

const imageFields = {
  sheet_no: '单号', normalized_product: '品名', main_unit_price: '单价', resolved_sheet_flags: '已处理问题',
}
const rowFields = {
  staff_code: '工号', staff_name: '姓名', workshop: '车间', process_type: '工序', product_spec: '规格',
  quantity: '数量', quantity_source: '数量来源', unit: '单位', unit_price: '单价', is_verified: '已核对',
  note: '备注', resolved_flags: '已处理问题', is_altered: '涂改', emp_label_raw: '原标',
  section: '区段', block_index: '组别', image_id: '所属图片',
}

function byId<T extends { id: number }>(items: T[]) {
  return new Map(items.map(item => [item.id, item]))
}

function byColumn(row: WorkRecord) {
  return new Map(row.daily_cells.map(cell => [cell.col_index, cell]))
}

// 日格保存后可能重建主键；确认码的顺序也不是用户修改。
function comparable(value: unknown) {
  if (Array.isArray(value)) return JSON.stringify([...value].sort())
  if (value && typeof value === 'object' && 'col_index' in value) {
    const c = value as DailyCell
    return JSON.stringify([c.col_index, c.value, c.raw_text, c.day_number, c.date_header_raw, c.is_altered, c.is_red_ink])
  }
  return value ?? null
}

function rowChanged(base: WorkRecord, row: WorkRecord) {
  const cells = byColumn(row)
  return (Object.keys(rowFields) as (keyof typeof rowFields)[]).some(k => comparable(base[k]) !== comparable(row[k])) ||
    base.daily_cells.length !== cells.size || base.daily_cells.some(c => comparable(c) !== comparable(cells.get(c.col_index)))
}

export function computeThreeWayMerge(
  base: SubmissionDetail, local: MergeDraft, server: SubmissionDetail, options?: { saveOutcomeUnknown?: boolean },
): MergeResult {
  const blocked = (blockedReason: string): MergeResult => ({ canAutoMerge: false, blockedReason, conflicts: [], merged: null })
  if (options?.saveOutcomeUnknown && local.records.some(row => row.id < 0)) {
    return blocked('存在写入结果未知的新增行，请先重载最新版本核对')
  }
  const conflicts: CellConflict[] = []
  function pick<T>(field: string, label: string, original: T, ours: T, theirs: T, recordId: number | null = null, imageId?: number): T {
    if (comparable(ours) === comparable(original) || comparable(ours) === comparable(theirs)) return theirs
    if (comparable(theirs) === comparable(original)) return ours
    const scope = recordId != null ? `record:${recordId}` : imageId != null ? `image:${imageId}` : 'submission'
    conflicts.push({ key: `${scope}:${field}`, recordId, imageId, field, label, baseValue: original, localValue: ours, serverValue: theirs })
    return theirs
  }

  const workDate = pick('work_date', '工作日期', base.work_date, local.workDate, server.work_date)
  const remark = pick('remark', '备注', base.remark, local.remark, server.remark)
  const baseImages = byId(base.images)
  const localImages = byId(local.images)
  const serverImages = byId(server.images)
  for (const img of base.images) {
    const latest = serverImages.get(img.id)
    if (latest && (latest.ocr_generation !== img.ocr_generation || latest.image_rev !== img.image_rev)) {
      return blocked('服务端部分图片已重新识别，为防止串行覆盖请先加载最新版本核对')
    }
  }
  const imageKeys = Object.keys(imageFields) as (keyof typeof imageFields)[]
  for (const img of local.images) {
    const old = baseImages.get(img.id)
    if (old && !serverImages.has(img.id) && imageKeys.some(k => comparable(old[k]) !== comparable(img[k]))) {
      return blocked('本地修改的图片已被删除，请先重载最新版本核对')
    }
  }
  const images = server.images.map(img => {
    const old = baseImages.get(img.id)
    const ours = localImages.get(img.id)
    const next = { ...img }
    if (old && ours) for (const k of imageKeys) {
      const value = pick(k, imageFields[k], old[k], ours[k], img[k], null, img.id)
      if (value !== img[k]) Object.assign(next, { [k]: value })
    }
    return next
  })

  const originals = byId(base.records)
  const edits = byId(local.records)
  const latest = byId(server.records)
  const records: WorkRecord[] = []
  const deletedIds = new Set<number>()
  for (const id of new Set([...latest.keys(), ...originals.keys(), ...edits.keys()])) {
    const old = originals.get(id)
    // 只有显式删除才可生成 deleted_record_ids，缺失行不能推断为删除。
    const ours = local.deletedIds.has(id) ? undefined : edits.get(id) ?? old
    const theirs = latest.get(id)
    if (!old) {
      if (theirs) records.push(theirs)
      else if (ours) {
        if (id > 0 || (ours.image_id != null && !serverImages.has(ours.image_id))) {
          return blocked('新增行或所属图片已失效，请先重载最新版本核对')
        }
        records.push(ours)
      }
      continue
    }
    if (!ours || !theirs) {
      const remaining = ours ?? theirs
      if (remaining && rowChanged(old, remaining)) {
        if (ours && ours.image_id != null && !serverImages.has(ours.image_id)) {
          return blocked('本地修改的记录所属图片已被删除，请先重载最新版本核对')
        }
        pick('row', '删行与修改', old, ours ?? null, theirs ?? null, id)
        if (theirs) records.push(theirs)
      } else if (theirs) deletedIds.add(id)
      continue
    }
    if (old.staff_code !== ours.staff_code || old.staff_code !== theirs.staff_code) {
      conflicts.push({ key: `record:${id}:row`, recordId: id, field: 'row', label: '工号已变化，请核对整行',
        baseValue: old, localValue: ours, serverValue: theirs })
      records.push(theirs)
      continue
    }
    const next = { ...theirs }
    for (const k of Object.keys(rowFields) as (keyof typeof rowFields)[]) {
      const value = pick(k, rowFields[k], old[k], ours[k], theirs[k], id)
      if (value !== theirs[k]) Object.assign(next, { [k]: value })
    }
    const before = byColumn(old), left = byColumn(ours), right = byColumn(theirs)
    next.daily_cells = []
    for (const col of new Set([...left.keys(), ...right.keys()])) {
      const cell = pick(`daily_cells.${col}`, `第 ${col} 日格`, before.get(col), left.get(col), right.get(col), id)
      if (cell) next.daily_cells.push(cell)
    }
    next.daily_cells.sort((a, b) => a.col_index - b.col_index)
    records.push(next)
  }
  return { canAutoMerge: conflicts.length === 0, conflicts, merged: { workDate, remark, images, records, deletedIds } }
}

/** choices 按 CellConflict.key 索引；未明确选择时禁止提交。 */
export function applyConflictResolutions(result: MergeResult, choices: Record<string, 'local' | 'server'>): MergeDraft {
  if (!result.merged) throw new Error(result.blockedReason)
  const draft = structuredClone(result.merged)
  const rows = byId(draft.records)
  const images = byId(draft.images)
  let nextId = Math.min(0, ...rows.keys()) - 1
  for (const { key, field, recordId, imageId, localValue } of result.conflicts) {
    if (choices[key] === 'server') continue
    if (choices[key] !== 'local') throw new Error(`未选择冲突项：${key}`)
    if (field === 'row') {
      if (localValue == null) {
        draft.deletedIds.add(recordId!)
        rows.delete(recordId!)
      } else if (rows.has(recordId!)) {
        rows.set(recordId!, localValue as WorkRecord)
      } else {
        // 服务端已删除的行只能作为新行恢复。
        rows.set(nextId, { ...(localValue as WorkRecord), id: nextId })
        nextId--
      }
    } else if (recordId != null) {
      const row = rows.get(recordId)!
      if (field.startsWith('daily_cells.')) {
        const col = Number(field.split('.')[1])
        row.daily_cells = row.daily_cells.filter(c => c.col_index !== col)
        if (localValue) row.daily_cells.push(localValue as DailyCell)
        row.daily_cells.sort((a, b) => a.col_index - b.col_index)
      } else Object.assign(row, { [field]: localValue })
    } else if (imageId != null) Object.assign(images.get(imageId)!, { [field]: localValue })
    else if (field === 'work_date') draft.workDate = localValue as string
    else draft.remark = localValue as string
  }
  draft.records = [...rows.values()]
  return draft
}

/** 图片沿用工作台的零基下标；组号和日格沿用 OCR 的一基编号。 */
export function formatLogicalBreadcrumb(imageIndex: number, record: WorkRecord, dayIndex?: number | null): string {
  const evidence = record.ocr_evidence
  const section = evidence?.section ?? record.section
  const block = evidence?.block_index ?? record.block_index
  const raw = (evidence?.raw_label ?? record.emp_label_raw).trim()
  const parts = [imageIndex >= 0 ? `第 ${imageIndex + 1} 张` : '未关联图片']
  if (section === 'bottom_process') parts.push('底部工序区')
  if (section === 'upper_main') parts.push('上部主表区')
  if (block > 0) parts.push(`第 ${block} 组`)
  if (raw) parts.push(`原标「${raw}」`)
  if (dayIndex != null && dayIndex > 0) parts.push(`第 ${dayIndex} 日格`)
  return parts.join(' · ')
}

export function computeFiveStateBreakdown(records: WorkRecord[]) {
  const counts = { systemClean: 0, manualVerified: 0, issuesConfirmed: 0, pendingConfirm: 0, blockingErrors: 0 }
  for (const row of records) {
    const issues = row.flags.filter(f => f.severity !== 'info')
    if (issues.some(f => f.severity === 'error' && !f.resolved)) counts.blockingErrors++
    else if (issues.some(f => !f.resolved)) counts.pendingConfirm++
    else if (issues.length || row.resolved_flags.length) counts.issuesConfirmed++
    // OCR 可自动勾选绿色行，单凭 is_verified 不能认定人工核对。
    else if (row.ocr_snapshot && !row.is_manually_edited) counts.systemClean++
    else if (row.is_verified) counts.manualVerified++
    else counts.pendingConfirm++
  }
  return counts
}
