export interface HistoryEntry<T> {
  snapshot: T
  timestamp: number
  coalesceKey?: string
}

export interface HistoryStack<T> {
  past: HistoryEntry<T>[]
  future: HistoryEntry<T>[]
}

export function remapHistoryRecordIds<T extends { records: { id: number }[] }>(
  stack: HistoryStack<T>,
  idMap: ReadonlyMap<number, number>,
): HistoryStack<T> {
  const remap = (entry: HistoryEntry<T>) => {
    const { snapshot } = entry
    if (!snapshot.records.some((row) => idMap.has(row.id))) return entry
    const records = snapshot.records.map((row) => {
      const id = idMap.get(row.id)
      return id === undefined ? row : { ...row, id }
    })
    return { ...entry, snapshot: { ...snapshot, records } }
  }
  return { past: stack.past.map(remap), future: stack.future.map(remap) }
}

type OcrRecord = { id: number; image_id?: number | null }

export function mergeOcrRecords<R extends OcrRecord>(
  current: readonly R[],
  added: readonly R[],
  completedImageIds: ReadonlySet<number>,
): R[] {
  const records = current.filter((row) => row.image_id == null || !completedImageIds.has(row.image_id))
  const ids = new Set(records.map((row) => row.id))
  for (const row of added) {
    if (ids.has(row.id)) continue
    ids.add(row.id)
    records.push(row)
  }
  return records
}

export function mergeOcrRecordsIntoHistory<T extends { records: OcrRecord[]; images: { id: number }[] }>(
  history: HistoryStack<T>,
  addedRecords: ReadonlyArray<T['records'][number]>,
  completedImages: ReadonlyArray<T['images'][number]>,
): HistoryStack<T> {
  if (!addedRecords.length && !completedImages.length) return history
  const completed = new Map(completedImages.map((img) => [img.id, img]))
  const completedImageIds = new Set(completed.keys())
  const merge = (entry: HistoryEntry<T>) => {
    const { snapshot } = entry
    const records = mergeOcrRecords(snapshot.records, addedRecords, completedImageIds)
    const images = snapshot.images.map((img) => completed.get(img.id) ?? img)
    return { ...entry, snapshot: { ...snapshot, records, images } }
  }
  return { past: history.past.map(merge), future: history.future.map(merge) }
}

const MAX_HISTORY_SIZE = 50
const COALESCE_WINDOW_MS = 800

export function createEmptyHistory<T>(): HistoryStack<T> {
  return { past: [], future: [] }
}

export function pushHistory<T>(
  stack: HistoryStack<T>,
  previousSnapshot: T,
  coalesceKey?: string,
  now = Date.now(),
): HistoryStack<T> {
  const last = stack.past[stack.past.length - 1]
  if (
    last &&
    coalesceKey &&
    last.coalesceKey === coalesceKey &&
    now - last.timestamp <= COALESCE_WINDOW_MS
  ) {
    // Coalesce rapid edits to the same field: keep the earlier baseline snapshot
    return {
      past: [...stack.past.slice(0, -1), { ...last, timestamp: now }],
      future: [],
    }
  }

  const nextPast = [...stack.past, { snapshot: previousSnapshot, timestamp: now, coalesceKey }]
  if (nextPast.length > MAX_HISTORY_SIZE) {
    nextPast.shift()
  }
  return {
    past: nextPast,
    future: [],
  }
}

export function undoHistory<T>(
  stack: HistoryStack<T>,
  currentSnapshot: T,
): { stack: HistoryStack<T>; snapshot: T } | null {
  if (stack.past.length === 0) return null
  const previous = stack.past[stack.past.length - 1]
  const nextPast = stack.past.slice(0, -1)
  const nextFuture: HistoryEntry<T>[] = [
    { snapshot: currentSnapshot, timestamp: Date.now() },
    ...stack.future,
  ].slice(0, MAX_HISTORY_SIZE)

  return {
    stack: { past: nextPast, future: nextFuture },
    snapshot: previous.snapshot,
  }
}

export function redoHistory<T>(
  stack: HistoryStack<T>,
  currentSnapshot: T,
): { stack: HistoryStack<T>; snapshot: T } | null {
  if (stack.future.length === 0) return null
  const next = stack.future[0]
  const nextFuture = stack.future.slice(1)
  const nextPast: HistoryEntry<T>[] = [
    ...stack.past,
    { snapshot: currentSnapshot, timestamp: Date.now() },
  ].slice(-MAX_HISTORY_SIZE)

  return {
    stack: { past: nextPast, future: nextFuture },
    snapshot: next.snapshot,
  }
}
