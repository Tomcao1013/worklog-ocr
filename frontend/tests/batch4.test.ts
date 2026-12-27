import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { WorkRecord } from '../src/api/types.ts'
import { computeProcessTotalsExact, sumRecordAmountsExact, summarizeQuantitiesByUnit } from '../src/api/validation.ts'

function row(id: number, patch: Partial<WorkRecord> = {}): WorkRecord {
  return {
    id, image_id: 1, row_index: id, staff_code: 'A01', staff_name: '', workshop: '', product_spec: '甲',
    process_type: 'main', quantity: 1, unit: '条', unit_price: 1, amount: null, flags: [], daily_cells: [],
    ...patch,
  } as WorkRecord
}

test('金额逐行四舍五入后按分累加，避免浮点误差和大额小数丢失', () => {
  const line = (unit_price: number) => ({ quantity: 1, unit_price, amount: null })
  assert.equal(sumRecordAmountsExact([line(0.1), line(0.2)]), 0.3)
  assert.equal(sumRecordAmountsExact([line(1.005), line(1.005)]), 2.02)
  assert.equal(sumRecordAmountsExact([line(1e14), ...Array(10000).fill(line(0.01))]), 100000000000100)
  assert.equal(sumRecordAmountsExact([{ quantity: null, unit_price: null, amount: 2.35 }]), 2.35)
})

test('数量按单位精确合计，条和斤不混加', () => {
  const rows = [{ unit: '条', quantity: 0.1 }, { unit: '条', quantity: 0.2 }]
  assert.deepEqual(summarizeQuantitiesByUnit(rows), [{ unit: '条', total: 0.3 }])
  assert.deepEqual(summarizeQuantitiesByUnit([...rows, { unit: '斤', quantity: 2.5 }]), [
    { unit: '条', total: 0.3 }, { unit: '斤', total: 2.5 },
  ])
})

test('三工序分别对账，混合单位不提供单一数量', () => {
  const totals = computeProcessTotalsExact([
    row(1, { quantity: 2, unit_price: 0.15 }), row(2, { unit: '斤', unit_price: 0.1 }),
    row(3, { process_type: 'chemao', quantity: 3, unit_price: 0.105 }),
    row(4, { process_type: 'chengmao', quantity: 0.5, unit: '斤', unit_price: 3 }),
  ])
  assert.deepEqual(totals, {
    main: { quantity: null, quantities: [{ unit: '条', total: 2 }, { unit: '斤', total: 1 }], amount: 0.4 },
    chemao: { quantity: 3, quantities: [{ unit: '条', total: 3 }], amount: 0.32 },
    chengmao: { quantity: 0.5, quantities: [{ unit: '斤', total: 0.5 }], amount: 1.5 },
  })
})

// Node's type stripper cannot load TSX. Render the actual components in memory,
// seeding only the focused employee field since SSR has no focus events.
const dir = fileURLToPath(new URL('../src/components/workbench/', import.meta.url))
const source = readFileSync(`${dir}RecordTable.tsx`, 'utf8').replace(
  /const \[lookup, setLookup\] = useState.*?\(null\)/,
  'const [lookup, setLookup] = useState({ id: 1, field: "staff_code", above: false })',
)
const bundle = buildSync({
  stdin: { contents: `${source}\nexport { DailyCellsDrawer, consumeFocusTarget }; export { SheetHeaderCard } from './SheetHeaderCard'; export { default as PriceLibraryNotice } from './PriceLibraryNotice'`, resolveDir: dir, loader: 'tsx' },
  bundle: true, write: false, platform: 'node', packages: 'external', jsx: 'automatic', format: 'cjs',
})
const components = { exports: {} }
const focusDocument = { activeElement: null as object | null }
class TestInput {
  tagName = 'INPUT'
  focus() { focusDocument.activeElement = this }
  select() {}
}
new Function('module', 'require', 'document', 'HTMLElement', bundle.outputFiles[0].text)(
  components, createRequire(import.meta.url), focusDocument, TestInput,
)
const { RecordTable, SheetHeaderCard, PriceLibraryNotice, DailyCellsDrawer, consumeFocusTarget } = components.exports
const image = { id: 1, main_unit_price: 2, flags: [], triage_status: 'green', ocr_status: 'completed' }

test('员工支持工号、姓名及拼音匹配；只对花名册中不存在的非空工号报警', () => {
  const employees = [{ emp_code: 'A01', name: '张三' }, { emp_code: 'B02', name: '李四' }]
  const render = (staff_code: string) => renderToStaticMarkup(createElement(RecordTable, {
    mode: 'edit', scope: 'all', images: [image], activeImageId: 1, employees, records: [row(1, { staff_code })],
  }))
  for (const query of ['a0', '张', 'zhangsan', 'zs']) {
    const html = render(query)
    assert.match(html, /A01 · 张三/)
    assert.doesNotMatch(html, /B02 · 李四/)
  }
  assert.match(render('X99'), /未知工号/)
  assert.doesNotMatch(render(' A01 '), /未知工号/)
  assert.doesNotMatch(render(''), /未知工号/)
})

test('主单价同步只统计本图主加工，默认跳过改价行及手填有价行', () => {
  const ocr_snapshot = { unit_price: 1 } as WorkRecord['ocr_snapshot']
  const records = [row(1, { ocr_snapshot }), row(2, { ocr_snapshot, unit_price: 3 }), row(3),
    row(4, { unit_price: null }), row(5, { image_id: 2 }), row(6, { process_type: 'chemao' })]
  const html = renderToStaticMarkup(createElement(SheetHeaderCard, { image, records, onSyncMainPrice() {} }))
  assert.match(html, /共 4 条主加工记录（其中 2 条已人工改价）/)
  assert.match(html, /checked=""[^>]*>跳过已人工改价的 2 条/)
})

test('工价差额按同组去重、逐行舍入，保留正负号及缺量状态', () => {
  const flag = { code: 'PRICE_CONFLICT', meta: { master_price: 1.005 } }
  const records = [row(1), row(2), row(3, { process_type: 'chemao', unit_price: 2 }), row(4, { product_spec: '乙', quantity: null })]
  const recordIssues = { 1: [flag, flag], 2: [flag], 3: [flag], 4: [flag] }
  const html = renderToStaticMarkup(createElement(PriceLibraryNotice, { records, recordIssues }))
  assert.match(html, /涉及 2 条，改用标准价差额 \+¥0\.02/)
  assert.match(html, /涉及 1 条，改用标准价差额 -¥0\.99/)
  assert.match(html, /差额待核算/)
})

test('主加工 10 条 + 5 斤与车毛 15 条不能显示对账平', () => {
  const render = (unit: string) => renderToStaticMarkup(createElement(SheetHeaderCard, {
    image, records: [row(1, { quantity: 10 }), row(2, { quantity: 5, unit }),
      row(3, { process_type: 'chemao', quantity: 15 })],
  }))
  assert.match(render('条'), /对账平/)
  assert.doesNotMatch(render('斤'), /对账平/)
})

test('有未保存改动时禁用同类批量改价按钮', () => {
  const button = (hasUnsavedChanges: boolean) => {
    const html = renderToStaticMarkup(createElement(PriceLibraryNotice, {
      records: [row(1)], recordIssues: { 1: [{ code: 'PRICE_CONFLICT', meta: { master_price: 2 } }] },
      hasUnsavedChanges, onApplyStandardPrice() {},
    }))
    const match = html.match(/<button\b([^>]*)>同类 1 条改用/)
    assert.ok(match, '未找到批量改价按钮')
    return match[1]
  }
  assert.doesNotMatch(button(false), /\sdisabled=/)
  assert.match(button(true), /\sdisabled=/)
})

test('缺第 3 个日期表头仍按索引展示三格，并用完整合计计算差值和同步数量', () => {
  const html = renderToStaticMarkup(createElement(DailyCellsDrawer, {
    record: row(1, { quantity: 30, daily_cells: [10, 20, 30].map((value, col_index) => ({
      col_index, value, is_red_ink: false, is_altered: false,
    })) }),
    dateColumns: [{ col_index: 1, day_number: 2 }, { col_index: 0, day_number: 1 }],
    editable: true, onPatch() {}, onUpdateCell() {},
  }))
  assert.deepEqual([...html.matchAll(/aria-label="([^"]+)"/g)].map(m => m[1]), ['1日', '2日', '第 3 格'])
  assert.match(html, /同步日格合计 60 到行数量/)
  assert.match(html, /差值 30/)
})

test('日格精确累加小数，排除红字、空值和非有限数，并保留只有表头的列', () => {
  const html = renderToStaticMarkup(createElement(DailyCellsDrawer, {
    record: row(1, { quantity: 0.3, daily_cells: [0.1, 0.2, 99, null, Infinity].map((value, col_index) => ({
      col_index, value, is_red_ink: col_index === 2, is_altered: false,
    })) }),
    dateColumns: [{ col_index: 5, day_number: 6 }], editable: false, onPatch() {},
  }))
  assert.match(html, /日明细（6 日格）/)
  assert.match(html, /日格合计 <strong[^>]*>0\.3<\/strong>/)
  assert.doesNotMatch(html, /同步日格合计|差值/)
})

test('聚焦请求只消费一次，保存回填 ID 或行内继续编辑时不抢回工号', () => {
  const consumed = { current: null }
  const code = new TestInput()
  const quantity = new TestInput()
  const tr = { contains: (el: object) => el === code || el === quantity, scrollIntoView() {} }
  let calls = 0
  const request = (recordId: number, seq: number) => consumeFocusTarget(
    { recordId, field: 'staff_code', seq }, consumed, tr, code, () => calls++,
  )
  focusDocument.activeElement = null
  request(-1, 1)
  assert.equal(focusDocument.activeElement, code)
  assert.equal(calls, 1)
  focusDocument.activeElement = null // 保存更换行节点
  request(42, 1)
  assert.equal(focusDocument.activeElement, null)
  assert.equal(calls, 1)
  quantity.focus()
  request(42, 2)
  assert.equal(focusDocument.activeElement, quantity)
  assert.equal(calls, 2)
})
