export type RecentlyReviewedAction = 'approve' | 'reject' | 'reopen'

export interface RecentlyReviewedEntry {
  id: number
  submission_no: string
  action: RecentlyReviewedAction
  at: string
  uploaderName?: string
  totalAmount?: number | null
  workDate?: string
}

export const STORAGE_KEY = 'admin.recentlyReviewed'
export const MAX_ENTRIES = 20

function storageKey(userId?: number) {
  return userId == null ? STORAGE_KEY : `worklog_recently_reviewed_${userId}`
}

export function readRecentlyReviewed(userId?: number): RecentlyReviewedEntry[] {
  try {
    const entries = JSON.parse(sessionStorage.getItem(storageKey(userId)) ?? '[]')
    if (!Array.isArray(entries)) return []
    return entries.filter((entry) =>
      Number.isSafeInteger(entry?.id) && entry.id > 0 &&
      typeof entry.submission_no === 'string' &&
      ['approve', 'reject', 'reopen'].includes(entry.action) &&
      typeof entry.at === 'string' &&
      (entry.uploaderName === undefined || typeof entry.uploaderName === 'string') &&
      (entry.totalAmount == null || Number.isFinite(entry.totalAmount)) &&
      (entry.workDate === undefined || typeof entry.workDate === 'string'),
    ).slice(0, MAX_ENTRIES)
  } catch {
    return []
  }
}

function saveRecentlyReviewed(entries: RecentlyReviewedEntry[], userId?: number) {
  try {
    const key = storageKey(userId)
    if (entries.length) sessionStorage.setItem(key, JSON.stringify(entries))
    else sessionStorage.removeItem(key)
  } catch {
    // Storage restrictions must not turn a successful review into a failed one.
  }
}

export function pushRecentlyReviewed(entry: RecentlyReviewedEntry, userId?: number) {
  const others = readRecentlyReviewed(userId).filter((item) => item.id !== entry.id)
  saveRecentlyReviewed([entry, ...others].slice(0, MAX_ENTRIES), userId)
}

export function removeRecentlyReviewed(id: number, userId?: number) {
  saveRecentlyReviewed(readRecentlyReviewed(userId).filter((entry) => entry.id !== id), userId)
}

export function clearRecentlyReviewed(userId?: number) {
  saveRecentlyReviewed([], userId)
}
