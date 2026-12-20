import { apiRequest, downloadAuthenticatedCsv, fetchAuthenticatedBlobUrl } from './client'
import type {
  AdminReviewPayload,
  AdminStats,
  AdminSubmissionListResponse,
  AuditLogListResponse,
  ChangePasswordPayload,
  Employee,
  EmployeeCreatePayload,
  EmployeeUpdatePayload,
  ExportFormat,
  FinanceSubmissionListResponse,
  FinanceSummaryOut,
  LoginResponse,
  MasterDataImportResult,
  MetricsOverviewOut,
  OCRTestRequest,
  OCRTestResponse,
  PaginatedResponse,
  PieceRate,
  PieceRateCreatePayload,
  PieceRateUpdatePayload,
  ProcessType,
  ReopenPayload,
  SettingsResponse,
  SettingsUpdateRequest,
  SpecVocabulary,
  SpecVocabularyCreatePayload,
  SpecVocabularyUpdatePayload,
  SubmissionDetail,
  SubmissionNeighbors,
  SubmissionStatus,
  SubmissionUpdatePayload,
  TriageStatus,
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
  changePassword: (payload: ChangePasswordPayload) =>
    apiRequest<LoginResponse>('/api/auth/change-password', {
      method: 'POST',
      body: payload,
    }),
}

export interface FinanceListParams {
  status?: SubmissionStatus | ''
  keyword?: string
  date_from?: string
  date_to?: string
  page?: number
  page_size?: number
}

export const financeApi = {
  getSummary: (month: string) =>
    apiRequest<FinanceSummaryOut>(`/api/finance/summary${buildQuery({ month })}`),

  listSubmissions: (params: FinanceListParams = {}) =>
    apiRequest<FinanceSubmissionListResponse>(
      `/api/finance/submissions${buildQuery(params as Record<string, string | number | boolean | undefined | null>)}`,
    ),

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

  exportSubmission: (submissionId: number, format: ExportFormat = 'xlsx', fallbackName?: string) =>
    downloadAuthenticatedCsv(
      `/api/finance/submissions/${submissionId}/export${buildQuery({ format })}`,
      `${fallbackName || `submission_${submissionId}`}.${format}`,
    ),
}

export interface AdminFilterParams {
  date_field?: 'work_date' | 'submitted_at'
  status?: string
  uploader_id?: number | string
  date_from?: string
  date_to?: string
  keyword?: string
  sort?: string
  order?: 'asc' | 'desc'
  triage?: TriageStatus | ''
  has_ocr_failed?: boolean
  low_confidence_only?: boolean
  page?: number
  page_size?: number
}

export interface AuditLogFilterParams {
  action?: string
  actor_id?: number | string
  resource_type?: string
  date_from?: string
  date_to?: string
  tz_offset_minutes?: number
  page?: number
  page_size?: number
}

export const adminApi = {
  getStats: () => apiRequest<AdminStats>('/api/admin/stats'),

  getMetricsOverview: (range: MetricsOverviewOut['range'] = '7d') =>
    apiRequest<MetricsOverviewOut>(`/api/admin/metrics/overview${buildQuery({ range })}`),

  listSubmissions: (params: AdminFilterParams = {}) =>
    apiRequest<AdminSubmissionListResponse>(
      `/api/admin/submissions${buildQuery(params as Record<string, string | number | boolean | undefined | null>)}`,
    ),

  getSubmission: (submissionId: number) =>
    apiRequest<SubmissionDetail>(`/api/admin/submissions/${submissionId}`),

  getNeighbors: (submissionId: number, params: Omit<AdminFilterParams, 'page' | 'page_size'> = {}) =>
    apiRequest<SubmissionNeighbors>(
      `/api/admin/submissions/${submissionId}/neighbors${buildQuery(params as Record<string, string | number | boolean | undefined | null>)}`,
    ),

  reviewSubmission: (
    submissionId: number,
    payloadOrAction: AdminReviewPayload | 'approve' | 'reject',
    review_comment?: string,
  ) => {
    const body: AdminReviewPayload =
      typeof payloadOrAction === 'string'
        ? { action: payloadOrAction, review_comment }
        : payloadOrAction
    return apiRequest<SubmissionDetail>(`/api/admin/submissions/${submissionId}/review`, {
      method: 'POST',
      body,
    })
  },

  reopenSubmission: (submissionId: number, payload: ReopenPayload) =>
    apiRequest<SubmissionDetail>(`/api/admin/submissions/${submissionId}/reopen`, {
      method: 'POST',
      body: payload,
    }),

  reprocessImage: (submissionId: number, imageId: number) =>
    apiRequest<SubmissionDetail>(
      `/api/admin/submissions/${submissionId}/images/${imageId}/reprocess`,
      { method: 'POST' },
    ),

  exportSingle: (
    submissionId: number,
    format: ExportFormat = 'xlsx',
    fallbackName?: string,
    include_non_approved = false,
  ) =>
    downloadAuthenticatedCsv(
      `/api/admin/submissions/${submissionId}/export${buildQuery({
        format,
        include_non_approved: include_non_approved || undefined,
      })}`,
      `${fallbackName || `submission_${submissionId}`}.${format}`,
    ),

  exportFiltered: (
    params: AdminFilterParams = {},
    format: ExportFormat = 'xlsx',
    include_non_approved = false,
  ) => {
    const { page: _p, page_size: _ps, ...rest } = params
    return downloadAuthenticatedCsv(
      `/api/admin/export${buildQuery({
        ...rest,
        format,
        include_non_approved: include_non_approved || undefined,
      } as Record<string, string | number | boolean | undefined | null>)}`,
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

  getSettings: () => apiRequest<SettingsResponse>('/api/admin/settings'),

  updateSettings: (payload: SettingsUpdateRequest) =>
    apiRequest<SettingsResponse>('/api/admin/settings', {
      method: 'PUT',
      body: payload,
    }),

  testOcrSettings: (payload: OCRTestRequest = {}) =>
    apiRequest<OCRTestResponse>('/api/admin/settings/ocr/test', {
      method: 'POST',
      body: payload,
    }),

  listAuditLogs: (params: AuditLogFilterParams = {}) =>
    apiRequest<AuditLogListResponse>(
      `/api/admin/audit-logs${buildQuery(params as Record<string, string | number | boolean | undefined | null>)}`,
    ),
}

export interface MasterDataDeleteResponse {
  ok: boolean
  action: 'disabled' | 'deleted'
}

export const masterDataApi = {
  employees: {
    list: (
      params: {
        q?: string
        keyword?: string
        workshop?: string
        is_active?: boolean
        sort?: string
        order?: 'asc' | 'desc'
        page?: number
        page_size?: number
      } = {},
    ) =>
      apiRequest<PaginatedResponse<Employee>>(
        `/api/admin/master-data/employees${buildQuery(params as Record<string, string | number | boolean | undefined | null>)}`,
      ),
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
    remove: (employeeId: number, hard = false) =>
      apiRequest<MasterDataDeleteResponse>(
        `/api/admin/master-data/employees/${employeeId}${buildQuery({ hard: hard || undefined })}`,
        { method: 'DELETE' },
      ),
    import: (file: File, dryRun = false) =>
      apiRequest<MasterDataImportResult>(
        `/api/admin/master-data/employees/import${buildQuery({ dry_run: dryRun || undefined })}`,
        {
          method: 'POST',
          body: buildImportFormData(file),
        },
      ),
    export: (format: ExportFormat = 'xlsx') =>
      downloadAuthenticatedCsv(
        `/api/admin/master-data/employees/export${buildQuery({ format })}`,
        `employees.${format}`,
      ),
  },

  pieceRates: {
    list: (
      params: {
        q?: string
        keyword?: string
        process_type?: ProcessType | ''
        workshop?: string
        is_active?: boolean
        sort?: string
        order?: 'asc' | 'desc'
        page?: number
        page_size?: number
      } = {},
    ) =>
      apiRequest<PaginatedResponse<PieceRate>>(
        `/api/admin/master-data/piece-rates${buildQuery(params as Record<string, string | number | boolean | undefined | null>)}`,
      ),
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
    remove: (rateId: number, hard = false) =>
      apiRequest<MasterDataDeleteResponse>(
        `/api/admin/master-data/piece-rates/${rateId}${buildQuery({ hard: hard || undefined })}`,
        { method: 'DELETE' },
      ),
    import: (file: File, dryRun = false) =>
      apiRequest<MasterDataImportResult>(
        `/api/admin/master-data/piece-rates/import${buildQuery({ dry_run: dryRun || undefined })}`,
        {
          method: 'POST',
          body: buildImportFormData(file),
        },
      ),
    export: (format: ExportFormat = 'xlsx') =>
      downloadAuthenticatedCsv(
        `/api/admin/master-data/piece-rates/export${buildQuery({ format })}`,
        `piece_rates.${format}`,
      ),
  },

  vocabularies: {
    list: (
      params: {
        q?: string
        keyword?: string
        vocab_type?: VocabType | ''
        category?: VocabCategory | ''
        is_active?: boolean
        sort?: string
        order?: 'asc' | 'desc'
        page?: number
        page_size?: number
      } = {},
    ) =>
      apiRequest<PaginatedResponse<SpecVocabulary>>(
        `/api/admin/master-data/vocabularies${buildQuery(params as Record<string, string | number | boolean | undefined | null>)}`,
      ),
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
    remove: (vocabId: number, hard = false) =>
      apiRequest<MasterDataDeleteResponse>(
        `/api/admin/master-data/vocabularies/${vocabId}${buildQuery({ hard: hard || undefined })}`,
        { method: 'DELETE' },
      ),
    import: (file: File, dryRun = false) =>
      apiRequest<MasterDataImportResult>(
        `/api/admin/master-data/vocabularies/import${buildQuery({ dry_run: dryRun || undefined })}`,
        {
          method: 'POST',
          body: buildImportFormData(file),
        },
      ),
    export: (format: ExportFormat = 'xlsx') =>
      downloadAuthenticatedCsv(
        `/api/admin/master-data/vocabularies/export${buildQuery({ format })}`,
        `vocabularies.${format}`,
      ),
  },
}

export const filesApi = {
  imageUrl: (imageId: number, variant: 'proc' | 'orig' | 'thumb' = 'proc') =>
    `/api/files/images/${imageId}?variant=${variant}`,
  fetchImageBlobUrl: (imageId: number, variant: 'proc' | 'orig' | 'thumb' = 'proc', signal?: AbortSignal) =>
    fetchAuthenticatedBlobUrl(filesApi.imageUrl(imageId, variant), signal),
}
