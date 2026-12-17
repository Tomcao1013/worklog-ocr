import { apiRequest, downloadAuthenticatedCsv } from './client'
import type {
  AdminStats,
  AdminSubmissionListResponse,
  FinanceSubmissionListResponse,
  SubmissionDetail,
  SubmissionStatus,
  TokenResponse,
  User,
  WorkRecordUpsert,
} from './types'

function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      sp.set(k, String(v))
    }
  }
  const str = sp.toString()
  return str ? `?${str}` : ''
}

export const authApi = {
  login: (username: string, password: string) =>
    apiRequest<TokenResponse>('/api/auth/login', {
      method: 'POST',
      body: { username, password },
      skipAuthRedirect: true,
    }),
  me: () => apiRequest<User>('/api/auth/me', { skipAuthRedirect: true }),
}

export const financeApi = {
  listSubmissions: (params: { status?: SubmissionStatus | ''; page?: number; page_size?: number } = {}) =>
    apiRequest<FinanceSubmissionListResponse>(`/api/finance/submissions${buildQuery(params)}`),

  createSubmission: (payload: { work_date?: string; remark?: string }) =>
    apiRequest<SubmissionDetail>('/api/finance/submissions', {
      method: 'POST',
      body: payload,
    }),

  uploadImages: (submissionId: number, files: File[]) => {
    const form = new FormData()
    files.forEach((file) => form.append('files', file))
    return apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}/images`, {
      method: 'POST',
      body: form,
    })
  },

  deleteImage: (submissionId: number, imageId: number) =>
    apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}/images/${imageId}`, {
      method: 'DELETE',
    }),

  getSubmission: (submissionId: number) =>
    apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}`),

  updateSubmission: (
    submissionId: number,
    payload: { work_date?: string; remark?: string; records: WorkRecordUpsert[] },
  ) =>
    apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}`, {
      method: 'PUT',
      body: payload,
    }),

  submitSubmission: (submissionId: number) =>
    apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}/submit`, {
      method: 'POST',
    }),
}

export interface AdminFilterParams {
  status?: string
  uploader_id?: number | string
  date_from?: string
  date_to?: string
  keyword?: string
  page?: number
  page_size?: number
}

export const adminApi = {
  getStats: () => apiRequest<AdminStats>('/api/admin/stats'),

  listSubmissions: (params: AdminFilterParams = {}) =>
    apiRequest<AdminSubmissionListResponse>(
      `/api/admin/submissions${buildQuery(params as Record<string, string | number | undefined>)}`,
    ),

  getSubmission: (submissionId: number) =>
    apiRequest<SubmissionDetail>(`/api/admin/submissions/${submissionId}`),

  reviewSubmission: (submissionId: number, action: 'approve' | 'reject', review_comment?: string) =>
    apiRequest<SubmissionDetail>(`/api/admin/submissions/${submissionId}/review`, {
      method: 'POST',
      body: { action, review_comment },
    }),

  exportSingle: (submissionId: number, submissionNo: string) =>
    downloadAuthenticatedCsv(`/api/admin/submissions/${submissionId}/export`, `${submissionNo}.csv`),

  exportFiltered: (params: AdminFilterParams = {}) => {
    const { page: _p, page_size: _ps, ...rest } = params
    return downloadAuthenticatedCsv(
      `/api/admin/export${buildQuery(rest as Record<string, string | number | undefined>)}`,
      'worklog_export.csv',
    )
  },

  listUsers: (role?: string) => apiRequest<User[]>(`/api/admin/users${buildQuery({ role })}`),

  createUser: (payload: { username: string; display_name: string; password: string; role?: 'finance' | 'admin' }) =>
    apiRequest<User>('/api/admin/users', {
      method: 'POST',
      body: payload,
    }),

  updateUser: (userId: number, payload: { display_name?: string; is_active?: boolean; password?: string }) =>
    apiRequest<User>(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      body: payload,
    }),
}

export const filesApi = {
  imageUrl: (imageId: number) => `/api/files/images/${imageId}`,
}
