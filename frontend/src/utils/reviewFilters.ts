import type { ExportScope, TriageStatus } from '../api/types'

export interface AdminListFilterState {
  status: string
  uploader_id: string
  date_from: string
  date_to: string
  date_field: 'work_date' | 'submitted_at'
  keyword: string
  page: number
  sort: string
  order: 'asc' | 'desc'
  has_ocr_failed: boolean
  triage: TriageStatus | ''
  low_confidence_only: boolean
  export_stale_only: boolean
  export_scope: ExportScope | ''
}

export function parseAdminListSearch(searchParams: URLSearchParams): AdminListFilterState {
  const rawPage = parseInt(searchParams.get('page') || '1', 10)
  const scope = searchParams.get('export_scope')
  const export_scope = scope === 'due' || scope === 'stale' ? scope : ''
  const rawOrder = searchParams.get('order')
  const triage = searchParams.get('triage')
  const flag = (key: string) => ['1', 'true'].includes(searchParams.get(key) ?? '')
  return {
    status: searchParams.get('status') || 'all',
    uploader_id: searchParams.get('uploader_id') || '',
    date_from: searchParams.get('date_from') || '',
    date_to: searchParams.get('date_to') || '',
    date_field: searchParams.get('date_field') === 'submitted_at' ? 'submitted_at' : 'work_date',
    keyword: searchParams.get('keyword') || '',
    page: Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1,
    sort: searchParams.get('sort') || 'submitted_at',
    order: rawOrder === 'asc' ? 'asc' : 'desc',
    has_ocr_failed: flag('has_ocr_failed'),
    triage: triage === 'red' || triage === 'yellow' || triage === 'green' ? triage : '',
    low_confidence_only: flag('low_confidence_only'),
    export_scope,
    export_stale_only: !export_scope && flag('export_stale_only'),
  }
}

export function buildAdminListSearch(state: Partial<AdminListFilterState>): URLSearchParams {
  const sp = new URLSearchParams()
  const status = state.status || 'all'
  if (status !== 'all') sp.set('status', status)
  if (state.uploader_id) sp.set('uploader_id', state.uploader_id)
  if (state.date_from) sp.set('date_from', state.date_from)
  if (state.date_to) sp.set('date_to', state.date_to)
  if (state.date_field === 'submitted_at') sp.set('date_field', state.date_field)
  if (state.keyword) sp.set('keyword', state.keyword)
  if (state.page && state.page > 1) sp.set('page', String(state.page))
  if (state.sort && state.sort !== 'submitted_at') sp.set('sort', state.sort)
  if (state.order && state.order !== 'desc') sp.set('order', state.order)

  if (state.has_ocr_failed) sp.set('has_ocr_failed', '1')
  if (state.triage) sp.set('triage', state.triage)
  if (state.low_confidence_only) sp.set('low_confidence_only', '1')
  if (state.export_scope) sp.set('export_scope', state.export_scope)
  else if (state.export_stale_only) sp.set('export_stale_only', '1')
  return sp
}

// List, neighbors and bulk export must use the same subset of submissions.
export function buildAdminFilterParams(filters: AdminListFilterState) {
  return {
    status: filters.status,
    sort_by: filters.sort,
    sort_dir: filters.order,
    uploader_id: filters.uploader_id || undefined,
    date_from: filters.date_from || undefined,
    date_to: filters.date_to || undefined,
    date_field: filters.date_field === 'submitted_at' ? filters.date_field : undefined,
    keyword: filters.keyword || undefined,
    has_ocr_failed: filters.has_ocr_failed || undefined,
    triage: filters.triage || undefined,
    low_confidence_only: filters.low_confidence_only || undefined,
    export_scope: filters.export_scope || undefined,
    export_stale_only: (!filters.export_scope && filters.export_stale_only) || undefined,
  }
}

export function parseNeighborParams(fromSearch?: string) {
  return fromSearch ? buildAdminFilterParams(parseAdminListSearch(new URLSearchParams(fromSearch))) : {}
}

function positionKey(userId: number, routeKey: string) {
  return `worklog:list:v1:${userId}:${routeKey}`
}

export function saveListPosition(userId: number, routeKey: string, scrollY: number, targetId: number) {
  try {
    sessionStorage.setItem(positionKey(userId, routeKey), JSON.stringify({ scrollY: Math.max(0, scrollY), targetId }))
  } catch {
    // 禁用存储时仍可进入详情。
  }
}

export function takeListPosition(userId: number, routeKey: string): { scrollY: number; targetId: number } | null {
  try {
    const key = positionKey(userId, routeKey)
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    sessionStorage.removeItem(key)
    const { scrollY, targetId } = JSON.parse(raw)
    if (Number.isFinite(scrollY) && scrollY >= 0 && Number.isSafeInteger(targetId) && targetId > 0) {
      return { scrollY, targetId }
    }
  } catch {
    // 存储不可用或记录损坏时跳过定位。
  }
  return null
}

export type OverviewPreset = 'pending_review' | 'rejected' | ExportScope | 'today_submitted' | 'today_pending' | 'today_unexported' | 'failed'

export function resetAdminFilters() {
  return parseAdminListSearch(new URLSearchParams())
}

export function applyOverviewPreset(filters: AdminListFilterState, preset: OverviewPreset, businessDate: string): AdminListFilterState {
  const next = { ...resetAdminFilters(), sort: filters.sort, order: filters.order, date_field: filters.date_field }
  if (preset.startsWith('today_')) {
    next.date_field = preset === 'today_submitted' ? 'submitted_at' : 'work_date'
    next.date_from = next.date_to = businessDate
  }
  if (preset === 'pending_review' || preset === 'today_pending') next.status = 'pending_review'
  if (preset === 'rejected') next.status = 'rejected'
  if (preset === 'due' || preset === 'stale' || preset === 'today_unexported') {
    next.status = 'approved'
    next.export_scope = preset === 'stale' ? 'stale' : 'due'
  }
  next.has_ocr_failed = preset === 'failed'
  return next
}

export const SORT_LABELS: Record<string, string> = {
  submitted_at: '提交时间', work_date: '记账日期', reviewed_at: '审核时间', created_at: '创建时间', updated_at: '更新时间',
}

type FilterKey = Exclude<keyof AdminListFilterState, 'page'>

export function clearFilterKey(filters: AdminListFilterState, key: FilterKey): AdminListFilterState {
  return { ...filters, [key]: resetAdminFilters()[key], page: 1 }
}

export function getActiveFilterChips(f: AdminListFilterState, uploaderName?: string) {
  const chips: { key: FilterKey; label: string }[] = []
  const statuses: Record<string, string> = { pending_review: '待审核', approved: '已通过', rejected: '已退回' }
  const date = f.date_field === 'submitted_at' ? '提交' : '记账'
  if (f.status !== 'all') chips.push({ key: 'status', label: statuses[f.status] ?? f.status })
  if (f.keyword) chips.push({ key: 'keyword', label: `搜索：${f.keyword}` })
  if (f.uploader_id) chips.push({ key: 'uploader_id', label: `上传人：${uploaderName || f.uploader_id}` })
  if (f.date_field === 'submitted_at') chips.push({ key: 'date_field', label: '按提交日期' })
  if (f.date_from) chips.push({ key: 'date_from', label: `${date}自 ${f.date_from}` })
  if (f.date_to) chips.push({ key: 'date_to', label: `${date}至 ${f.date_to}` })
  if (f.triage) chips.push({ key: 'triage', label: { red: '含红单', yellow: '含黄单', green: '含绿单' }[f.triage] })
  if (f.low_confidence_only) chips.push({ key: 'low_confidence_only', label: '识别结果不确定' })
  if (f.has_ocr_failed) chips.push({ key: 'has_ocr_failed', label: '仅识别失败' })
  if (f.export_scope) chips.push({ key: 'export_scope', label: f.export_scope === 'due' ? '待导出' : '需重导' })
  else if (f.export_stale_only) chips.push({ key: 'export_stale_only', label: '旧导出失效（含未通过）' })
  if (f.sort !== 'submitted_at') chips.push({ key: 'sort', label: `按${SORT_LABELS[f.sort] ?? f.sort}排序` })
  if (f.order === 'asc') chips.push({ key: 'order', label: '升序' })
  return chips
}

export function buildReturnSearch(fromSearch: string | undefined): string {
  const sp = new URLSearchParams(fromSearch)
  for (const key of [...sp.keys()]) {
    if (key.startsWith('reviewed_')) sp.delete(key)
  }
  const str = sp.toString()
  return str ? `?${str}` : ''
}
