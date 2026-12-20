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
}

export function parseAdminListSearch(searchParams: URLSearchParams): AdminListFilterState {
  const rawPage = parseInt(searchParams.get('page') || '1', 10)
  const rawOrder = searchParams.get('order')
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
    has_ocr_failed: searchParams.get('has_ocr_failed') === '1',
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
  return sp
}

// List, neighbors and bulk export must use the same subset of submissions.
export function buildAdminFilterParams(filters: AdminListFilterState) {
  return {
    status: filters.status,
    uploader_id: filters.uploader_id || undefined,
    date_from: filters.date_from || undefined,
    date_to: filters.date_to || undefined,
    date_field: filters.date_field === 'submitted_at' ? filters.date_field : undefined,
    keyword: filters.keyword || undefined,
    has_ocr_failed: filters.has_ocr_failed || undefined,
  }
}

export function buildReturnSearch(fromSearch: string | undefined): string {
  const sp = new URLSearchParams(fromSearch)
  for (const key of [...sp.keys()]) {
    if (key.startsWith('reviewed_')) sp.delete(key)
  }
  const str = sp.toString()
  return str ? `?${str}` : ''
}
