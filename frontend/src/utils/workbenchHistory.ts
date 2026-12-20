export interface HistoryEntry<T> {
  snapshot: T
  timestamp: number
  coalesceKey?: string
}

export interface HistoryStack<T> {
  past: HistoryEntry<T>[]
  future: HistoryEntry<T>[]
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
