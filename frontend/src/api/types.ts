// ===== Shared Literals =====
export type Role = 'finance' | 'admin'
export type UserRole = Role

export type FlagSeverity = 'error' | 'warning' | 'info'
export type TriageStatus = 'green' | 'yellow' | 'red'
export type ProcessType = 'main' | 'chemao' | 'chengmao'
export type SectionType = 'upper_main' | 'bottom_process'
export type QuantitySource = 'row_total' | 'daily_sum_fallback' | 'manual'
export type SubmissionStatus = 'draft' | 'pending_review' | 'approved' | 'rejected'
export type OCRStatus = 'pending' | 'processing' | 'completed' | 'failed'
export type VocabType = 'hint_term' | 'alias_rule'
export type VocabCategory = 'product' | 'craft' | 'unit' | 'process'
export type ExportFormat = 'xlsx' | 'csv'

// ===== Auth & Users =====
export interface User {
  id: number
  username: string
  display_name: string
  role: Role
  is_active: boolean
  last_login_at?: string | null
  created_at: string
}

export interface LoginResponse {
  access_token: string
  token_type: string
  user: User
}

export type TokenResponse = LoginResponse

export interface ChangePasswordPayload {
  current_password: string
  new_password: string
}

export interface UserCreatePayload {
  username: string
  display_name: string
  password: string
  role?: Role
}

export interface UserUpdatePayload {
  display_name?: string
  role?: Role
  is_active?: boolean
  password?: string
}

// ===== OCR & Validation =====
export interface OCRSnapshot {
  staff_code: string
  staff_name: string
  process_type: ProcessType
  product_spec: string
  quantity: number | null
  unit: string
  unit_price: number | null
}

export interface FlagItem {
  code: string
  severity: FlagSeverity
  field: string
  message: string
  suggested_value?: unknown
  meta?: Record<string, unknown> | null
  resolved: boolean
}

export interface DateColumnHeader {
  col_index: number
  raw_text?: string | null
  day_number?: number | null
  sub_annotation?: string | null
  suggested_day?: number | null
}

export interface ExtraSpecAnnotation {
  text_raw: string
  is_red_ink?: boolean
  location_hint?: string | null
}

export interface PreprocessMeta {
  orig_width: number
  orig_height: number
  proc_width: number
  proc_height: number
  exif_orientation?: number | null
  applied_extra_rotate_cw?: number
  low_resolution?: boolean
}

export interface DailyCell {
  id?: number | null
  col_index: number
  day_number?: number | null
  date_header_raw?: string | null
  raw_text?: string | null
  value?: number | null
  is_altered: boolean
  is_red_ink: boolean
  confidence?: number | null
}

export interface DailyCellUpsertPayload {
  col_index: number
  day_number?: number | null
  date_header_raw?: string | null
  raw_text?: string | null
  value?: number | null
  is_altered?: boolean
  is_red_ink?: boolean
  confidence?: number | null
}

export interface ProcessTotals {
  upper_sum?: number | null
  main_sum?: number | null
  chemao_sum?: number | null
  chengmao_sum?: number | null
}

export interface TriageSummary {
  green?: number
  yellow?: number
  red?: number
}

export interface ValidationThresholds {
  ocr_low_confidence: number
  workload_high_warning: number
}

export interface BatchError {
  code: string
  message: string
}

export type BatchErrorItem = BatchError

export interface ValidationSummary {
  can_submit: boolean
  error_count: number
  warning_count: number
  unresolved_warning_count: number
  batch_errors: BatchError[]
  sheet_issues: Record<string, FlagItem[]>
  record_issues: Record<string, FlagItem[]>
  thresholds: ValidationThresholds
}

// ===== Submissions & Records (3-tier) =====
export interface SubmissionImage {
  id: number
  submission_id: number
  original_filename: string
  sort_order: number
  ocr_provider: string
  prompt_version?: string | null
  ocr_status: OCRStatus
  created_at: string
  ocr_error?: string | null
  preprocess_meta?: PreprocessMeta | null
  sheet_no?: string | null
  form_title?: string | null
  product_name_raw?: string | null
  price_field_text_raw?: string | null
  extra_specs: ExtraSpecAnnotation[]
  normalized_product?: string | null
  main_unit_price?: number | null
  date_columns: DateColumnHeader[]
  upper_grand_total_raw?: string | null
  upper_grand_total?: number | null
  triage_status: TriageStatus
  flags: FlagItem[]
  resolved_sheet_flags: string[]
  process_totals: ProcessTotals
  /** Client-only optimistic preview URL while uploading */
  local_preview_url?: string
}

export interface SubmissionImageUpdatePayload {
  id: number
  sheet_no?: string | null
  normalized_product?: string | null
  main_unit_price?: number | null
  resolved_sheet_flags?: string[]
}

export interface WorkRecord {
  id: number
  submission_id: number
  image_id: number | null
  row_index: number
  section: SectionType
  block_index: number
  emp_label_raw: string
  staff_code: string
  staff_name: string
  workshop: string
  process_type: ProcessType
  product_spec: string
  quantity: number | null
  quantity_source: QuantitySource
  unit: string
  unit_price: number | null
  amount: number | null
  confidence: number | null
  is_altered: boolean
  flags: FlagItem[]
  resolved_flags: string[]
  is_verified: boolean
  is_manually_edited: boolean
  ocr_snapshot: OCRSnapshot | null
  daily_cells: DailyCell[]
  note: string | null
  created_at: string
  updated_at: string
}

export interface WorkRecordUpsertPayload {
  id?: number | null
  image_id?: number | null
  row_index: number
  section: SectionType
  block_index: number
  emp_label_raw: string
  staff_code: string
  staff_name: string
  workshop: string
  process_type: ProcessType
  product_spec: string
  quantity: number | null
  quantity_source: QuantitySource
  unit: string
  unit_price: number | null
  note?: string | null
  is_verified: boolean
  is_altered?: boolean
  resolved_flags?: string[]
  daily_cells?: DailyCellUpsertPayload[] | null
}

export interface ReviewAnnotation {
  image_id?: number | null
  record_id?: number | null
  field?: string | null
  message: string
}

export interface ReviewEventOut {
  id: number
  submission_id: number
  action: 'submit' | 'approve' | 'reject' | 'reopen'
  from_status: string
  to_status: string
  actor_id: number
  actor_name: string
  comment?: string | null
  annotations: ReviewAnnotation[]
  created_at: string
}

export interface SubmissionDetail {
  id: number
  submission_no: string
  uploader_id: number
  uploader_name: string
  uploader_username: string
  work_date: string
  remark: string
  status: SubmissionStatus
  version: number
  reviewer_id: number | null
  reviewer_name: string | null
  review_comment: string | null
  submitted_at: string | null
  reviewed_at: string | null
  exported_at?: string | null
  created_at: string
  updated_at: string
  images: SubmissionImage[]
  records: WorkRecord[]
  review_events: ReviewEventOut[]
  validation: ValidationSummary
}

export interface SubmissionUpdatePayload {
  work_date?: string
  remark?: string
  version?: number
  images?: SubmissionImageUpdatePayload[]
  records: WorkRecordUpsertPayload[]
}

export interface SubmissionListItem {
  id: number
  submission_no: string
  work_date: string
  remark: string
  status: SubmissionStatus
  version: number
  reviewer_name?: string | null
  review_comment: string | null
  submitted_at: string | null
  reviewed_at: string | null
  exported_at?: string | null
  created_at: string
  updated_at: string
  image_count: number
  record_count: number
  manually_edited_count: number
  verified_count: number
  total_amount: number
  sheet_count: number
  triage_summary: TriageSummary
}

export interface FinanceSubmissionListItem extends SubmissionListItem {
  ocr_failed_count: number
  ocr_processing_count: number
}

export interface StatusCounts {
  all: number
  draft: number
  pending_review: number
  approved: number
  rejected: number
}

export interface FinanceSubmissionListResponse {
  items: FinanceSubmissionListItem[]
  total: number
  page: number
  page_size: number
  status_counts: StatusCounts
}

export interface FinanceSummaryItem {
  id: number
  submission_no: string
  work_date: string
  status: SubmissionStatus
  image_count: number
  record_count: number
  review_comment: string | null
  submitted_at: string | null
  reviewed_at: string | null
  updated_at: string
}

export interface FinanceMonthSummary {
  month: string
  approved_count: number
  approved_amount: number
  unexported_count: number
}

export interface FinanceSummaryOut {
  rejected_count: number
  draft_count: number
  pending_review_count: number
  rejected: FinanceSummaryItem[]
  drafts: FinanceSummaryItem[]
  pending: FinanceSummaryItem[]
  month: FinanceMonthSummary
}

// ===== Admin =====
export interface AdminStats {
  pending_review: number
  today_submitted: number
  approved: number
  rejected: number
  oldest_pending_hours: number | null
  ocr_failed_images: number
}

export interface AdminSubmissionListItem extends SubmissionListItem {
  uploader_id: number
  uploader_name: string
  uploader_username: string
  low_confidence_count: number
}

export interface AdminSubmissionListResponse {
  items: AdminSubmissionListItem[]
  total: number
  page: number
  page_size: number
  status_counts: StatusCounts
}

export interface SubmissionNeighbors {
  prev_id: number | null
  next_id: number | null
  next_pending_id: number | null
  remaining_pending_count: number
}

export interface AdminReviewPayload {
  action: 'approve' | 'reject'
  review_comment?: string
  version?: number
  annotations?: ReviewAnnotation[]
}

export interface ReopenPayload {
  reason: string
  version?: number
}

// ===== Settings =====
export type SettingValueType = 'str' | 'int' | 'float' | 'bool' | 'secret'
export type SettingSource = 'db' | 'env' | 'default'

export interface SettingsItemOut {
  key: string
  group: string
  label: string
  description: string
  value_type: SettingValueType
  value: unknown
  source: SettingSource
  is_secret: boolean
  has_value: boolean
  version: number
  updated_at?: string | null
  constraints: {
    min?: number
    max?: number
    choices?: string[]
  }
}

export interface EnvOnlySetting {
  key: string
  label: string
  description: string
}

export interface SettingsResponse {
  items: SettingsItemOut[]
  env_only: EnvOnlySetting[]
}

export interface SettingUpdateItem {
  key: string
  value?: unknown
  clear?: boolean
  version?: number
}

export interface SettingsUpdateRequest {
  items: SettingUpdateItem[]
}

export interface OCRTestRequest {
  provider?: string
  api_base_url?: string
  api_key?: string
  clear_api_key?: boolean
  model?: string
  structured_mode?: string
  timeout_seconds?: number
}

export interface OCRTestResponse {
  ok: boolean
  provider: string
  model: string
  latency_ms: number
  structured_mode_used?: string | null
  json_schema_supported?: boolean | null
  message: string
}

// ===== Audit & Metrics =====
export interface AuditLogOut {
  id: number
  actor_id?: number | null
  actor_name?: string | null
  actor_username?: string | null
  action: string
  resource_type: string
  resource_id?: string | null
  summary: string
  diff?: unknown
  ip_address?: string | null
  created_at: string
}

export interface AuditLogListResponse {
  items: AuditLogOut[]
  total: number
  page: number
  page_size: number
}

export interface OcrErrorCount {
  error_code: string
  count: number
}

export interface OcrModelUsage {
  model: string | null
  provider: string
  calls: number
  prompt_tokens: number
  completion_tokens: number
  estimated_cost: number | null
}

export interface OcrUsageOut {
  calls: number
  failed_calls: number
  prompt_tokens: number
  completion_tokens: number
  calls_missing_usage: number
  estimated_cost: number | null
  cost_per_submission: number | null
  latency_p50_ms: number | null
  latency_p95_ms: number | null
  top_errors: OcrErrorCount[]
  by_model: OcrModelUsage[]
  last_success_at: string | null
  price_input_per_mtok: number
  price_output_per_mtok: number
}

export interface UploaderThroughput {
  user_id: number
  display_name: string
  submitted_count: number
}

export interface ReviewerThroughput {
  user_id: number
  display_name: string
  approved_count: number
  rejected_count: number
}

export interface ThroughputOut {
  uploaders: UploaderThroughput[]
  reviewers: ReviewerThroughput[]
}

export interface MetricsQualityOut {
  avg_review_hours: number | null
  manual_edit_rate: number | null
  low_confidence_rate: number | null
  rejection_rate: number | null
}

export interface MetricsOverviewOut extends MetricsQualityOut {
  range: '1d' | '7d' | '30d'
  usage: OcrUsageOut
  quality: MetricsQualityOut
  throughput: ThroughputOut
  rejected_awaiting_fix_count: number
  pending_review_count: number
  oldest_pending_hours?: number | null
  ocr_failed_images_count: number
  ocr_processing_images_count: number
  ocr_total_calls: number
  ocr_success_rate?: number | null
  ocr_avg_latency_ms?: number | null
}

export interface PaginatedResponse<T> {
  items: T[]
  total: number
  page: number
  page_size: number
}

// ===== Master Data =====
export interface Employee {
  id: number
  emp_code: string
  name: string
  workshop: string
  is_active: boolean
  created_at: string
  updated_at: string
}

export interface EmployeeCreatePayload {
  emp_code: string
  name: string
  workshop?: string
  is_active?: boolean
}

export interface EmployeeUpdatePayload {
  emp_code?: string
  name?: string
  workshop?: string
  is_active?: boolean
}

export interface PieceRate {
  id: number
  product_key: string
  process_type: ProcessType
  unit_price: number
  workshop: string
  is_active: boolean
  remark?: string | null
  created_at: string
  updated_at: string
}

export interface PieceRateCreatePayload {
  product_key: string
  process_type: ProcessType
  unit_price: number
  workshop?: string
  is_active?: boolean
  remark?: string | null
}

export interface PieceRateUpdatePayload {
  product_key?: string
  process_type?: ProcessType
  unit_price?: number
  workshop?: string
  is_active?: boolean
  remark?: string | null
}

export interface SpecVocabulary {
  id: number
  vocab_type: VocabType
  category: VocabCategory
  raw_pattern: string
  canonical_value?: string | null
  priority: number
  is_active: boolean
  created_at: string
  updated_at: string
}

export interface SpecVocabularyCreatePayload {
  vocab_type: VocabType
  category?: VocabCategory
  raw_pattern: string
  canonical_value?: string | null
  priority?: number
  is_active?: boolean
}

export interface SpecVocabularyUpdatePayload {
  vocab_type?: VocabType
  category?: VocabCategory
  raw_pattern?: string
  canonical_value?: string | null
  priority?: number
  is_active?: boolean
}

export interface ImportRowResult {
  row: number
  action: 'create' | 'update' | 'skip' | 'error'
  key: string
  message: string
}

export interface MasterDataImportResult {
  created: number
  updated: number
  skipped: number
  dry_run: boolean
  errors: string[]
  rows: ImportRowResult[]
}
