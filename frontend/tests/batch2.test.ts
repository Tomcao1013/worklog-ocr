import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { createElement, useContext } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { ShortcutContext, useShortcuts, type ShortcutItem } from '../src/utils/keyboard.ts'
import { ApiError, apiRequest, setRequestToken, translateError } from '../src/api/client.ts'
import { formatFileSize, formatNumber, formatTokens, formatWaitTime } from '../src/utils/format.ts'
import { buildSettingsUpdatePayload, validateSettingField } from '../src/utils/settings.ts'
import { mergeOcrRecords, mergeOcrRecordsIntoHistory, remapHistoryRecordIds } from '../src/utils/workbenchHistory.ts'

test('等待时间和 Token 在舍入边界进位，零字节不是缺失值', () => {
  assert.deepEqual([0, 0.001, 59 / 60, 0.999, 47.49, 47.5].map(formatWaitTime),
    ['0 分钟', '1 分钟', '59 分钟', '1 小时', '47 小时', '2 天'])
  assert.deepEqual([0, 9999, 10000, 999949, 999950, 1000000].map(formatTokens),
    ['0', '9,999', '10.0k', '999.9k', '1.0M', '1.0M'])
  assert.equal(formatFileSize(0), '0 B')
  for (const format of [formatNumber, formatWaitTime, formatTokens, formatFileSize]) {
    for (const value of [NaN, Infinity, -Infinity]) assert.equal(format(value), '—')
  }
})

const integer = {
  key: 'count', label: '数量', value_type: 'int' as const, constraints: {}, version: 3, value: 7,
  is_secret: false, group: 'test', description: '', source: 'db' as const, has_value: true,
}
const updates = (count: string) => buildSettingsUpdatePayload([integer], { values: { count }, cleared: {} }).items

test('合法整数按数字提交，包括零和负数', () => {
  for (const raw of ['0', '-5', '42']) {
    assert.equal(validateSettingField(integer, raw), null)
    assert.deepEqual(updates(raw), [{ key: 'count', value: Number(raw), version: 3 }])
  }
})

const invalidIntegers = ['1e2', '12.3', '', '9007199254740992', ' 12 ']
test('整数校验拒绝非整数字面量、越界和首尾空白', () => {
  for (const raw of invalidIntegers) assert.equal(validateSettingField(integer, raw), '数量必须为整数', JSON.stringify(raw))
})
test('非法整数不得进入更新请求', () => {
  for (const raw of invalidIntegers) assert.deepEqual(updates(raw), [], JSON.stringify(raw))
})

test('撤销和重做都映射临时 ID；OCR 仅替换完成图，保留他图不同版本的编辑', () => {
  const entry = (text: string) => ({ timestamp: 12, snapshot: {
    images: [{ id: 1, status: 'processing' }, { id: 2, status: 'manual' }],
    records: [{ id: 10, image_id: 1, text: '旧' }, { id: -1, image_id: 2, text }],
  } })
  const original = { past: [entry('之前')], future: [entry('之后')] }
  const mapped = remapHistoryRecordIds(original, new Map([[-1, 20]]))
  const row = { id: 10, image_id: 1, text: '新' }
  const image = { id: 1, status: 'completed' }
  const merged = mergeOcrRecordsIntoHistory(mapped, [row, row], [image])
  for (const side of ['past', 'future'] as const) {
    const before = original[side][0].snapshot
    const after = merged[side][0].snapshot
    assert.deepEqual(after.records, [{ ...before.records[1], id: 20 }, row])
    assert.deepEqual(after.images, [image, before.images[1]])
    assert.equal(before.records[1].id, -1)
    assert.equal(before.records[0].text, '旧')
  }
  assert.deepEqual(mergeOcrRecordsIntoHistory(mapped, [], [image]).past[0].snapshot.records.map(r => r.id), [20])
})

test('422 定位到中文行号和字段，普通错误保留原文', () => {
  const err = new ApiError('invalid', 422, { detail: [
    { loc: ['body', 'records', 0, 'quantity'], type: 'missing' },
    { loc: ['body', 'records', 2, 'unit_price'], msg: 'invalid number' },
  ] })
  assert.equal(translateError(err), '第 1 行数量不能为空，请修改后重试；第 3 行单价格式有误，请修改后重试')
  assert.equal(translateError(new Error('保存失败')), '保存失败')
})

test('工单冲突与维护提示使用业务用语，其他冲突保留具体原因', () => {
  for (const message of ['该提交单已被修改，请刷新后重试', '单据已被其他窗口修改，请刷新核对后再提交']) {
    assert.match(translateError(new ApiError(message, 409)), /^这张工单已被其他人修改/)
  }
  assert.equal(translateError(new ApiError('工号 409 已存在', 409)), '工号 409 已存在')
  assert.equal(translateError(new ApiError('仍有在途写请求或识别任务未完成，暂无法停服', 409)), '仍有数据正在保存或图片正在识别，暂时无法停止服务')
})

test('请求层生成 429 和读写超时提示，translateError 保留重试建议', async t => {
  setRequestToken(null)
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', {
    status: 429, headers: { 'Retry-After': '15' },
  }))
  const request = (method: string) => apiRequest('/test', { method, skipAuthRedirect: true, timeoutMs: 5 })
  await assert.rejects(request('GET'), err => err instanceof ApiError && err.status === 429 &&
    err.retryAfterSeconds === 15 && translateError(err) === '请求过于频繁，请稍后重试')
  fetch.mock.mockImplementation((_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  await assert.rejects(request('GET'), err => translateError(err) === '请求超时，请检查网络后重试')
  await assert.rejects(request('POST'), err => translateError(err) === '请求超时，暂不确定服务器是否已收到，请先同步最新状态')
})

test('快捷键仅展示启用或未指定 enabled 的注册项，隐藏只读编辑键', () => {
  const item = (id: string, enabled?: boolean) => ({ id, keys: id, label: id, group: 'edit', enabled })
  let visible: ShortcutItem[] = []
  function Probe() {
    const registry = useContext(ShortcutContext)
    const unregister = registry.register([item('move'), item('next', true), item('verify', false)])
    visible = useShortcuts()
    unregister()
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  assert.deepEqual(visible.map(item => item.id), ['move', 'next'])
})

// 页面闭包未导出；提取实际声明并注入页面状态，避免在测试中重写筛选规则。
function workbenchCode(...names: string[]) {
  const source = readFileSync(new URL('../src/pages/finance/FinanceWorkbenchPage.tsx', import.meta.url), 'utf8')
  const file = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true)
  const declarations: string[] = []
  function visit(node: ts.Node) {
    if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && node.name && names.includes(node.name.getText())) {
      declarations.push(ts.isFunctionDeclaration(node) ? node.getText() : `const ${node.getText()};`)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return ts.transpileModule(declarations.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
}

const noop = () => {}
const ref = <T>(current: T) => ({ current })

test('新增行写入结果未知后遇 409 只能重载；已持久化行仍可确认覆盖', async () => {
  const code = workbenchCode('persist', 'handleOverwriteRetryAfterConflict')
  for (const status of [0, 408, 500, 502, 503, 504, 422, null]) for (const id of [-1, 12]) {
    const unknown = id < 0 && status !== 422
    let writes = 0, retries = 0, reloadOnly = false
    const latest = { id: 1, version: 2 }
    const { persist, overwrite } = runInNewContext(`${code}\n({ persist, overwrite: handleOverwriteRetryAfterConflict })`, {
      ApiError, translateError, useCallback: (fn: Function) => fn, uploading: false, reloadOnly,
      submissionRef: ref({ id: 1, version: 1, status: 'draft', images: [] }), recordsRef: ref([{ id }]),
      saveTimerRef: ref(null), editRevisionRef: ref(1), saveStateRef: ref('idle'), saveInFlightRef: ref(null),
      workDateRef: ref(''), remarkRef: ref(''), imagesRef: ref([]), deletedIdsRef: ref(new Set()),
      saveOutcomeUnknownRef: ref(false), setReloadOnly: (value: boolean) => { reloadOnly = value },
      financeApi: {
        updateSubmission: async () => {
          if (++writes > 1) throw new ApiError('冲突', 409)
          throw status === null ? new TypeError('网络异常') : new ApiError('保存失败', status)
        },
        getSubmission: async () => latest,
      },
      resolvingConflict: false, conflictLatest: latest, saveNow: async () => { retries++; return latest },
      setResolvingConflict: noop, setSubmission: noop, setConflictLatest: noop, setConflictError: noop,
      buildSavePayload: noop, applySubmissionDetail: noop, mergeOcr: noop, showToast: noop, setSaveState: noop,
    })
    await persist(true)
    await persist(true)
    await overwrite()
    assert.equal(writes, 2)
    assert.equal(reloadOnly, unknown)
    assert.equal(retries, unknown ? 0 : 1)
  }
})

test('批量核对仅更新当前可见、无阻断错误且 OCR 不活跃的请求行', async () => {
  const code = workbenchCode('isOcrActive', 'isVerifiable', 'displayedRecords', 'handleVerifyDisplayed')
  const row = (id: number, image_id: number, severity: string, resolved = false) =>
    ({ id, image_id, staff_code: '001', staff_name: '张三', quantity: 0, is_verified: false, flags: [{ severity, resolved }] })
  const records = [row(1, 1, 'warning'), row(2, 1, 'error'), row(3, 2, 'warning'),
    row(4, 3, 'warning'), row(5, 1, 'info'), row(6, 1, 'warning'), row(7, 1, 'error', true)]
  const recordsRef = { current: records }
  const images = ['completed', 'pending', 'processing'].map((ocr_status, i) => ({ id: i + 1, ocr_status }))
  const context = {
    images, pageGenerationRef: ref(1), editRevisionRef: ref(1), dirtyRef: ref(false),
    recordsRef, scopedRecords: records, scope: 'all', activeImage: null, onlyIssues: true, readonlyFilter: 'all',
    pinnedRecordIds: new Set(),
    saveInFlightRef: ref(null), verifyScopeRef: ref({ scope: 'all', onlyIssues: true, pinnedRecordIds: new Set() }),
    imagesRef: ref(images),
    isEditable: true, isMutatingStructureRef: { current: false }, useMemo: (fn: () => unknown) => fn(),
    warnOcrActive: noop, recordHistoryBeforeEdit: noop, setRecords: noop, scheduleAutoSave: noop,
  }
  const verify = (ids: number[]) => runInNewContext(`${code}\nhandleVerifyDisplayed(displayedRecords.filter(r => isVerifiable(r, images)).map(r => r.id).filter(id => ids.includes(id)), true)`, { ...context, ids })
  await verify([1, 2, 3, 4, 5, 7])
  assert.deepEqual(recordsRef.current.filter(r => r.is_verified).map(r => r.id), [1])
  context.onlyIssues = context.verifyScopeRef.current.onlyIssues = false
  await verify([7])
  assert.deepEqual(recordsRef.current.filter(r => r.is_verified).map(r => r.id), [1, 7])
})

test('旧 flags 无错误也必须跳过非法数量、空工号或空姓名', () => {
  const eligible = runInNewContext(`${workbenchCode('isOcrActive', 'isVerifiable')}\nisVerifiable`)
  const valid = { staff_code: '001', staff_name: '张三', quantity: 0, flags: [] }
  assert.equal(eligible(valid, []), true)
  for (const invalid of [{ quantity: -1 }, { quantity: null }, { quantity: NaN }, { quantity: Infinity },
    { unit_price: -1 }, { unit_price: NaN }, { unit_price: Infinity },
    { staff_code: '' }, { staff_code: '  ' }, { staff_name: '' }, { staff_name: '  ' }]) {
    assert.equal(eligible({ ...valid, ...invalid }, []), false)
  }
})

test('待保存时禁用批量核对并隐藏旧数量，保存后排除非法单价', () => {
  const source = readFileSync(new URL('../src/components/workbench/ValidationBar.tsx', import.meta.url), 'utf8')
  const code = ts.transpileModule(source.slice(source.indexOf('function ValidationBar(')), {
    fileName: 'bar.tsx', compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const Bar = runInNewContext(`${code}\nValidationBar`, { React, formatNumber })
  const render = (disabledReason?: string) => renderToStaticMarkup(createElement(Bar, {
    validation: {}, imageCount: 1, totalRecordCount: 2, disabledReason, onVerifyDisplayed: noop,
    displayedRecords: [1, -1].map(unit_price => ({ staff_code: '001', staff_name: '张三', quantity: 1,
      unit_price, is_verified: false, flags: [] })),
  }))
  assert.match(render('等待保存'), /<button[^>]*disabled=""[^>]*title="等待保存"[^>]*><span>全部标为已核对 \(— 条\)/)
  assert.match(render(), /全部标为已核对 \(1 条\)/)
})

test('脏状态保存后按新 flags 和当前图重算，不沿用旧 ID', async () => {
  const code = workbenchCode('isOcrActive', 'isVerifiable', 'handleVerifyDisplayed')
  const row = (id: number, severity: string, image_id = 1) => ({ id, image_id, staff_code: '001',
    staff_name: '张三', quantity: 1, is_verified: false, flags: [{ severity }] })
  const recordsRef = ref([row(1, 'warning'), row(2, 'error')])
  const saved = { images: [1, 2].map(id => ({ id, ocr_status: 'completed' })),
    records: [row(1, 'error'), row(2, 'warning'), row(3, 'warning', 2), row(4, 'info')] }
  await runInNewContext(`${code}\nhandleVerifyDisplayed([1], true)`, {
    isEditable: true, isMutatingStructureRef: ref(false), pageGenerationRef: ref(1), editRevisionRef: ref(1),
    dirtyRef: ref(true), recordsRef, flushSave: async () => saved,
    verifyScopeRef: ref({ scope: 'current', imageId: 1, onlyIssues: true, pinnedRecordIds: new Set() }),
    recordHistoryBeforeEdit: noop, setRecords: noop, scheduleAutoSave: noop,
  })
  assert.deepEqual(recordsRef.current.filter(r => r.is_verified).map(r => r.id), [2])
})

test('干净状态下 B 图 OCR 完成刷新 A 图跨图校验，批量核对跳过新增错误行', async () => {
  const code = workbenchCode('isOcrActive', 'stableImage', 'stableRecord', 'ocrOnlyChanges', 'mergeOcr',
    'isVerifiable', 'handleVerifyDisplayed')
  const images = [{ id: 1, ocr_status: 'completed', triage_status: 'green', flags: [] },
    { id: 2, ocr_status: 'processing' }]
  const records = [1, 2].map(id => ({ id, image_id: 1, staff_code: '001', staff_name: '张三',
    quantity: 1, is_verified: false, flags: [] }))
  const base = { id: 1, version: 1, images, records }
  const error = { severity: 'error', resolved: false }, warning = { severity: 'warning', resolved: false }
  const latest = { ...base, version: 2,
    images: [{ ...images[0], triage_status: 'red', flags: [error] }, { id: 2, ocr_status: 'completed' }],
    records: [{ ...records[1], flags: [warning] }, { ...records[0], flags: [error] }, { id: 3, image_id: 2 }] }
  const imagesRef = ref(images), recordsRef = ref(records)
  const actions = runInNewContext(`${code}\n({ mergeOcr, handleVerifyDisplayed })`, {
    imagesRef, recordsRef, lastSyncedRef: ref(base), submissionRef: ref(base), dirtyRef: ref(false),
    saveOutcomeUnknownRef: ref(false), saveInFlightRef: ref(null), deletedIdsRef: ref(new Set()),
    useCallback: (fn: Function) => fn, mergeOcrRecords, setHistory: noop, setSubmission: noop, setImages: noop,
    isEditable: true, isMutatingStructureRef: ref(false), pageGenerationRef: ref(1), editRevisionRef: ref(1),
    verifyScopeRef: ref({ scope: 'current', imageId: 1, onlyIssues: false, pinnedRecordIds: new Set() }),
    recordHistoryBeforeEdit: noop, setRecords: noop, scheduleAutoSave: noop,
  })
  assert.equal(actions.mergeOcr(latest), true)
  assert.equal(imagesRef.current[0].triage_status, 'red')
  assert.deepEqual(imagesRef.current[0].flags, [error])
  assert.deepEqual(recordsRef.current.find(row => row.id === 1)?.flags, [error])
  assert.deepEqual(recordsRef.current.find(row => row.id === 2)?.flags, [warning])
  await actions.handleVerifyDisplayed([1, 2], true)
  assert.deepEqual(Array.from(recordsRef.current.filter(row => row.is_verified), row => row.id), [2])
})

test('失败图保存非空表头后重新加载，无记录和本地修改也须确认重识', async () => {
  const code = workbenchCode('handleReprocessImage')
  for (const [field, value] of Object.entries({ sheet_no: 'A', sheet_date: '2026-01-01', product_name: '品名',
    product_spec: '规格', normalized_product: '产品', unit: '件', main_price: 0, main_unit_price: 0, remark: '备注' })) {
    const image = { id: 1, ocr_status: 'failed', [field]: value }
    let confirmedId: number | undefined
    await runInNewContext(`${code}\nhandleReprocessImage(1)`, {
      submission: { id: 1 }, isEditable: true, isMutatingStructureRef: ref(false), recordsRef: ref([]),
      imagesRef: ref([image]), lastSyncedRef: ref({ images: [image] }), originalHeaders: ref(new Map()),
      setReprocessConfirm: (value: { imageId: number } | null) => { confirmedId = value?.imageId },
    })
    assert.equal(confirmedId, 1, field)
  }
})

test('重识已有记录、仅改日格或表头、已完成或手工图均须确认', async () => {
  const code = workbenchCode('handleReprocessImage', 'handleUpdateDailyCell', 'rememberHeader', 'handleChangeHeader')
  for (const mode of ['records', 'daily', 'header', 'completed', 'manual']) {
    const image = { id: 1, ocr_status: ['completed', 'manual'].includes(mode) ? mode : 'failed', sheet_no: mode === 'header' ? 'A' : null }
    const rows = ['records', 'daily'].includes(mode) ? [{ id: 5, image_id: 1, daily_cells: [{ col_index: 0, value: 1 }] }] : []
    const recordsRef = ref(rows), imagesRef = ref([image])
    let confirm: { total: number; manual: number } | undefined
    const actions = runInNewContext(`${code}\n({ handleReprocessImage, handleUpdateDailyCell, handleChangeHeader })`, {
      submission: { id: 1 }, isEditable: true, isMutatingStructureRef: ref(false), recordsRef, imagesRef,
      lastSyncedRef: ref({ images: [image], records: rows }), originalHeaders: ref(new Map()), originalCells: ref(new Map()),
      canEditRecord: () => true, canEditImage: () => true, computeRecordManuallyEdited: () => false,
      recordHistoryBeforeEdit: noop, scheduleAutoSave: noop, setImages: noop, setRecords: noop,
      setReprocessConfirm: (value: typeof confirm) => { confirm = value },
    })
    if (mode === 'daily') actions.handleUpdateDailyCell(5, 0, 2)
    if (mode === 'header') actions.handleChangeHeader(1, { sheet_no: '' })
    await actions.handleReprocessImage(1)
    assert.equal(confirm?.total, rows.length, mode)
    assert.equal(confirm?.manual, Number(mode === 'daily' || mode === 'header'), mode)
  }
})

test('快速切窗合并双事件，15 秒到期补刷一次，卸载取消尾沿', () => {
  const source = readFileSync(new URL('../src/stores/auth.tsx', import.meta.url), 'utf8')
  const start = source.indexOf('const trailingTimerRef')
  const effect = source.slice(start, source.indexOf('useLayoutEffect(', start))
  const code = ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  let now = 0, refreshes = 0, due = 0
  const timers = new Map<number, () => void>()
  const window = Object.assign(new EventTarget(), {
    setTimeout(fn: () => void, delay: number) { due = now + delay; timers.set(due, fn); return due },
    clearTimeout(id: number) { timers.delete(id) },
  })
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const cleanup = runInNewContext(code, { useRef: ref, useEffect: (fn: Function) => fn(), role: 'finance', token: 't',
    window, document, performance: { now: () => now }, refreshUser: () => { refreshes++ } })
  window.dispatchEvent(new Event('focus'))
  now = 100
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(refreshes, 1)
  assert.equal(timers.size, 0)
  now = 3000
  document.dispatchEvent(new Event('visibilitychange'))
  now = 3100
  window.dispatchEvent(new Event('focus'))
  assert.equal(timers.size, 1)
  assert.equal(due, 15000)
  now = due
  timers.get(due)!()
  assert.equal(refreshes, 2)
  now += 1000
  window.dispatchEvent(new Event('focus'))
  assert.equal(timers.size, 1)
  cleanup()
  assert.equal(timers.size, 0)
})
