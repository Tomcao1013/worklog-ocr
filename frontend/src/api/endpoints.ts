import { ApiError, apiRequest, downloadAuthenticatedCsv, fetchAuthenticatedBlobUrl, type ExportDownloadReceipt } from './client.ts'
import { formatMoney, formatNumber } from '../utils/format.ts'
import type {
  AccessCardInfo,
  BackupStatusOut,
  ClearSampleDataResult,
  GuideEvent,
  HotBackupResult,
  MobileUploadInfo,
  MobileUploadResult,
  MobileUploadTokenResponse,
  OnboardingStatus,
  ShutdownCheckStatus,
  AdminReviewPayload,
  AdminStats,
  AdminSubmissionListResponse,
  AuditLogListResponse,
  ChangePasswordPayload,
  Employee,
  EmployeeCreatePayload,
  EmployeeLookupItem,
  EmployeeUpdatePayload,
  ExportFormat,
  ExportScope,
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
  SettingsRollbackPreview,
  SettingsRollbackResult,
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
  UserGuideOut,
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

const exportPurposes = {
  formal: '正式发薪工资表',
  non_approved_preview: '含未审核单据，勿直接用于正式发薪',
  mock_demo: '体验模拟演示，勿用于正式发薪',
}

export function formatExportReceipt(receipt: ExportDownloadReceipt): string {
  const purpose = receipt.purpose ? exportPurposes[receipt.purpose] : '用途未确认，请核实后再使用'
  const summary = `当前范围导出 ${formatNumber(receipt.submissionCount)} 单，去重 ${formatNumber(receipt.employeeCount)} 人，工资总额 ${formatMoney(receipt.totalAmount)}`
  const reminder = receipt.reexport ? '。旧导出文件已失效，请用本次新文件替换' : ''
  return `已导出 ${receipt.filename} · ${purpose}。${summary}${reminder}`
}

export function confirmMockExport() {
  return window.confirm('当前包含体验模拟数据，导出文件仅供演示，切勿用于正式发薪。是否继续导出？')
}

async function downloadSubmissionExport(
  path: string,
  params: Record<string, string | number | boolean | undefined>,
  filename: string,
  refreshUser?: () => void,
): Promise<ExportDownloadReceipt> {
  try {
    return await downloadAuthenticatedCsv(path + buildQuery(params), filename)
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 409) throw err
    if (!err.mockExportConfirmRequired && !err.message.includes('体验模拟数据')) throw err
    refreshUser?.()
    if (params.confirm_mock) throw err
    if (!confirmMockExport()) throw new Error('已取消导出')
    return downloadAuthenticatedCsv(path + buildQuery({ ...params, confirm_mock: true }), filename)
  }
}

type ImportOptions = { preview_token?: string | null; skip_errors?: boolean }
type MasterDataFilters = {
  q?: string
  is_active?: boolean
  workshop?: string
  process_type?: ProcessType | ''
  vocab_type?: VocabType | ''
}

function masterDataTransfer(resource: string) {
  const path = `/api/admin/master-data/${resource}`
  return {
    import: (file: File, dryRun = false, options: ImportOptions = {}) => {
      const body = new FormData()
      body.append('file', file)
      return apiRequest<MasterDataImportResult>(
        `${path}/import${buildQuery({ dry_run: dryRun || undefined, ...options })}`,
        { method: 'POST', body },
      )
    },
    export: (format: ExportFormat = 'xlsx', filters: MasterDataFilters = {}) =>
      downloadAuthenticatedCsv(
        `${path}/export${buildQuery({ ...filters, format })}`,
        `${resource.replace('-', '_')}.${format}`,
      ),
  }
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
  getGuide: () => apiRequest<UserGuideOut>('/api/auth/guide'),
  postGuideEvent: (event: GuideEvent) =>
    apiRequest<UserGuideOut>('/api/auth/guide', {
      method: 'POST',
      body: { event },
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

export const systemApi = {
  downloadDiagnosticBundle: () => downloadAuthenticatedCsv('/api/system/diagnostic-bundle', 'diagnostic-bundle.zip'),
  getShutdownCheck: () => apiRequest<ShutdownCheckStatus>('/api/system/shutdown-check'),
  setDrain: (enabled: boolean) => apiRequest<{ draining: boolean }>('/api/system/drain', {
    method: 'POST', body: { enabled },
  }),
  shutdown: (force = false) => apiRequest<{ status: 'shutting_down' }>(
    `/api/system/shutdown${buildQuery({ force })}`, { method: 'POST' },
  ),
  getOnboardingStatus: () => apiRequest<OnboardingStatus>('/api/system/onboarding-status'),
  clearSampleData: () => apiRequest<ClearSampleDataResult>('/api/system/clear-sample-data', { method: 'POST' }),
  hotBackup: () => apiRequest<HotBackupResult>('/api/system/hot-backup', { method: 'POST', timeoutMs: 120_000 }),
  getBackupStatus: () => apiRequest<BackupStatusOut>('/api/system/backup-status'),
  getAccessCard: () => apiRequest<AccessCardInfo>('/api/system/access-card'),
}

function mobileOptions(token: string) {
  return { headers: { 'X-Mobile-Upload-Token': token }, skipAuthRedirect: true, referrerPolicy: 'no-referrer' as const }
}

export const financeApi = {
  createMobileUploadToken: (payload: { work_date: string; submission_id?: number | null }) =>
    apiRequest<MobileUploadTokenResponse>('/api/finance/mobile-upload-token', { method: 'POST', body: payload }),
  getMobileUploadInfo: (token: string) =>
    apiRequest<MobileUploadInfo>('/api/finance/mobile-upload/info', mobileOptions(token)),
  uploadMobileImages: (token: string, files: File[]) => {
    const body = new FormData()
    for (const file of files) body.append('files', file)
    return apiRequest<MobileUploadResult>('/api/finance/mobile-upload/images', {
      ...mobileOptions(token), method: 'POST', body, timeoutMs: 120_000,
    })
  },

  listActiveEmployees: () => apiRequest<EmployeeLookupItem[]>('/api/finance/employees/lookup'),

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

  deleteEmptyDraft: (submissionId: number) =>
    apiRequest<void>(`/api/finance/submissions/${submissionId}`, { method: 'DELETE' }),

  uploadImages: (submissionId: number, files: File[]) => {
    const form = new FormData()
    files.forEach((file) => form.append('files', file))
    return apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}/images`, {
      method: 'POST',
      body: form,
      timeoutMs: 120_000,
    })
  },

  switchImageToManual: (submissionId: number, imageId: number) =>
    apiRequest<SubmissionDetail>(
      `/api/finance/submissions/${submissionId}/images/${imageId}/switch-to-manual`,
      { method: 'POST' },
    ),

  reprocessImage: (submissionId: number, imageId: number, payload: { version: number; extra_rotate_cw?: 0 | 90 | 180 | 270; reset_rotation?: boolean }) =>
    apiRequest<SubmissionDetail>(
      `/api/finance/submissions/${submissionId}/images/${imageId}/reprocess`,
      { method: 'POST', body: payload, timeoutMs: 120_000 },
    ),

  deleteImage: (submissionId: number, imageId: number, version: number) =>
    apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}/images/${imageId}?version=${version}`, {
      method: 'DELETE',
    }),

  getSubmission: (submissionId: number) =>
    apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}`),

  updateSubmission: (submissionId: number, payload: SubmissionUpdatePayload) =>
    apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}`, {
      method: 'PUT',
      body: payload,
    }),

  submitSubmission: (submissionId: number, payload?: { version?: number }) =>
    apiRequest<SubmissionDetail>(`/api/finance/submissions/${submissionId}/submit`, {
      method: 'POST',
      body: payload,
    }),

  exportSubmission: (
    submissionId: number, format: ExportFormat = 'xlsx', fallbackName?: string,
    confirm_mock?: boolean, refreshUser?: () => void,
  ) =>
    downloadSubmissionExport(
      `/api/finance/submissions/${submissionId}/export`,
      { format, confirm_mock },
      `${fallbackName || `submission_${submissionId}`}.${format}`,
      refreshUser,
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
  q?: string
  has_failed_images?: boolean
  sort_by?: string
  sort_dir?: 'asc' | 'desc'
  triage?: TriageStatus | ''
  has_ocr_failed?: boolean
  low_confidence_only?: boolean
  export_stale_only?: boolean
  export_scope?: ExportScope
  page?: number
  page_size?: number
}

export interface AuditLogFilterParams {
  action?: string
  actor_id?: number | string
  q?: string
  resource_type?: string
  resource_id?: string | number
  order?: 'asc' | 'desc'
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

  getNextPending: (params: AdminFilterParams & { submission_id?: number } = {}) =>
    apiRequest<SubmissionNeighbors & { submission_id: number | null }>(
      `/api/admin/submissions/next-pending${buildQuery({ ...params })}`,
    ),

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
      { method: 'POST', timeoutMs: 120_000 },
    ),

  exportSubmission: (
    submissionId: number,
    format: ExportFormat = 'xlsx',
    fallbackName?: string,
    include_non_approved = false,
    confirm_mock?: boolean,
    refreshUser?: () => void,
  ) =>
    downloadSubmissionExport(
      `/api/admin/submissions/${submissionId}/export`,
      { format, confirm_mock, include_non_approved: include_non_approved || undefined },
      `${fallbackName || `submission_${submissionId}`}.${format}`,
      refreshUser,
    ),

  exportBatch: (
    params: AdminFilterParams = {},
    format: ExportFormat = 'xlsx',
    include_non_approved = false,
    confirm_mock?: boolean,
    refreshUser?: () => void,
  ) => {
    const { page: _p, page_size: _ps, ...rest } = params
    return downloadSubmissionExport(
      '/api/admin/export',
      { ...rest, format, confirm_mock, include_non_approved: include_non_approved || undefined },
      `worklog_export.${format}`,
      refreshUser,
    )
  },

  exportFiltered: (
    params?: AdminFilterParams, format?: ExportFormat, includeNonApproved?: boolean,
    confirm_mock?: boolean, refreshUser?: () => void,
  ): Promise<ExportDownloadReceipt> => adminApi.exportBatch(params, format, includeNonApproved, confirm_mock, refreshUser),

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

export const adminSettingsApi = {
  getRollbackPreview: () => apiRequest<SettingsRollbackPreview>('/api/admin/settings/rollback-preview'),
  rollback: (auditLogId: number) => apiRequest<SettingsRollbackResult>('/api/admin/settings/rollback', {
    method: 'POST', body: { audit_log_id: auditLogId },
  }),
  simulateImpact: (draftValues: Record<string, unknown>) =>
    apiRequest<Record<string, unknown>>('/api/admin/settings/simulate-impact', {
      method: 'POST',
      body: { draft_values: draftValues },
    }),
}

export interface MasterDataDeleteResponse {
  ok: boolean
  action: 'disabled' | 'deleted'
}

export const masterDataApi = {
  getPieceRateImpact: (params: { product_key: string; process_type: ProcessType; workshop?: string }) =>
    apiRequest<{ affected_pending_count: number; approved_frozen_count: number }>(
      `/api/admin/master-data/piece-rates/impact${buildQuery(params)}`,
    ),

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
    ...masterDataTransfer('employees'),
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
    ...masterDataTransfer('piece-rates'),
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
    ...masterDataTransfer('vocabularies'),
  },
}

export const filesApi = {
  imageUrl: (imageId: number, variant: 'proc' | 'orig' | 'thumb' = 'proc') =>
    `/api/files/images/${imageId}?variant=${variant}`,
  fetchImageBlobUrl: (imageId: number, variant: 'proc' | 'orig' | 'thumb' = 'proc', signal?: AbortSignal) =>
    fetchAuthenticatedBlobUrl(filesApi.imageUrl(imageId, variant), signal),
}
