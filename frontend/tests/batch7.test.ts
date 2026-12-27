import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { encodeQrMatrix, renderQrSvgDataUrl } from '../src/utils/qrCodeSvg.ts'
import { mobilePollStatus, mobileUploadRefresh, restoreMobileQrSession, type MobileSession } from '../src/utils/mobileUploadSession.ts'

const url = 'http://192.168.1.10:8000/m/upload?token=eyJ.a.b'.padEnd(180, 'x')
const session: MobileSession = {
  token: 'abc.def', upload_url: url, qr: 'data:image/svg+xml,qr', date: '2026-12-24',
  expires_at: '2026-12-24T02:00:00Z', expires: Date.parse('2026-12-24T02:00:00Z'),
  submission_id: null, uploaded_count: 0, lastSeenVersion: 0, lastSeenLatestImageId: 0,
}

test('手机首图建单后，工作台导航只为对应草稿恢复原二维码会话', () => {
  assert.equal(mobileUploadRefresh(session, { submission_id: null, uploaded_count: 0 }), null)
  const bound = mobileUploadRefresh(session, { submission_id: 42, uploaded_count: 1 })
  assert.deepEqual(bound, { ...session, submission_id: 42, uploaded_count: 1 })
  assert.equal(restoreMobileQrSession(bound, 42, session.expires - 1), bound)
  assert.equal(restoreMobileQrSession(bound, 43, session.expires - 1), null)
  assert.equal(restoreMobileQrSession(bound, 42, session.expires), null)
})

test('首图 OCR 已完成且无待识别图片时，手机上传数增加仍触发一次单据刷新', () => {
  const first = { ...session, submission_id: 42, uploaded_count: 1 }
  assert.equal(mobilePollStatus(first, false, session.expires - 1), 'poll')
  assert.equal(mobileUploadRefresh(first, first), null)
  const info = { submission_id: 42, uploaded_count: 2 }
  const next = mobileUploadRefresh(first, info)
  assert.ok(next)
  assert.deepEqual(next, { ...first, uploaded_count: 2 })
  assert.equal(mobileUploadRefresh(next, info), null)
})

test('另一窗口删图后手机补传，图片数不变时版本或最新图片 ID 变化只触发一次刷新', () => {
  const first = { ...session, submission_id: 42, uploaded_count: 1, lastSeenVersion: 3, lastSeenLatestImageId: 10 }
  for (const markers of [{ submission_version: 5, latest_image_id: 11 }, { submission_version: 5 }, { latest_image_id: 11 }]) {
    const info = { submission_id: 42, uploaded_count: 1, ...markers }
    const next = mobileUploadRefresh(first, info)
    assert.ok(next)
    assert.equal(mobileUploadRefresh(next, info), null)
  }
  assert.ok(mobileUploadRefresh(first, { submission_id: 42, uploaded_count: 0 }))
})

test('工作台隐藏时暂停轮询，恢复可见后继续，到期或关闭会话立即停止', () => {
  const now = session.expires - 1
  assert.equal(mobilePollStatus(session, true, now), 'pause')
  assert.equal(mobilePollStatus(session, false, now), 'poll')
  assert.equal(mobilePollStatus(session, false, session.expires), 'stop')
  assert.equal(mobilePollStatus(session, true, session.expires), 'stop')
  assert.equal(mobilePollStatus(null, false, now), 'stop')
  assert.equal(restoreMobileQrSession(null, 42, now), null)
})

const capacities = {
  L: [17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425],
  M: [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331],
}

test('Byte 模式按 UTF-8 字节数选择版本，定位图案与时序线完整', () => {
  for (const level of ['L', 'M'] as const) {
    for (const [i, length] of capacities[level].entries()) {
      const grid = encodeQrMatrix('x'.repeat(length), level)
      const n = 21 + 4 * i
      assert.equal(grid.length, n)
      assert.ok(grid.every(row => row.length === n && row.every(bit => typeof bit === 'boolean')))
      for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
        const finder = grid.slice(y, y + 7).map(row => row.slice(x, x + 7).map(Number).join(''))
        assert.deepEqual(finder, ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'])
      }
      for (let j = 8; j < n - 8; j++) {
        assert.equal(grid[6][j], j % 2 === 0)
        assert.equal(grid[j][6], j % 2 === 0)
      }
    }
  }
  assert.equal(encodeQrMatrix('Hi').length, 21)
  assert.equal(encodeQrMatrix('工'.repeat(6)).length, 25)
  assert.throws(() => encodeQrMatrix('x'.repeat(426)), RangeError)
})

test('局域网令牌链接与独立 Byte 编码器的完整矩阵一致（含版本、格式、纠错和交织）', () => {
  assert.equal(Buffer.byteLength(url), 180)
  // qrcode-terminal reference: v8-L mask 0, v9-M mask 0, v13-L mask 1.
  for (const [text, level, expected] of [
    [url, 'L', '352dca43b953ea003eeb35cd759a86229383992ce7326172be48c7cade086d03'],
    [url, 'M', '5f74dae295d2a63f76ea56dfc070d973db8bad52ff42dce0a3c3ea6c9c7a9218'],
    [url.padEnd(425, 'x'), 'L', 'ab0c5a7ee4f47697414b9c39a3a3ff6c98ff88656b84174bce2172c84d90bb04'],
  ] as const) {
    const matrix = encodeQrMatrix(text, level)
    assert.equal(createHash('sha256').update(JSON.stringify(matrix)).digest('hex'), expected)
  }
})

test('SVG Data URL 使用四模块白边，不包含明文令牌', () => {
  const data = renderQrSvgDataUrl(url, 320)
  assert.match(data, /^data:image\/svg\+xml;charset=utf-8,/)
  const svg = decodeURIComponent(data.split(',')[1])
  assert.match(svg, /^<svg .*width="320" height="320" viewBox="0 0 57 57".*<path d="M4 4.*<\/svg>$/)
  assert.ok(!svg.includes(url))
})

test('/m/upload 只接受唯一非空令牌，到期瞬间及无效日期均不可上传', () => {
  const bundle = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/pages/mobile/MobileUploadPage.tsx', import.meta.url))],
    bundle: true, write: false, platform: 'node', packages: 'external', format: 'cjs', jsx: 'automatic',
  })
  const page = { exports: {} as typeof import('../src/pages/mobile/MobileUploadPage.tsx') }
  new Function('module', 'require', bundle.outputFiles[0].text)(page, createRequire(import.meta.url))
  const { mobileUploadToken, isMobileUploadExpired } = page.exports
  assert.equal(mobileUploadToken('#token=abc.def'), 'abc.def')
  assert.equal(mobileUploadToken('#x=1&token=a%2Db_c.d'), 'a-b_c.d')
  for (const input of ['', new URL(url).search, '?token=abc.def', 'token=abc', '#?token=abc',
    '#other=1', '#token=', '#token=%20', '#token=x&token=y', '#token=a%2Fb', '#token=a%0Ab']) {
    assert.equal(mobileUploadToken(input), '')
  }
  const expiry = '2026-12-24T10:00:00+08:00'
  const now = Date.parse('2026-12-24T02:00:00Z')
  assert.equal(isMobileUploadExpired(expiry, now - 1), false)
  assert.equal(isMobileUploadExpired(expiry, now), true)
  assert.equal(isMobileUploadExpired(expiry, now + 1), true)
  assert.equal(isMobileUploadExpired('invalid', now), true)
})
