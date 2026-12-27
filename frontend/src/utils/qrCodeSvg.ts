type Level = 'L' | 'M'
type Matrix = boolean[][]

// ISO/IEC 18004, versions 1–13: total codewords, parity per block and block counts.
const totals = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532]
const parity = { L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26], M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22] }
const blocks = { L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4], M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9] }

function multiply(a: number, b: number) {
  let product = 0
  while (b) {
    if (b & 1) product ^= a
    a = (a << 1) ^ (a & 128 ? 0x11d : 0)
    b >>= 1
  }
  return product
}

function codewords(bytes: Uint8Array, version: number, count: number, degree: number) {
  const capacity = totals[version - 1] - count * degree
  // Byte mode, 8/16-bit length, payload and four zero terminator bits.
  const data = version >= 10 ? [0x40, bytes.length >> 4] : [0x40 | (bytes.length >> 4)]
  let last = bytes.length
  for (const byte of bytes) {
    data.push(((last & 15) << 4) | (byte >> 4))
    last = byte
  }
  data.push((last & 15) << 4)
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad)

  const generator = [1]
  let root = 1
  for (let i = 0; i < degree; i++) {
    generator.push(0)
    for (let j = i + 1; j > 0; j--) generator[j] ^= multiply(generator[j - 1], root)
    root = multiply(root, 2)
  }
  const chunks: number[][] = []
  const checks: number[][] = []
  for (let i = 0; i < count; i++) {
    // Shorter blocks precede the longer ones.
    const length = Math.floor(capacity / count) + Number(i >= count - capacity % count)
    const chunk = data.splice(0, length)
    const check = Array<number>(degree).fill(0)
    for (const byte of chunk) {
      const factor = byte ^ check.shift()!
      check.push(0)
      for (let j = 0; j < degree; j++) check[j] ^= multiply(generator[j + 1], factor)
    }
    chunks.push(chunk)
    checks.push(check)
  }
  const result: number[] = []
  for (const group of [chunks, checks]) {
    for (let i = 0; i < group[count - 1].length; i++) {
      for (const block of group) if (i < block.length) result.push(block[i])
    }
  }
  return result
}

function bch(value: number, polynomial: number, width: number) {
  let remainder = value << width
  for (let i = 5; i >= 0; i--) {
    if (remainder & (1 << (width + i))) remainder ^= polynomial << i
  }
  return (value << width) | remainder
}

const masks: ((x: number, y: number) => number)[] = [
  (x, y) => (x + y) % 2,
  (_, y) => y % 2,
  x => x % 3,
  (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2,
  (x, y) => x * y % 2 + x * y % 3,
  (x, y) => (x * y % 2 + x * y % 3) % 2,
  (x, y) => ((x + y) % 2 + x * y % 3) % 2,
]

function penalty(grid: Matrix) {
  const n = grid.length
  let score = 0
  let dark = 0
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const bit = grid[y][x]
      if (bit) dark++
      if (x && y && bit === grid[y - 1][x] && bit === grid[y][x - 1] && bit === grid[y - 1][x - 1]) score += 3
    }
    for (const line of [grid[y], grid.map(row => row[y])]) {
      let run = 0
      let pattern = 0
      for (let i = 0; i < n; i++) {
        run = line[i] === line[i - 1] ? run + 1 : 1
        if (run >= 5) score += run === 5 ? 3 : 1
        pattern = ((pattern << 1) | Number(line[i])) & 0x7ff
        if (i >= 10 && (pattern === 0b10111010000 || pattern === 0b00001011101)) score += 40
      }
    }
  }
  return score + Math.floor(Math.abs(20 * dark / (n * n) - 10)) * 10
}

export function encodeQrMatrix(text: string, level: Level = 'L'): Matrix {
  const bytes = new TextEncoder().encode(text)
  const index = totals.findIndex((total, i) => bytes.length + (i >= 9 ? 3 : 2) <= total - parity[level][i] * blocks[level][i])
  if (index < 0) throw new RangeError('二维码内容过长，请缩短链接')
  const version = index + 1
  const words = codewords(bytes, version, blocks[level][index], parity[level][index])
  const n = 17 + 4 * version
  const base = Array.from({ length: n }, () => Array<boolean | undefined>(n).fill(undefined))
  for (let i = 0; i < n; i++) base[6][i] = base[i][6] = i % 2 === 0
  function square(cx: number, cy: number, radius: number) {
    for (let y = Math.max(0, cy - radius); y <= Math.min(n - 1, cy + radius); y++) {
      for (let x = Math.max(0, cx - radius); x <= Math.min(n - 1, cx + radius); x++) {
        const d = Math.max(Math.abs(x - cx), Math.abs(y - cy))
        base[y][x] = radius === 4 ? d !== 4 && d !== 2 : d !== 1
      }
    }
  }
  square(3, 3, 4)
  square(n - 4, 3, 4)
  square(3, n - 4, 4)
  const centers = version === 1 ? [] : version < 7 ? [6, n - 7] : [6, (n - 1) / 2, n - 7]
  for (const y of centers) for (const x of centers) {
    if ((x === 6 && (y === 6 || y === n - 7)) || (x === n - 7 && y === 6)) continue
    square(x, y, 2)
  }
  if (version >= 7) {
    const bits = bch(version, 0x1f25, 12)
    for (let i = 0; i < 18; i++) {
      const a = n - 11 + i % 3
      const b = Math.floor(i / 3)
      base[a][b] = base[b][a] = Boolean(bits & (1 << i))
    }
  }
  base[n - 8][8] = true
  let best: Matrix = []
  let lowest = Infinity
  masks.forEach((mask, id) => {
    const format = bch((level === 'L' ? 8 : 0) | id, 0x537, 10) ^ 0x5412
    for (let i = 0; i < 15; i++) {
      const bit = Boolean(format & (1 << i))
      if (i < 8) base[i < 6 ? i : i + 1][8] = base[8][n - 1 - i] = bit
      else base[8][i === 8 ? 7 : 14 - i] = base[n - 15 + i][8] = bit
    }
    const grid = base.map(row => row.map(Boolean))
    let pos = 0
    let up = true
    for (let right = n - 1; right > 0; right -= 2) {
      if (right === 6) right--
      for (let i = 0; i < n; i++) {
        const y = up ? n - 1 - i : i
        for (let x = right; x >= right - 1; x--) {
          if (base[y][x] !== undefined) continue
          const bit = (words[pos >> 3] >> (7 - pos % 8)) & 1
          grid[y][x] = Boolean(bit) !== (mask(x, y) === 0)
          pos++
        }
      }
      up = !up
    }
    const score = penalty(grid)
    if (score < lowest) {
      best = grid
      lowest = score
    }
  })
  return best
}

export function renderQrSvgDataUrl(text: string, size = 256): string {
  if (!Number.isFinite(size) || size <= 0) throw new RangeError('二维码尺寸无效')
  const grid = encodeQrMatrix(text)
  const width = grid.length + 8
  let path = ''
  grid.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) path += `M${x + 4} ${y + 4}h1v1h-1z`
  }))
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${width} ${width}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="${path}"/></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
