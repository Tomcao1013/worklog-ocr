import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { createElement } from 'react'
import { computeRecordAmountCentsBigInt, formatCentsBigInt, parseAmountToCentsBigInt } from '../src/api/validation.ts'
import { renderToStaticMarkup } from 'react-dom/server'
import { clearRecentlyReviewed, pushRecentlyReviewed, readRecentlyReviewed, removeRecentlyReviewed } from '../src/utils/recentlyReviewed.ts'
import { buildAdminFilterParams, buildAdminListSearch, parseAdminListSearch } from '../src/utils/reviewFilters.ts'

import { buildSettingsUpdatePayload } from '../src/utils/settings.ts'

test('仅填写新 API Key 时附带原接口地址及版本', () => {
  const common = { group: 'ocr', label: '', description: '', constraints: {}, source: 'db', has_value: true } as const
  const url = { key: 'ocr.api_base_url', value: 'https://original.test/v1', version: 7 }
  const key = { key: 'ocr.api_key', value: 'new-secret', version: 2 }
  const items = [
    { ...common, ...url, value_type: 'str', is_secret: false },
    { ...common, ...key, value: '***', value_type: 'secret', is_secret: true },
  ] as const
  const draft = { values: { [key.key]: key.value }, cleared: {} }
  assert.deepEqual(buildSettingsUpdatePayload([...items], draft).items, [key, url])
})

test('最近审核按管理员隔离，同一单号的删除和清空不影响其他账号', t => {
  const storage = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  })
  const a = { id: 1, submission_no: 'S1', action: 'reject', at: '2026-01-01' } as const
  const b = { ...a, action: 'approve' } as const
  pushRecentlyReviewed(a, 101)
  assert.deepEqual(readRecentlyReviewed(102), [])
  pushRecentlyReviewed(b, 102)
  assert.deepEqual(readRecentlyReviewed(101), [a])
  removeRecentlyReviewed(1, 101)
  assert.deepEqual(readRecentlyReviewed(101), [])
  pushRecentlyReviewed(a, 101)
  clearRecentlyReviewed(101)
  assert.deepEqual(readRecentlyReviewed(101), [])
  assert.deepEqual(readRecentlyReviewed(102), [b])
})

test('分流、低置信与导出过期条件往返 URL 后保留在批量导出参数中', () => {
  for (const triage of ['red', 'yellow', 'green']) {
    const filters = parseAdminListSearch(new URLSearchParams(`triage=${triage}&low_confidence_only=true&export_stale_only=1&page=3`))
    const restored = parseAdminListSearch(buildAdminListSearch(filters))
    assert.deepEqual(restored, filters)
    const params = buildAdminFilterParams(restored)
    assert.equal(params.triage, triage)
    assert.equal(params.low_confidence_only, true)
    assert.equal(params.export_stale_only, true)
    assert.ok(!('page' in params))
  }
  const empty = parseAdminListSearch(new URLSearchParams('triage=bad&low_confidence_only=0&export_stale_only=false'))
  assert.equal(buildAdminListSearch(empty).toString(), '')
  assert.equal(buildAdminFilterParams(empty).export_stale_only, undefined)
})

// Node 不能直接加载 TSX；沿用 batch4 的内存打包方式，仅在测试中导出审核页计算函数。
const dir = fileURLToPath(new URL('../src/pages/admin/', import.meta.url))
const source = readFileSync(`${dir}AdminReviewPage.tsx`, 'utf8')
const bundle = buildSync({
  stdin: { contents: `${source}\nexport { summarize, money, approvalRisks, ExportStatus }; export { auditDiffRows } from './AdminAuditLogsPage'; export { RecordTable } from '../../components/workbench/RecordTable'`, resolveDir: dir, loader: 'tsx' },
  bundle: true, write: false, platform: 'node', packages: 'external', jsx: 'automatic', format: 'cjs',
})
const components = { exports: {} }
new Function('module', 'require', bundle.outputFiles[0].text)(components, createRequire(import.meta.url))
const { RecordTable, summarize, money, approvalRisks, ExportStatus, auditDiffRows } = components.exports

test('只读表格同格双行展示现值与划线原值，手工新增行单独标记', () => {
  const row = { id: 1, image_id: 1, row_index: 1, staff_code: 'A01', staff_name: '张三', workshop: '', product_spec: '甲', process_type: 'main', quantity: 2, unit: '条', unit_price: 1, amount: null, flags: [], daily_cells: [], is_manually_edited: true }
  const html = renderToStaticMarkup(createElement(RecordTable, {
    mode: 'readonly', scope: 'all', activeImageId: 1, images: [{ id: 1, flags: [], ocr_status: 'completed' }],
    records: [{ ...row, ocr_snapshot: { ...row, staff_name: '张山' } }, { ...row, id: 2, row_index: 2, ocr_snapshot: null }],
  }))
  const cell = html.split('</td>').find(part => part.includes('原 张山'))
  assert.match(cell ?? '', /张三.*block.*line-through.*原 张山/)
  assert.equal(html.match(/手增/g)?.length, 1)
})

test('Delta Ribbon 以 BigInt 分累计，超过安全整数仍保留手增一分及负差额', () => {
  const large = { quantity: 1, unit_price: 1e14 }
  const summary = summarize([{ ...large, ocr_snapshot: large }, { quantity: 1, unit_price: 0.01, ocr_snapshot: null }])
  assert.equal(summary.original, 10000000000000000n)
  assert.equal(summary.current, 10000000000000001n)
  assert.equal(summary.net, 1n)
  assert.equal(money(summary.net, true), '+¥0.01')
  assert.equal(summarize([{ quantity: 1, unit_price: 0.2, ocr_snapshot: { quantity: 1, unit_price: 1.005 } }]).net, -81n)
})

test('删除 OCR 明细仍按图片原额显示负差额并要求签收', () => {
  const images = [{ id: 1, ocr_original_amount: '300.00', flags: [] }]
  const row = { image_id: 1, quantity: 1, unit_price: 100, flags: [] }
  const records = [{ ...row, ocr_snapshot: row }]
  const detail = { images, records, validation: { sheet_issues: {}, record_issues: {} } }
  const summary = summarize(records, images)
  assert.equal(summary.original, 30000n)
  assert.equal(summary.net, -20000n)
  assert.equal(money(summary.net, true), '-¥200.00')
  assert.deepEqual(approvalRisks(detail, summary.net).requiredRiskKeys, ['MANUAL_AMOUNT_DELTA'])
  assert.equal(summarize([], [{ id: 1, ocr_original_amount: '100000000000010.01' }]).net, -10000000000001001n)
})

test('超安全整数的单行金额相差一分，按绝对值定位更大的负异动', () => {
  const large = { quantity: '1000', unit_price: '100000000000.01' }
  assert.equal(computeRecordAmountCentsBigInt(large.quantity, large.unit_price), 10000000000001000n)
  assert.equal(parseAmountToCentsBigInt('-100000000000010.005'), -10000000000001001n)
  assert.equal(parseAmountToCentsBigInt('1.005e-2'), 1n)
  assert.equal(parseAmountToCentsBigInt('1.2.3'), null)
  const decrease = { quantity: 0, unit_price: 1, ocr_snapshot: { quantity: '1', unit_price: '100000000000010.01' } }
  const summary = summarize([{ ...large, ocr_snapshot: null }, decrease])
  assert.equal(summary.original, 10000000000001001n)
  assert.equal(summary.current, 10000000000001000n)
  assert.equal(summary.net, -1n)
  assert.equal(summary.target, decrease)
  assert.equal(summary.largest, -10000000000001001n)
  assert.equal(money(summary.largest, true), '-¥100,000,000,000,010.01')
  assert.equal(formatCentsBigInt(summary.current, { signed: true, currency: false }), '+100,000,000,000,010.00')
  assert.equal(summarize([{ amount: '100000000000010.01' }]).current, summary.original)
})

test('审批仅签收去重的未解决 warning 键与非零整单净变动', () => {
  const warning = { severity: 'warning', code: 'PRICE_CONFLICT', message: '工价冲突' }
  const detail = {
    images: [{ id: 1 }], records: [{ id: 2, image_id: 1, row_index: 0, staff_name: '甲' }],
    validation: {
      sheet_issues: { 1: [warning, { ...warning, code: 'SHEET_WARNING' }] },
      record_issues: { 2: [warning, { ...warning, code: 'ROW_WARNING' },
        { ...warning, code: 'LOW_CONFIDENCE', resolved: true },
        { ...warning, code: 'ROW_SUM_MISMATCH', severity: 'error' },
        { ...warning, code: 'RATE_NOT_IN_MASTER', severity: 'info' }] },
    },
  }
  const codes = ['PRICE_CONFLICT', 'ROW_WARNING', 'SHEET_WARNING']
  assert.deepEqual(approvalRisks(detail, 0n).requiredRiskKeys, codes)
  assert.deepEqual(approvalRisks(detail, -1n).requiredRiskKeys, ['MANUAL_AMOUNT_DELTA', ...codes])
})

test('详情导出状态优先显示旧导出失效，重导后才显示已导出', () => {
  const exported_at = '2026-01-01T00:00:00Z'
  const render = submission => renderToStaticMarkup(createElement(ExportStatus, { submission }))
  const stale = render({ exported_at, export_stale: true })
  assert.match(stale, /旧导出已失效（需重导）/)
  assert.doesNotMatch(stale, /已导出/)
  assert.match(render({ export_stale: true }), /旧导出已失效/)
  assert.match(render({ exported_at, export_stale: false }), /已导出/)
  assert.equal(render({}), '')
})

test('审计详情翻译状态、角色、布尔值和业务字段，保留未知值', () => {
  assert.deepEqual(auditDiffRows({ from: 'pending_review', to: 'approved', role: { from: 'finance', to: 'admin' }, is_active: { before: false, after: true } }), [
    { field: '状态', before: '待审核', after: '已通过' },
    { field: '角色', before: '财务', after: '管理员' },
    { field: '是否启用', before: '否', after: '是' },
  ])
  assert.deepEqual(auditDiffRows({ before: { unit_price: 0, x: 'a' }, after: { unit_price: 2, x: 'b' } }), [
    { field: '单价', before: '0', after: '2' }, { field: 'x', before: 'a', after: 'b' },
  ])
})
