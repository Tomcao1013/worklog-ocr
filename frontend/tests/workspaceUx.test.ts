import assert from 'node:assert/strict'
import test from 'node:test'
import { parseExportReceiptHeaders } from '../src/api/client.ts'
import { formatExportReceipt } from '../src/api/endpoints.ts'
import {
  applyOverviewPreset, buildAdminFilterParams, buildAdminListSearch, buildReturnSearch,
  clearFilterKey, getActiveFilterChips, parseAdminListSearch, parseNeighborParams, resetAdminFilters,
  saveListPosition, takeListPosition,
} from '../src/utils/reviewFilters.ts'

const exportHeaders = {
  'Content-Disposition': `attachment; filename="payroll.xlsx"; filename*=UTF-8''${encodeURIComponent('十二月 工资表.xlsx')}`,
  'X-Export-Submission-Count': '23',
  'X-Export-Employee-Count': '17',
  'X-Export-Total-Amount': '12345.60',
  'X-Export-Purpose': 'formal',
  'X-Export-Reexport': '0',
}

test('正式导出优先使用 RFC5987 中文文件名，展示实际单数、去重人数与两位小数金额', () => {
  const receipt = parseExportReceiptHeaders(new Headers(exportHeaders), 'fallback.xlsx')
  assert.deepEqual(receipt, {
    filename: '十二月 工资表.xlsx', submissionCount: 23, employeeCount: 17,
    totalAmount: 12345.6, purpose: 'formal', reexport: false,
  })
  const message = formatExportReceipt(receipt)
  assert.match(message, /十二月 工资表\.xlsx.*正式发薪工资表.*23 单.*去重 17 人.*工资总额 ¥12,345\.60/)
  assert.doesNotMatch(message, /替换/)
})

test('重导使用普通带引号的文件名并明确提醒替换旧文件', () => {
  const receipt = parseExportReceiptHeaders({
    ...exportHeaders, 'Content-Disposition': 'attachment; filename="pay;roll.csv"', 'X-Export-Reexport': '1',
  }, 'fallback.csv')
  assert.equal(receipt.filename, 'pay;roll.csv')
  assert.match(formatExportReceipt(receipt), /旧导出文件已失效，请用本次新文件替换/)
})

for (const [purpose, warning] of [
  ['mock_demo', '体验模拟演示，勿用于正式发薪'],
  ['non_approved_preview', '含未审核单据，勿直接用于正式发薪'],
]) {
  test(`${purpose} 明确提示不可直接发薪`, () => {
    const receipt = parseExportReceiptHeaders({ ...exportHeaders, 'X-Export-Purpose': purpose }, 'fallback.xlsx')
    assert.ok(formatExportReceipt(receipt).includes(warning))
  })
}

test('0 单与缺失、异常回执字段区分，不推断正式用途或金额', () => {
  const zero = parseExportReceiptHeaders({
    'x-export-submission-count': '0', 'x-export-employee-count': '0', 'x-export-total-amount': '0.00',
  }, 'empty.csv')
  assert.match(formatExportReceipt(zero), /当前范围导出 0 单.*去重 0 人.*¥0\.00/)
  const missing = parseExportReceiptHeaders({
    'content-disposition': "attachment; filename*=UTF-8''%XX", 'x-export-purpose': 'unknown',
    'x-export-submission-count': '1.5', 'x-export-employee-count': null, 'x-export-total-amount': '',
  }, 'fallback.csv')
  assert.deepEqual(missing, {
    filename: 'fallback.csv', submissionCount: null, employeeCount: null, totalAmount: null, purpose: null, reexport: false,
  })
  assert.doesNotMatch(formatExportReceipt(missing), /正式发薪工资表|0 单|¥0/)
})

const parse = (search: string) => parseAdminListSearch(new URLSearchParams(search))
test('列表定位按账号、路由和历史键隔离，仅一次性保存坐标与目标 ID', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const data = new Map<string, string>()
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    setItem: (key: string, value: string) => data.set(key, value),
    getItem: (key: string) => data.get(key) ?? null,
    removeItem: (key: string) => data.delete(key),
  } })
  try {
    saveListPosition(1, 'finance:abc', 480, 17)
    assert.deepEqual(JSON.parse([...data.values()][0]), { scrollY: 480, targetId: 17 })
    assert.equal(takeListPosition(2, 'finance:abc'), null)
    assert.equal(takeListPosition(1, 'admin:abc'), null)
    assert.equal(takeListPosition(1, 'finance:def'), null)
    saveListPosition(2, 'finance:abc', 0, 23)
    assert.deepEqual(takeListPosition(1, 'finance:abc'), { scrollY: 480, targetId: 17 })
    assert.equal(takeListPosition(1, 'finance:abc'), null)
    assert.deepEqual(takeListPosition(2, 'finance:abc'), { scrollY: 0, targetId: 23 })
  } finally {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  }
})

const businessDate = '2026-12-25'
const filtered = parse('status=rejected&keyword=A&uploader_id=5&date_field=submitted_at&date_from=2026-01-01&date_to=2026-01-03&triage=red&low_confidence_only=1&has_ocr_failed=1&export_stale_only=1&sort=work_date&order=asc&page=3')

for (const scope of ['due', 'stale'] as const) {
  test(`${scope} 列表与详情返回保留日期、范围和页码，导出只去掉分页`, () => {
    const filters = parse(`export_scope=${scope}&status=approved&date_from=${businessDate}&page=2`)
    const url = buildAdminListSearch(filters)
    assert.equal(url.get('export_scope'), scope)
    const restored = parse(buildReturnSearch(`?${url}&reviewed_id=9`))
    assert.deepEqual(restored, filters)
    const query = buildAdminFilterParams(restored)
    assert.equal(query.export_scope, scope)
    assert.equal(query.status, 'approved')
    assert.equal(query.date_from, businessDate)
    assert.ok(!('page' in query))
  })
}

test('连续审核与列表共享全部条件和排序，不把当前页当作队列边界', () => {
  for (const export_scope of ['', 'due', 'stale'] as const) {
    const filters = { ...filtered, export_scope, export_stale_only: !export_scope }
    const queue = parseNeighborParams(`?${buildAdminListSearch(filters)}`)
    assert.deepEqual(queue, buildAdminFilterParams(filters))
    assert.deepEqual(queue, {
      status: 'rejected', uploader_id: '5', keyword: 'A', date_field: 'submitted_at',
      date_from: '2026-01-01', date_to: '2026-01-03', triage: 'red', has_ocr_failed: true,
      low_confidence_only: true, sort_by: 'work_date', sort_dir: 'asc',
      export_scope: export_scope || undefined, export_stale_only: export_scope ? undefined : true,
    })
  }
})

test('新导出范围在 URL 和请求中均优先，非法范围不覆盖旧筛选', () => {
  for (const scope of ['due', 'stale'] as const) {
    const filters = parse(`export_stale_only=1&export_scope=${scope}`)
    assert.equal(filters.export_stale_only, false)
    const conflict = { ...filters, export_stale_only: true }
    assert.equal(buildAdminListSearch(conflict).toString(), `export_scope=${scope}`)
    assert.equal(buildAdminFilterParams(conflict).export_stale_only, undefined)
    assert.equal(buildAdminFilterParams(conflict).export_scope, scope)
  }
  const old = parse('export_stale_only=1&export_scope=bad')
  assert.equal(buildAdminListSearch(old).toString(), 'export_stale_only=1')
  assert.equal(buildAdminFilterParams(old).export_stale_only, true)
})

test('全局队列清掉所有限制集合的条件，保留排序与日期维度并回到第一页', () => {
  for (const [preset, status, scope] of [
    ['pending_review', 'pending_review', ''], ['rejected', 'rejected', ''],
    ['due', 'approved', 'due'], ['stale', 'approved', 'stale'], ['failed', 'all', ''],
  ] as const) {
    assert.deepEqual(applyOverviewPreset(filtered, preset, businessDate), {
      ...resetAdminFilters(), date_field: 'submitted_at', sort: 'work_date', order: 'asc',
      status, export_scope: scope, has_ocr_failed: preset === 'failed', page: 1,
    })
  }
})

test('今日提交和今日记账均按服务器业务日，分别使用提交日和记账日', () => {
  for (const [preset, field, status, scope] of [
    ['today_submitted', 'submitted_at', 'all', ''],
    ['today_pending', 'work_date', 'pending_review', ''],
    ['today_unexported', 'work_date', 'approved', 'due'],
  ] as const) {
    const next = applyOverviewPreset(parse('export_scope=stale&has_ocr_failed=1&page=4'), preset, businessDate)
    assert.deepEqual(parse(buildAdminListSearch(next)), {
      ...resetAdminFilters(), date_field: field, date_from: businessDate, date_to: businessDate,
      status, export_scope: scope, page: 1,
    })
  }
})

test('每个生效标签可以独立清除，其他条件不变；全部清除恢复全部单据', () => {
  const defaults = resetAdminFilters()
  const chips = getActiveFilterChips(filtered)
  assert.deepEqual(chips.map(c => c.key).sort(), Object.keys(filtered).filter(key => key !== 'page' && key !== 'export_scope').sort())
  let next = filtered
  for (const { key } of chips) {
    assert.deepEqual(clearFilterKey(filtered, key), { ...filtered, page: 1, [key]: defaults[key] })
    next = clearFilterKey(next, key)
  }
  assert.deepEqual(next, defaults)
  assert.equal(defaults.status, 'all')
  assert.deepEqual(getActiveFilterChips(defaults), [])
  const due = parse('export_scope=due&status=approved&page=3')
  assert.deepEqual(clearFilterKey(due, 'export_scope'), parse('status=approved'))
  assert.equal(buildAdminListSearch(defaults).toString(), '')
})
