export type RecentlyReviewedAction = 'approve' | 'reject' | 'reopen'

export interface RecentlyReviewedEntry {
  id: number
  submission_no: string
  action: RecentlyReviewedAction
  at: string
}

export const STORAGE_KEY = 'admin.recentlyReviewed'
export const MAX_ENTRIES = 20

export function readRecentlyReviewed(): RecentlyReviewedEntry[] {
  try {
    const entries = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '[]')
    if (!Array.isArray(entries)) return []
    return entries.filter((entry) =>
      Number.isSafeInteger(entry?.id) && entry.id > 0 &&
      typeof entry.submission_no === 'string' &&
      ['approve', 'reject', 'reopen'].includes(entry.action) &&
      typeof entry.at === 'string',
    ).slice(0, MAX_ENTRIES)
  } catch {
    return []
  }
}

function saveRecentlyReviewed(entries: RecentlyReviewedEntry[]) {
  try {
    if (entries.length) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(entries))
    else sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage restrictions must not turn a successful review into a failed one.
  }
}

export function pushRecentlyReviewed(entry: RecentlyReviewedEntry) {
  const others = readRecentlyReviewed().filter((item) => item.id !== entry.id)
  saveRecentlyReviewed([entry, ...others].slice(0, MAX_ENTRIES))
}

export function removeRecentlyReviewed(id: number) {
  saveRecentlyReviewed(readRecentlyReviewed().filter((entry) => entry.id !== id))
}

export function clearRecentlyReviewed() {
  saveRecentlyReviewed([])
}
