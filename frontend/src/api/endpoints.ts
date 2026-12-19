import { apiRequest, downloadAuthenticatedCsv, fetchAuthenticatedBlobUrl } from './client'
import type {
  AdminStats,
  AdminSubmissionListResponse,
  Employee,
  EmployeeCreatePayload,
  EmployeeUpdatePayload,
  ExportFormat,
  FinanceSubmissionListResponse,
  LoginResponse,
  MasterDataImportResult,
  PieceRate,
  PieceRateCreatePayload,
  PieceRateUpdatePayload,
  ProcessType,
  SpecVocabulary,
  SpecVocabularyCreatePayload,
  SpecVocabularyUpdatePayload,
  SubmissionDetail,
  SubmissionStatus,
  SubmissionUpdatePayload,
  User,
  UserCreatePayload,
  UserUpdatePayload,
  VocabCategory,
  VocabType,
} from './types'

function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      sp.set(k, String(v))
    }
  }
  const str = sp.toString()
  return str ? `?${str}` : ''
}

function buildImportFormData(file: File): FormData {
  const form = new FormData()
  form.append('file', file)
  return form
}

export const authApi = {
  login: (username: string, password: string) =>
    apiRequest<LoginResponse>('/api/auth/login', {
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

  reprocessImage: (submissionId: number, imageId: number) =>
    apiRequest<SubmissionDetail>(
      `/api/finance/submissions/${submissionId}/images/${imageId}/reprocess`,
      { method: 'POST' },
    ),

  deleteImage: (submissionId: number, imageId: number) =>
    apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}/images/${imageId}`, {
      method: 'DELETE',
    }),

  getSubmission: (submissionId: number) =>
    apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}`),

  updateSubmission: (submissionId: number, payload: SubmissionUpdatePayload) =>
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

  exportSingle: (submissionId: number, format: ExportFormat = 'xlsx', fallbackName?: string) =>
    downloadAuthenticatedCsv(
      `/api/admin/submissions/${submissionId}/export${buildQuery({ format })}`,
      `${fallbackName || `submission_${submissionId}`}.${format}`,
    ),

  exportFiltered: (params: AdminFilterParams = {}, format: ExportFormat = 'xlsx') => {
    const { page: _p, page_size: _ps, ...rest } = params
    return downloadAuthenticatedCsv(
      `/api/admin/export${buildQuery({ ...rest, format } as Record<string, string | number | undefined>)}`,
      `worklog_export.${format}`,
    )
  },

  listUsers: (role?: string) => apiRequest<User[]>(`/api/admin/users${buildQuery({ role })}`),

  createUser: (payload: UserCreatePayload) =>
    apiRequest<User>('/api/admin/users', {
      method: 'POST',
      body: payload,
    }),

  updateUser: (userId: number, payload: UserUpdatePayload) =>
    apiRequest<User>(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      body: payload,
    }),
}

export const masterDataApi = {
  employees: {
    list: (params: { keyword?: string; is_active?: boolean } = {}) =>
      apiRequest<Employee[]>(`/api/admin/master-data/employees${buildQuery(params)}`),
    create: (payload: EmployeeCreatePayload) =>
      apiRequest<Employee>('/api/admin/master-data/employees', {
        method: 'POST',
        body: payload,
      }),
    update: (employeeId: number, payload: EmployeeUpdatePayload) =>
      apiRequest<Employee>(`/api/admin/master-data/employees/${employeeId}`, {
        method: 'PATCH',
        body: payload,
      }),
    remove: (employeeId: number) =>
      apiRequest<void>(`/api/admin/master-data/employees/${employeeId}`, {
        method: 'DELETE',
      }),
    import: (file: File) =>
      apiRequest<MasterDataImportResult>('/api/admin/master-data/employees/import', {
        method: 'POST',
        body: buildImportFormData(file),
      }),
  },

  pieceRates: {
    list: (params: { keyword?: string; process_type?: ProcessType | '' } = {}) =>
      apiRequest<PieceRate[]>(`/api/admin/master-data/piece-rates${buildQuery(params)}`),
    create: (payload: PieceRateCreatePayload) =>
      apiRequest<PieceRate>('/api/admin/master-data/piece-rates', {
        method: 'POST',
        body: payload,
      }),
    update: (rateId: number, payload: PieceRateUpdatePayload) =>
      apiRequest<PieceRate>(`/api/admin/master-data/piece-rates/${rateId}`, {
        method: 'PATCH',
        body: payload,
      }),
    remove: (rateId: number) =>
      apiRequest<void>(`/api/admin/master-data/piece-rates/${rateId}`, {
        method: 'DELETE',
      }),
    import: (file: File) =>
      apiRequest<MasterDataImportResult>('/api/admin/master-data/piece-rates/import', {
        method: 'POST',
        body: buildImportFormData(file),
      }),
  },

  vocabularies: {
    list: (params: { vocab_type?: VocabType | ''; category?: VocabCategory | ''; keyword?: string } = {}) =>
      apiRequest<SpecVocabulary[]>(`/api/admin/master-data/vocabularies${buildQuery(params)}`),
    create: (payload: SpecVocabularyCreatePayload) =>
      apiRequest<SpecVocabulary>('/api/admin/master-data/vocabularies', {
        method: 'POST',
        body: payload,
      }),
    update: (vocabId: number, payload: SpecVocabularyUpdatePayload) =>
      apiRequest<SpecVocabulary>(`/api/admin/master-data/vocabularies/${vocabId}`, {
        method: 'PATCH',
        body: payload,
      }),
    remove: (vocabId: number) =>
      apiRequest<void>(`/api/admin/master-data/vocabularies/${vocabId}`, {
        method: 'DELETE',
      }),
    import: (file: File) =>
      apiRequest<MasterDataImportResult>('/api/admin/master-data/vocabularies/import', {
        method: 'POST',
        body: buildImportFormData(file),
      }),
  },
}

export const filesApi = {
  imageUrl: (imageId: number, variant: 'proc' | 'orig' = 'proc') =>
    `/api/files/images/${imageId}?variant=${variant}`,
  fetchImageBlobUrl: (imageId: number, variant: 'proc' | 'orig' = 'proc', signal?: AbortSignal) =>
    fetchAuthenticatedBlobUrl(filesApi.imageUrl(imageId, variant), signal),
}
