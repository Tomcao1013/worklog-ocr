import type { BboxNorm, WorkRecord } from '../api/types'

export function resolveLowConfidenceCellCol(rec: Pick<WorkRecord, 'daily_cells' | 'ocr_evidence'>): number | null {
  let minCellCol: number | null = null
  let minCellConf = Infinity
  for (const cell of rec.daily_cells) {
    const conf = cell.confidence
    if (!cell.is_red_ink && conf != null && Number.isFinite(conf) && conf < minCellConf) {
      minCellConf = conf
      minCellCol = cell.col_index
    }
  }
  const rowTotalConf = rec.ocr_evidence?.confidence_breakdown?.row_total
  return rowTotalConf != null && Number.isFinite(rowTotalConf) && rowTotalConf <= minCellConf ? null : minCellCol
}

export function isEvidenceCurrentForImage(evidence: { bbox_image_rev?: number | null } | null | undefined, currentImageRev: number): boolean {
  return evidence?.bbox_image_rev == null || evidence.bbox_image_rev === currentImageRev
}

type OnEvict<T> = (entry: T, evictedKey: number) => void

export class LruBlobCache<T extends { url: string }> {
  private entries = new Map<number, T>()
  private readonly maxSize: number

  constructor(maxSize = 8) {
    if (!Number.isSafeInteger(maxSize) || maxSize < 0) throw new RangeError('Invalid cache capacity')
    this.maxSize = maxSize
  }

  get size() { return this.entries.size }
  keys() { return [...this.entries.keys()] }

  get(key: number): T | undefined {
    const entry = this.entries.get(key)
    if (entry) {
      this.entries.delete(key)
      this.entries.set(key, entry)
    }
    return entry
  }

  set(key: number, value: T, onEvict?: OnEvict<T>): void {
    this.delete(key, this.entries.get(key)?.url === value.url ? undefined : onEvict)
    this.entries.set(key, value)
    while (this.size > this.maxSize) this.delete(this.entries.keys().next().value!, onEvict)
  }

  delete(key: number, onEvict?: OnEvict<T>): void {
    const entry = this.entries.get(key)
    if (entry && this.entries.delete(key)) onEvict?.(entry, key)
  }

  pruneNotIn(validKeys: Set<number>, onEvict?: OnEvict<T>): void {
    for (const key of this.entries.keys()) if (!validKeys.has(key)) this.delete(key, onEvict)
  }

  clear(onEvict?: OnEvict<T>): void {
    for (const key of this.entries.keys()) this.delete(key, onEvict)
  }
}

export function isValidBboxNorm(box: unknown): box is BboxNorm {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return false
  const [x1, y1, x2, y2] = box
  return 0 <= x1 && x1 < x2 && x2 <= 1000 && 0 <= y1 && y1 < y2 && y2 <= 1000
}

export function clientPointToNorm1000(relX: number, relY: number, width: number, height: number, rotationDeg: number): [number, number] | null {
  if (![relX, relY, width, height].every(Number.isFinite) || width <= 0 || height <= 0 ||
      relX < 0 || relX > width || relY < 0 || relY > height) return null
  const x = relX / width * 1000
  const y = relY / height * 1000
  switch ((rotationDeg % 360 + 360) % 360) {
    case 0: return [x, y]
    case 90: return [y, 1000 - x]
    case 180: return [1000 - x, 1000 - y]
    case 270: return [1000 - y, x]
    default: return null
  }
}

export function hitTestRecordBbox(normX: number, normY: number, candidates: Array<{ id: number; bbox: BboxNorm; isCell?: boolean }>): number | null {
  for (const tolerance of [0, 6]) {
    let hit = null
    let smallest = Infinity
    let cellHit = false
    for (const { id, bbox, isCell = false } of candidates) {
      if (!isValidBboxNorm(bbox)) continue
      const [x1, y1, x2, y2] = bbox
      const area = (x2 - x1) * (y2 - y1)
      const preferred = isCell === cellHit ? area < smallest : isCell
      if (preferred && normX >= x1 - tolerance && normX <= x2 + tolerance &&
          normY >= y1 - tolerance && normY <= y2 + tolerance) {
        cellHit = isCell
        smallest = area
        hit = id
      }
    }
    if (hit !== null) return hit
  }
  return null
}

// Image dimensions are the rendered size before viewer zoom, excluding letterboxing.
export function computeSpotlightViewport(box: BboxNorm, containerW: number, containerH: number, imgW: number, imgH: number) {
  const [x1, y1, x2, y2] = box
  const scale = Math.max(1.35, Math.min(2.4,
    850 * containerW / ((x2 - x1) * imgW),
    850 * containerH / ((y2 - y1) * imgH),
  ))
  return {
    scale,
    tx: (1000 - x1 - x2) / 2000 * imgW * scale,
    ty: (1000 - y1 - y2) / 2000 * imgH * scale,
  }
}
