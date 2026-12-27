import type { SubmissionStatus } from '../api/types'
import type { BadgeTone } from '../components/ui/Badge'

export const EMPTY = '—'

type NumericValue = number | null | undefined
type IsoValue = string | null | undefined

const grp2 = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const grpPrice = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
const grpQty = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 })

function isFiniteNumber(value: unknown): value is number {
  return Number.isFinite(value)
}

export const formatMoney = (value: NumericValue): string =>
  isFiniteNumber(value) ? `¥${grp2.format(value)}` : EMPTY

export const formatUnitPrice = (value: NumericValue): string =>
  isFiniteNumber(value) ? `¥${grpPrice.format(value)}` : EMPTY

export const formatNumber = (value: NumericValue): string =>
  isFiniteNumber(value) ? grpQty.format(value) : EMPTY

export const formatPercent = (ratio: NumericValue, digits = 1): string =>
  isFiniteNumber(ratio) ? `${(ratio * 100).toFixed(digits)}%` : EMPTY

export const formatLatency = (ms: NumericValue): string => {
  if (!isFiniteNumber(ms)) return EMPTY
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`
}

export const formatWaitTime = (hours: NumericValue): string => {
  if (!isFiniteNumber(hours) || hours < 0) return EMPTY
  if (hours === 0) return '0 分钟'
  const minutes = Math.round(hours * 60)
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟`
  const roundedHours = Math.round(hours)
  if (roundedHours < 48) return `${roundedHours} 小时`
  return `${Math.round(hours / 24)} 天`
}

export const formatTokens = (tokens: NumericValue): string => {
  if (!isFiniteNumber(tokens) || tokens < 0) return EMPTY
  if (tokens < 10_000) return grpQty.format(tokens)
  const tenthsOfK = Math.round(tokens / 100)
  if (tenthsOfK < 10_000) return `${(tenthsOfK / 10).toFixed(1)}k`
  return `${(tokens / 1_000_000).toFixed(1)}M`
}

export const formatFileSize = (raw: unknown): string => {
  if (typeof raw === 'string' && !raw.trim()) return EMPTY
  const bytes = typeof raw === 'string' ? Number(raw) : raw
  if (!isFiniteNumber(bytes) || bytes < 0) return EMPTY
  if (bytes === 0) return '0 B'
  const mb = bytes / (1024 * 1024)
  return `≈ ${mb.toFixed(mb >= 10 ? 1 : 2)} MB`
}

export { formatWaitTime as formatWait, formatFileSize as formatBytes }

const pad2 = (value: number) => String(value).padStart(2, '0')

function localDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

export function todayIsoDate(): string {
  return localDate(new Date())
}

export function formatTimeHM(date: Date | null | undefined): string {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return EMPTY
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export function formatWorkDate(iso: IsoValue, mode: 'short' | 'full' = 'short'): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return EMPTY
  // A work date is a local calendar day. Avoid parsing a date-only ISO string as UTC.
  const date = new Date(`${iso}T00:00:00`)
  if (localDate(date) !== iso) return EMPTY
  if (mode === 'full') return iso
  const day = date.getFullYear() === new Date().getFullYear() ? iso.slice(5) : iso
  return `${day} 周${'日一二三四五六'[date.getDay()]}`
}

function parseTimestamp(iso: IsoValue): Date | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(iso)) return null
  // SQLite drops the timezone from UTC timestamps. Keep explicit offsets and Z intact.
  const timestamp = iso.replace(' ', 'T')
  const date = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp) ? timestamp : `${timestamp}Z`)
  return Number.isFinite(date.getTime()) ? date : null
}

export function hoursSince(iso: IsoValue): number | null {
  const date = parseTimestamp(iso)
  return date ? (Date.now() - date.getTime()) / 3_600_000 : null
}

export function formatDateTime(iso: IsoValue): string {
  const date = parseTimestamp(iso)
  if (!date) return EMPTY
  const day = localDate(date)
  const now = new Date()
  if (day === localDate(now)) return `今天 ${formatTimeHM(date)}`
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (day === localDate(yesterday)) return `昨天 ${formatTimeHM(date)}`
  if (date.getFullYear() === now.getFullYear()) return `${day.slice(5)} ${formatTimeHM(date)}`
  return day
}

export function formatDateTimeFull(iso: IsoValue): string {
  const date = parseTimestamp(iso)
  if (!date) return EMPTY
  return `${localDate(date)} ${formatTimeHM(date)}:${pad2(date.getSeconds())}`
}

export const STATUS_META: Record<SubmissionStatus, { label: string; tone: BadgeTone }> = {
  draft: { label: '草稿', tone: 'slate' },
  pending_review: { label: '待审核', tone: 'blue' },
  approved: { label: '已通过', tone: 'emerald' },
  rejected: { label: '已退回', tone: 'rose' },
}
