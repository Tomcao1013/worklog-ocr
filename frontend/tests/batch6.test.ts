import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { FlagItem, SubmissionDetail, WorkRecord } from '../src/api/types.ts'
import {
  applyConflictResolutions, computeFiveStateBreakdown, computeThreeWayMerge, formatLogicalBreadcrumb,
} from '../src/utils/conflictMerge.ts'

function fixture() {
  const base = {
    work_date: '2026-12-01', remark: '',
    images: [{ id: 5, sheet_no: 'A', main_unit_price: 2, resolved_sheet_flags: [] }],
    records: [{
      id: 10, image_id: 5, staff_code: '516', staff_name: '甲', quantity: 6, unit_price: 2,
      section: 'upper_main', block_index: 1, emp_label_raw: '516', note: null,
      flags: [], resolved_flags: [], is_verified: true, is_manually_edited: false, ocr_snapshot: { staff_code: '516' },
      daily_cells: [1, 2].map(col_index => ({ col_index, value: 3, is_altered: false, is_red_ink: false })),
    }],
  } as SubmissionDetail
  const local = structuredClone({ workDate: base.work_date, remark: base.remark, images: base.images, records: base.records, deletedIds: new Set<number>() })
  return { base, local, server: structuredClone(base) }
}

test('单据、图片、行、日格按字段合并，保留双方新增行和服务端元数据', () => {
  const { base, local, server } = fixture()
  local.workDate = '2026-12-02'
  server.remark = '服务端备注'
  local.images[0].sheet_no = 'B'
  server.images[0].main_unit_price = 4
  local.records[0].quantity = 8
  server.records[0].staff_name = '乙'
  server.records[0].note = local.records[0].note = '相同'
  local.records[0].daily_cells[0].value = 5
  server.records[0].daily_cells[0].id = 90
  server.records[0].daily_cells[1].value = 4
  server.records[0].ocr_evidence = { raw_label: '原标' }
  server.records.push({ ...base.records[0], id: 11 })
  local.records.push({ ...base.records[0], id: -1 })
  const inputs = structuredClone({ base, local, server })
  const result = computeThreeWayMerge(base, local, server)
  assert.equal(result.canAutoMerge, true)
  assert.deepEqual(result.conflicts, [])
  const merged = applyConflictResolutions(result, {})
  assert.equal(merged.workDate, local.workDate)
  assert.equal(merged.remark, server.remark)
  assert.deepEqual(merged.images[0], { ...server.images[0], sheet_no: 'B' })
  assert.deepEqual(merged.records.map(r => r.id), [10, 11, -1])
  assert.deepEqual(merged.records[0], { ...server.records[0], quantity: 8, daily_cells: [local.records[0].daily_cells[0], server.records[0].daily_cells[1]] })
  assert.deepEqual({ base, local, server }, inputs)
})

test('重识别复用记录 ID 或重建图片时禁止将甲的数量合入乙', () => {
  for (const key of ['ocr_generation', 'image_rev'] as const) {
    const { base, local, server } = fixture()
    base.images[0][key] = local.images[0][key] = 1
    server.images[0][key] = 2
    local.records[0].quantity = 99
    Object.assign(server.records[0], { staff_code: '517', staff_name: '乙' })
    const result = computeThreeWayMerge(base, local, server)
    assert.equal(result.canAutoMerge, false)
    assert.equal(result.blockedReason, '服务端部分图片已重新识别，为防止串行覆盖请先加载最新版本核对')
    assert.equal(result.merged, null)
    assert.throws(() => applyConflictResolutions(result, {}), /重新识别/)
  }
})

test('同 ID 工号变化只能整行选择，不拼接字段或新增重复行', () => {
  const { base, local, server } = fixture()
  local.records[0].quantity = 99
  Object.assign(server.records[0], { staff_code: '517', staff_name: '乙' })
  const result = computeThreeWayMerge(base, local, server)
  assert.equal(result.canAutoMerge, false)
  assert.deepEqual(result.conflicts.map(c => c.field), ['row'])
  const key = result.conflicts[0].key
  assert.deepEqual(applyConflictResolutions(result, { [key]: 'server' }).records, server.records)
  assert.deepEqual(applyConflictResolutions(result, { [key]: 'local' }).records, local.records)
})

test('本地工号 A→B 与另一窗口修改 A 数量 10→20 必须整行冲突', () => {
  const { base, local, server } = fixture()
  Object.assign(base.records[0], { staff_code: 'A', quantity: 10 })
  Object.assign(local.records[0], { staff_code: 'B', quantity: 10 })
  Object.assign(server.records[0], { staff_code: 'A', quantity: 20 })
  const result = computeThreeWayMerge(base, local, server)
  assert.equal(result.canAutoMerge, false)
  assert.deepEqual(result.conflicts.map(c => c.field), ['row'])
  assert.deepEqual(result.merged?.records, server.records)
  assert.deepEqual(applyConflictResolutions(result, { [result.conflicts[0].key]: 'local' }).records, local.records)
})

test('同格冲突保留三方原值，逐项选择且不能漏选', () => {
  const { base, local, server } = fixture()
  local.remark = '本地'; server.remark = '最新'
  local.images[0].sheet_no = 'B'; server.images[0].sheet_no = 'C'
  local.records[0].quantity = 7; server.records[0].quantity = 9
  local.records[0].daily_cells[1].value = 4; server.records[0].daily_cells[1].value = 6
  const result = computeThreeWayMerge(base, local, server)
  assert.equal(result.canAutoMerge, false)
  assert.deepEqual(result.conflicts.map(c => c.field), ['remark', 'sheet_no', 'quantity', 'daily_cells.2'])
  const [header, image, qty, cell] = result.conflicts
  assert.deepEqual([qty.recordId, qty.label, qty.baseValue, qty.localValue, qty.serverValue], [10, '数量', 6, 7, 9])
  assert.equal(image.imageId, 5)
  assert.throws(() => applyConflictResolutions(result, {}), /未选择/)
  const merged = applyConflictResolutions(result, { [header.key]: 'local', [image.key]: 'local', [qty.key]: 'server', [cell.key]: 'local' })
  assert.equal(merged.remark, '本地')
  assert.equal(merged.images[0].sheet_no, 'B')
  assert.equal(merged.records[0].quantity, 9)
  assert.equal(merged.records[0].daily_cells[1].value, 4)
  assert.equal(result.merged?.records[0].daily_cells[1].value, 6)
})

test('仅显式删除产生删除 ID；本地删除与服务端修改冲突可选删或留', () => {
  const { base, local, server } = fixture()
  local.records = []
  assert.deepEqual(computeThreeWayMerge(base, local, server).merged?.records, server.records)
  local.deletedIds.add(10)
  assert.deepEqual(computeThreeWayMerge(base, local, server).merged?.deletedIds, new Set([10]))
  server.records[0].note = '已改'
  const result = computeThreeWayMerge(base, local, server)
  assert.equal(result.conflicts.length, 1)
  const [conflict] = result.conflicts
  assert.equal(conflict.localValue, null)
  const deleted = applyConflictResolutions(result, { [conflict.key]: 'local' })
  assert.deepEqual(deleted.records, [])
  assert.deepEqual(deleted.deletedIds, new Set([10]))
  const kept = applyConflictResolutions(result, { [conflict.key]: 'server' })
  assert.deepEqual(kept.records, server.records)
  assert.equal(kept.deletedIds.size, 0)
})

test('服务端删行与本地修改冲突，保留时分配不重复的临时 ID', () => {
  const { base, local, server } = fixture()
  server.records = []
  assert.deepEqual(computeThreeWayMerge(base, local, server).merged?.records, [])
  local.records[0].quantity = 8
  local.records.push({ ...base.records[0], id: -1 })
  const result = computeThreeWayMerge(base, local, server)
  const [conflict] = result.conflicts
  assert.equal(conflict.serverValue, null)
  assert.deepEqual(applyConflictResolutions(result, { [conflict.key]: 'local' }).records.map(r => [r.id, r.quantity]), [[-1, 6], [-2, 8]])
  assert.deepEqual(applyConflictResolutions(result, { [conflict.key]: 'server' }).records.map(r => r.id), [-1])
})

test('写入结果未知且有未映射新增行时禁止合并和手动绕过', () => {
  const { base, local, server } = fixture()
  const options = { saveOutcomeUnknown: true }
  assert.equal(computeThreeWayMerge(base, local, server, options).canAutoMerge, true)
  local.records.push({ ...base.records[0], id: -1 })
  const result = computeThreeWayMerge(base, local, server, options)
  assert.equal(result.canAutoMerge, false)
  assert.equal(result.blockedReason, '存在写入结果未知的新增行，请先重载最新版本核对')
  assert.throws(() => applyConflictResolutions(result, {}), /写入结果未知/)
})

const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/components/workbench/WhisperCard.tsx', import.meta.url))],
  bundle: true, write: false, platform: 'node', packages: 'external', jsx: 'automatic', format: 'cjs',
})
const cardModule = { exports: {} as typeof import('../src/components/workbench/WhisperCard') }
new Function('module', 'require', bundle.outputFiles[0].text)(cardModule, createRequire(import.meta.url))
const { WhisperCard, rowEvidence } = cardModule.exports
function renderCard(kind: 'price' | 'duplicate', { records: [record], images: [image] }: SubmissionDetail) {
  return renderToStaticMarkup(createElement(WhisperCard, {
    kind, record, evidence: rowEvidence(record, image), onLocate() {}, onClose() {}, onPrice() {},
  }))
}

test('单价只允许明确可采纳的正数，原始观察和仲裁值不能绕过限制', () => {
  const { base } = fixture()
  base.records[0].ocr_evidence = {
    price_arbitration: { selected: 120, candidates: [0, 120, 3] },
    red_ink_candidates: [
      { text_raw: '120', numeric_value: 120, zone: 'spec_or_other', applicable: false, exclude_reason: '规格区' },
      { text_raw: '0', numeric_value: 0, zone: 'header_or_title', applicable: true },
      { text_raw: '3', numeric_value: 3, zone: 'in_grid' },
      { text_raw: '2.5', numeric_value: 2.5, zone: 'header_or_title', applicable: true },
    ],
  }
  const html = renderCard('price', base)
  assert.match(html, /其他纸面观察（已排除）.*120.*规格区.*「0」.*「3」/)
  assert.deepEqual(html.match(/>采纳 [^<]+/g), ['>采纳 ¥2.50'])
  const evidence = base.records[0].ocr_evidence
  evidence.price_arbitration!.applicable_candidates = []
  assert.doesNotMatch(renderCard('price', base), />采纳 /)
  evidence.price_arbitration!.applicable_candidates = evidence.red_ink_candidates
  assert.deepEqual(renderCard('price', base).match(/>采纳 [^<]+/g), ['>采纳 ¥2.50'])
})

test('旧车毛记录没有行级证据时，图片级主工序候选仅供参考', () => {
  const { base } = fixture()
  base.records[0].process_type = 'chemao'
  base.images[0].ocr_evidence = {
    red_ink_candidates: [{ text_raw: '2.5', numeric_value: 2.5, zone: 'header_or_title', applicable: true }],
  }
  const html = renderCard('price', base)
  assert.match(html, /红字「2\.5」/)
  assert.doesNotMatch(html, />采纳 /)
  base.records[0].process_type = 'main'
  assert.match(renderCard('price', base), />采纳 ¥2.50/)
})

test('主工序切换为车毛或候选工序不匹配时，原单价仅供参考', () => {
  const { base } = fixture()
  const row = base.records[0]
  row.process_type = 'main'
  row.ocr_snapshot!.process_type = 'main'
  const candidate = { text_raw: '2.5', numeric_value: 2.5, zone: 'header_or_title' as const, applicable: true }
  row.ocr_evidence = { red_ink_candidates: [candidate] }
  assert.match(renderCard('price', base), />采纳 ¥2.50/)
  row.process_type = 'chemao'
  function assertReadOnly() {
    const html = renderCard('price', base)
    assert.match(html, /已切换工序，原识别单价候选仅供参考/)
    assert.match(html, /红字「2\.5」/)
    assert.doesNotMatch(html, />采纳 /)
  }
  assertReadOnly()
  row.process_type = 'main'
  Object.assign(candidate, { process_type: 'chemao' })
  assertReadOnly()
})

test('重复单据逐项对照，隐藏无权限链接且不回退到被拒绝的旧 ID', () => {
  const { base } = fixture()
  base.images[0].flags = [{ code: 'DUPLICATE_SHEET_NO', severity: 'warning', field: 'sheet_no', message: '重复', resolved: false,
    meta: { duplicate_submission_id: 8, existing_submissions: [
      { id: 7, submission_no: 'SUB-007', work_date: '2026-12-01', status: 'approved', can_view: true },
      { id: 8, submission_no: 'SUB-008', can_view: false },
      { id: 9, submission_no: 'SUB-009' },
    ] } }]
  const html = renderCard('duplicate', base)
  assert.match(html, /target="_blank"[^>]*href="\/finance\/workbench\/7">新标签对照 SUB-007 ↗/)
  assert.match(html, /SUB-008（无权查看）/)
  assert.doesNotMatch(html, /workbench\/8/)
  assert.match(html, /workbench\/9">新标签对照 SUB-009 ↗/)
  base.images[0].flags[0].code = 'DUPLICATE_SHEET'
  base.images[0].flags[0].meta = { duplicate_submission_id: 12 }
  assert.match(renderCard('duplicate', base), /workbench\/12"/)
})

test('逻辑坐标优先使用原始证据，缺省原标、分组和日格不虚构', () => {
  const row = fixture().base.records[0]
  assert.equal(formatLogicalBreadcrumb(0, row, null), '第 1 张 · 上部主表区 · 第 1 组 · 原标「516」')
  row.ocr_evidence = { section: 'bottom_process', block_index: 2, raw_label: '516车' }
  assert.equal(formatLogicalBreadcrumb(2, row, 3), '第 3 张 · 底部工序区 · 第 2 组 · 原标「516车」 · 第 3 日格')
  row.ocr_evidence = { block_index: 0, raw_label: '' }
  assert.equal(formatLogicalBreadcrumb(-1, row), '未关联图片 · 上部主表区')
})

test('五态互斥：自动绿不冒充人工，阻断优先于未确认和已确认', () => {
  const row = fixture().base.records[0]
  const warning = { severity: 'warning', resolved: false } as FlagItem
  const confirmed = { ...warning, resolved: true }
  const records: WorkRecord[] = [
    { ...row, flags: [{ ...warning, severity: 'info' }] },
    { ...row, is_manually_edited: true },
    { ...row, flags: [confirmed], is_manually_edited: true },
    { ...row, flags: [confirmed, warning] },
    { ...row, flags: [warning, { ...warning, severity: 'error' }] },
    { ...row, ocr_snapshot: null, is_verified: false },
  ]
  const counts = computeFiveStateBreakdown(records)
  assert.deepEqual(counts, { systemClean: 1, manualVerified: 1, issuesConfirmed: 1, pendingConfirm: 2, blockingErrors: 1 })
  assert.equal(Object.values(counts).reduce((a, b) => a + b), records.length)
})
