import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildSettingsUpdatePayload } from '../src/utils/settings.ts'
import { testAliasRule, validateAliasPattern } from '../src/utils/aliasRuleTester.ts'
import {
  LruBlobCache, clientPointToNorm1000, computeSpotlightViewport, hitTestRecordBbox, isValidBboxNorm,
  isEvidenceCurrentForImage, resolveLowConfidenceCellCol,
} from '../src/utils/imageCacheLru.ts'

// Exercise the actual TSX helpers without adding test-only exports to the pages.
function loadReviewModule(path: string, names: string) {
  const url = new URL(`../src/${path}.tsx`, import.meta.url)
  const bundle = buildSync({
    stdin: { contents: `${readFileSync(url, 'utf8')}\nexport { ${names} }`, resolveDir: fileURLToPath(new URL('.', url)), loader: 'tsx' },
    bundle: true, write: false, platform: 'node', packages: 'external', jsx: 'automatic', format: 'cjs',
  })
  const mod = { exports: {} }
  new Function('module', 'require', bundle.outputFiles[0].text)(mod, createRequire(import.meta.url))
  return mod.exports
}

test('金额和稀疏日格独立插旗，退回后按列定位并只比较被标记的值', () => {
  const { makeCellPin } = loadReviewModule('pages/admin/AdminReviewPage', 'makeCellPin')
  const { annotationValue } = loadReviewModule('pages/finance/FinanceWorkbenchPage', 'annotationValue')
  const { RecordTable, DailyCellsDrawer, mapFieldNameToFocusField, consumeFocusTarget } = loadReviewModule(
    'components/workbench/RecordTable', 'DailyCellsDrawer, consumeFocusTarget',
  )
  const row = { id: 3, image_id: 8, row_index: 1, staff_code: 'A', staff_name: '甲', product_spec: '乙',
    process_type: 'main', unit: '件', quantity: 1, unit_price: 1.005, amount: null, flags: [],
    daily_cells: [{ col_index: 10, value: 4 }, { col_index: 1, value: 0, is_red_ink: true }, { col_index: 2, value: 8 }] }
  const props = { mode: 'readonly', scope: 'all', images: [{ id: 8, flags: [], ocr_status: 'completed' }], records: [row] }
  const render = (onPinCellIssue?: () => void) => renderToStaticMarkup(createElement(RecordTable, { ...props, onPinCellIssue }))
  assert.doesNotMatch(render(), /标注金额/)
  assert.match(render(() => {}), /标注金额/)
  const pins = [makeCellPin(row, 'amount', '金额')]
  const html = renderToStaticMarkup(createElement(DailyCellsDrawer, {
    record: row, dateColumns: [{ col_index: 10, raw_text: '3日' }, { col_index: 1, day_number: 14 }], editable: false,
    pin(field: string, label: string) { pins.push(makeCellPin(row, field, label)); return null },
  }))
  assert.doesNotMatch(html, /<input/)
  assert.deepEqual([...html.matchAll(/data-daily-col="(\d+)"/g)].map(m => m[1]), ['1', '2', '10'])
  assert.match(html, /title="第 2 格"/)
  assert.deepEqual(pins.map(p => p.key), ['3:amount', '3:daily_cells.1', '3:daily_cells.2', '3:daily_cells.10'])
  const [amount, red, second, day] = JSON.parse(JSON.stringify(pins.map(p => p.annotation)))
  assert.deepEqual(day, { image_id: 8, record_id: 3, field: 'daily_cells.10', message: day.message })
  assert.match(red.message, /日格 1（14日）.*当前 红字单价 0/)
  assert.match(second.message, /日格 2（第 2 格）.*当前 8/)
  assert.match(day.message, /日格 10（3日）.*当前 4/)
  assert.match(amount.message, /¥1\.01/)
  assert.equal(annotationValue(amount, [], [{ ...row, quantity: 2 }]), '¥2.01')
  assert.equal(annotationValue(red, [], [row]), '红字单价 0')
  assert.equal(annotationValue(second, [], [row]), '8')
  assert.equal(annotationValue(day, [], [{ ...row, daily_cells: [{ col_index: 10, value: 4 }] }]), '4')
  assert.equal(annotationValue(day, [], [{ ...row, daily_cells: [{ col_index: 10, value: 0 }] }]), '0')
  assert.equal(mapFieldNameToFocusField('daily_cells'), 'daily_cells')
  assert.equal(mapFieldNameToFocusField('daily_cells.7x'), undefined)

  const previous = globalThis.document
  const doc = { activeElement: null }
  globalThis.document = doc
  try {
    const focusable = () => ({ focus() { doc.activeElement = this } })
    const cell = (input = null) => ({ ...focusable(), scrollIntoView() {}, querySelector: () => input })
    const secondInput = focusable(), lastInput = focusable()
    const cells = new Map([['[data-amount]', cell()], ['[data-daily-col="1"]', cell()],
      ['[data-daily-col="2"]', cell(secondInput)], ['[data-daily-col="10"]', cell(lastInput)]])
    const tr = { querySelector: (s: string) => cells.get(s), nextElementSibling: { querySelector: (s: string) => cells.get(s) } }
    for (const [ann, expected] of [[amount, cells.get('[data-amount]')], [red, cells.get('[data-daily-col="1"]')], [second, secondInput], [day, lastInput]]) {
      consumeFocusTarget({ recordId: row.id, field: mapFieldNameToFocusField(ann.field), seq: 1 }, { current: null }, tr)
      assert.equal(doc.activeElement, expected)
    }
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
})

test('无表头和日格时，财务占位与审核插旗均使用第 1 至 10 格', () => {
  const { DailyCellsDrawer } = loadReviewModule('components/workbench/RecordTable', 'DailyCellsDrawer')
  const props = { record: { daily_cells: [], quantity: null }, dateColumns: [] }
  const html = renderToStaticMarkup(createElement(DailyCellsDrawer, { ...props, editable: true }))
  const columns = Array.from({ length: 10 }, (_, i) => i + 1)
  assert.deepEqual([...html.matchAll(/data-daily-col="(\d+)"/g)].map(m => Number(m[1])), columns)
  assert.deepEqual([...html.matchAll(/aria-label="([^"]+)"/g)].map(m => m[1]), columns.map(n => `第 ${n} 格`))
  const pins: string[] = []
  renderToStaticMarkup(createElement(DailyCellsDrawer, { ...props, editable: false,
    pin(field: string, label: string) { pins.push(`${field}:${label}`); return null },
  }))
  assert.deepEqual(pins, columns.map(n => `daily_cells.${n}:日格 ${n}（第 ${n} 格）`))
})

test('eight-image LRU refreshes the active image and releases each discarded URL exactly once', () => {
  const cache = new LruBlobCache()
  const released: string[] = []
  const release = ({ url }: { url: string }, key: number) => released.push(`${key}:${url}`)
  for (let i = 1; i <= 8; i++) cache.set(i, { url: `blob:${i}` }, release)
  assert.equal(cache.get(1)?.url, 'blob:1')
  cache.set(9, { url: 'blob:9' }, release)
  assert.equal(cache.size, 8)
  assert.equal(cache.get(2), undefined)
  assert.deepEqual(cache.keys(), [3, 4, 5, 6, 7, 8, 1, 9])
  cache.set(3, { url: 'blob:new' }, release)
  cache.set(3, { url: 'blob:new' }, release)
  cache.delete(4, release)
  cache.delete(4, release)
  assert.deepEqual(released, ['2:blob:2', '3:blob:3', '4:blob:4'])
  cache.pruneNotIn(new Set([1, 3]), release)
  assert.deepEqual(cache.keys(), [1, 3])
  cache.clear(release)
  cache.clear(release)
  assert.equal(cache.size, 0)
  assert.deepEqual(released.slice(3), ['5:blob:5', '6:blob:6', '7:blob:7', '8:blob:8', '9:blob:9', '1:blob:1', '3:blob:new'])
})

test('bbox_norm requires four finite ordered coordinates inside the image', () => {
  assert.ok(isValidBboxNorm([0, 0, 1000, 1000]))
  for (const box of [null, {}, [1, 2, 3], [0, 0, 1, 2, 3], [-1, 0, 1, 2], [0, 0, 1001, 2],
    [0, 0, 2, 1001], [1, 0, 1, 2], [0, 2, 1, 1], [0, NaN, 1, 2], [0, 0, Infinity, 2], ['0', 0, 1, 2]]) {
    assert.equal(isValidBboxNorm(box), false)
  }
})

test('image click coordinates undo each quarter turn on a non-square image', () => {
  for (const [angle, x, y] of [[0, 250, 100], [90, 100, 750], [180, 750, 900], [270, 900, 250]]) {
    assert.deepEqual(clientPointToNorm1000(100, 20, 400, 200, angle), [x, y])
  }
  assert.equal(clientPointToNorm1000(-1, 20, 400, 200, 0), null)
  assert.equal(clientPointToNorm1000(0, 0, 0, 200, 90), null)
})

test('hit testing prefers the smallest exact overlap before nearby boxes', () => {
  const rows: Array<{ id: number; bbox: [number, number, number, number] }> = [
    { id: 1, bbox: [100, 100, 800, 300] }, { id: 2, bbox: [200, 150, 300, 200] },
  ]
  assert.equal(hitTestRecordBbox(250, 180, rows), 2)
  assert.equal(hitTestRecordBbox(198, 180, rows), 1)
  assert.equal(hitTestRecordBbox(950, 900, rows), null)
})

test('spotlight clamps both zoom extremes and translates the box center to the viewport center', () => {
  assert.deepEqual(computeSpotlightViewport([0, 0, 1000, 1000], 800, 600, 800, 600), { scale: 1.35, tx: 0, ty: 0 })
  assert.deepEqual(computeSpotlightViewport([200, 700, 300, 800], 800, 600, 800, 600), { scale: 2.4, tx: 480, ty: -360 })
  assert.equal(computeSpotlightViewport([0, 0, 500, 100], 800, 600, 800, 600).scale, 1.7)
})

test('legacy URL replacement requires explicit opt-in and keeps the current version', () => {
  const url = {
    key: 'ocr.api_base_url', value: 'https://example.test/v1', version: 7, needs_url_resave: true,
    group: 'ocr', label: '地址', description: '', value_type: 'str', source: 'db',
    is_secret: false, has_value: true, constraints: {},
  } as const
  const draft = { values: { [url.key]: url.value }, cleared: {} }
  assert.deepEqual(buildSettingsUpdatePayload([url], draft).items, [])
  assert.deepEqual(buildSettingsUpdatePayload([url], { ...draft, resaveUrl: true }).items,
    [{ key: url.key, value: url.value, version: 7 }])
})

test('alias samples collapse whitespace before truncation and never match empty input', () => {
  assert.ok(testAliasRule('^52克/2码$', '撕片', ' '.repeat(600) + '52克/2码').matched)
  for (const sample of ['', '   ']) {
    for (const pattern of ['^$', '.*', '[']) {
      const validation = validateAliasPattern(pattern)
      assert.deepEqual(testAliasRule(pattern, '撕片', sample), {
        valid: validation.valid, matched: false, legacyFallback: false, output: '', error: validation.error,
      })
    }
  }
})

test('alias regex searches case-insensitively and supports reordered header fragments', () => {
  const pattern = '55-60支.*8-15cm.*鸵鸟毛贴边胶带'
  for (const sample of ['品名 55-60支 8-15CM 鸵鸟毛贴边胶带', '５５-６０支 8-15cm 鸵鸟毛贴边胶带', '鸵鸟毛贴边胶带 55-60支 8-15cm']) {
    assert.deepEqual(testAliasRule(pattern, '胶带', sample), { valid: true, matched: true, output: '胶带' })
  }
})

test('confidence spotlight chooses the row on ties and otherwise the least confident target', () => {
  const daily_cells = [0.95, 0.45].map((confidence, i) => ({
    col_index: i + 3, confidence, is_red_ink: false, is_altered: false,
  }))
  const evidence = (row_total: number) => ({ confidence_breakdown: { row_total } })
  assert.equal(resolveLowConfidenceCellCol({ daily_cells: daily_cells.slice(0, 1), ocr_evidence: evidence(0.40) }), null)
  assert.equal(resolveLowConfidenceCellCol({ daily_cells, ocr_evidence: evidence(0.45) }), null)
  assert.equal(resolveLowConfidenceCellCol({ daily_cells, ocr_evidence: evidence(0.90) }), 4)
})

test('only current or unversioned evidence can supply image boxes', () => {
  assert.equal(isEvidenceCurrentForImage({ bbox_image_rev: 1 }, 2), false)
  for (const bbox_image_rev of [2, null, undefined]) assert.ok(isEvidenceCurrentForImage({ bbox_image_rev }, 2))
})

test('cell-only records win exact hits over rows, but not tolerance hits over exact rows', () => {
  const cell = { id: 4, bbox: [100, 100, 200, 200] as [number, number, number, number], isCell: true }
  assert.equal(hitTestRecordBbox(150, 150, [cell]), 4)
  assert.equal(hitTestRecordBbox(150, 150, [{ id: 2, bbox: [0, 0, 900, 300] }, cell]), 4)
  assert.equal(hitTestRecordBbox(150, 150, [{ id: 2, bbox: [140, 140, 160, 160] }, cell]), 4)
  assert.equal(hitTestRecordBbox(99, 150, [cell, { id: 2, bbox: [0, 0, 900, 300] }]), 2)
})

test('overlapping alias repetitions finish a 500-character miss without backtracking', () => {
  const sample = 'a'.repeat(499) + '#'
  for (const pattern of ['a*a*a*a*a*a*a*a*a*a*a*a*a*b', '[a-z]+[a-z]+[a-z]+[a-z]+!', '(a+)+$', '(a|a)*b']) {
    const start = performance.now()
    const result = testAliasRule(pattern, 'x', sample)
    const elapsed = performance.now() - start
    assert.deepEqual(result, { valid: true, matched: false, output: sample }, pattern)
    assert.ok(elapsed < 50, `${pattern}: ${elapsed}ms`)
  }
})

test('alias validation rejects unsupported syntax and bounds compilation and search', () => {
  for (const pattern of ['(a)\\1', '(?P=name)', '(?=a)', '(?!a)', '(?<=a)', '(?<!a)', '(a', 'a)', '[z-a]',
    'a++', 'a*?', 'a{3,2}', 'a{21}', 'a{,2}', '(a{20}){20}', 'a'.repeat(129)]) {
    const result = validateAliasPattern(pattern)
    assert.equal(result.valid, false, pattern)
    assert.ok(result.error)
  }
  assert.deepEqual(validateAliasPattern('a'.repeat(128)), { valid: true })
  assert.equal(testAliasRule('b', 'x', 'a'.repeat(500) + 'b').matched, false)
})

test('alias anchors, classes, escapes and bounded repetitions respect their limits', () => {
  for (const [pattern, hit, miss] of [
    ['^\\D+$', '撕片', '123'], ['\\S+', 'abc', '   '], ['\\W+', '--', 'abc'],
    ['^A[B-Z][\\D]$', 'ab!', 'ab５'], ['^52 克$', ' 52  克 ', '52克'],
    ['^[0-9]+支$', '５５支', 'a55支'], ['^\\d{1,3}克$', '123克', '1234克'],
    ['^(ab|cd){2,}[^0-9]?$', 'ABcd!', 'ab1'], ['^\\w{2}\\s\\.$', '_a .', '中a .'],
    ['^(a?)*b$', 'aaab', 'aaa'], ['^a.*b$', 'acb', 'bac'], ['^(a|)b$', 'b', 'c'],
  ]) {
    assert.deepEqual(testAliasRule(pattern, 'x', hit), { valid: true, matched: true, output: 'x' })
    assert.deepEqual(testAliasRule(pattern, 'x', miss), miss.trim()
      ? { valid: true, matched: false, output: miss }
      : { valid: true, matched: false, legacyFallback: false, output: '', error: undefined })
  }
})

test('aliases normalize fullwidth digits but preserve literal spacing and unmatched input', () => {
  assert.equal(testAliasRule('52 克/2码', '撕片', '原料 52克/　2码').matched, false)
  assert.ok(testAliasRule('52\\s*克/\\s*2码', '撕片', '原料 52克/　2码').matched)
  assert.equal(testAliasRule('Ab(C)', '撕片', 'ab(c)').matched, false)
  const sample = ' ５２克  原料 '
  assert.ok(testAliasRule('52克', '撕片', sample).matched)
  assert.ok(testAliasRule('５２克', '撕片', '52克').matched)
  assert.ok(testAliasRule('\\d+', '撕片', '５５-６０支').matched)
  assert.deepEqual(testAliasRule('53克', '撕片', sample), { valid: true, matched: false, output: sample })
  assert.equal(testAliasRule('原料', '撕片', 'No.123456 原料').matched, false)
  assert.equal(testAliasRule('', '撕片', sample).matched, false)
})

test('malformed alias regex reports the error without throwing or changing the sample', () => {
  const legacy = testAliasRule('[abc', '撕片', '[abc 18克')
  assert.equal(legacy.valid, false)
  assert.ok(legacy.error)
  assert.equal(legacy.legacyFallback, true)
  assert.equal(legacy.matched, true)
  assert.equal(legacy.output, '撕片')
  const result = testAliasRule('[abc', '撕片', '原料')
  assert.equal(result.valid, false)
  assert.equal(result.matched, false)
  assert.ok(result.error)
  assert.equal(result.output, '原料')
})
