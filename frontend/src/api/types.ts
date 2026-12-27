// ===== Shared Literals =====
export type Role = 'finance' | 'admin'
export type UserRole = Role

export type FlagSeverity = 'error' | 'warning' | 'info'
export type TriageStatus = 'green' | 'yellow' | 'red'
export type ProcessType = 'main' | 'chemao' | 'chengmao'
export type SectionType = 'upper_main' | 'bottom_process'
export type QuantitySource = 'row_total' | 'daily_sum_fallback' | 'manual'
export type SubmissionStatus = 'draft' | 'pending_review' | 'approved' | 'rejected'
export type OCRStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'manual'
export type VocabType = 'hint_term' | 'alias_rule'
export type VocabCategory = 'product' | 'craft' | 'unit' | 'process'
export type ExportFormat = 'xlsx' | 'csv'
export type ExportScope = 'due' | 'stale'
export type GuideStep = 'new' | 'started' | 'uploaded' | 'completed'
export type GuideEvent = 'start' | 'skip'

export interface UserGuideOut {
  step: GuideStep
  skipped: boolean
}

export interface BackupStatusOut {
  last_backup_at: string | null
  days_since_last_backup: number | null
  backup_interval_days: number
  due: boolean
}

// ===== Auth & Users =====
export interface User {
  ocr_provider?: string | null
  is_mock_mode?: boolean | null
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

export interface DuplicateSubmissionRef {
  id?: number | null
  submission_no?: string | null
  work_date?: string | null
  status?: SubmissionStatus | null
  can_view?: boolean
}

export interface FlagItem {
  code: string
  severity: FlagSeverity
  field: string
  message: string
  suggested_value?: unknown
  meta?: (Record<string, unknown> & {
    existing_submissions?: (DuplicateSubmissionRef | string)[]
    duplicate_submission_id?: number | string
  }) | null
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
export interface RedInkCandidate {
  text_raw: string
  numeric_value?: number | null
  zone: 'header_or_title' | 'in_grid' | 'bottom_process' | 'spec_or_other'
  has_brace?: boolean
  linked_row_refs?: string[]
  location_hint?: string | null
  confidence?: number | null
  applicable?: boolean
  exclude_reason?: string | null
}

interface SharedOcrEvidence {
  document_confidence?: number
  red_ink_candidates?: RedInkCandidate[]
  price_source?: string
  price_arbitration?: { selected?: string | number; selected_text?: string; candidates?: number[]; applicable_candidates?: RedInkCandidate[] }
  bottom_total_altered?: boolean
  auto_rotated_cw?: number
}

export interface ImageOcrEvidence extends SharedOcrEvidence {
  confidence_breakdown?: Array<{
    row_seq: number
    row_total?: number
    daily_cells?: Array<{ col_index: number; confidence: number }>
  }>
}

export type BboxNorm = [number, number, number, number]

export interface EmployeeSuggestion {
  emp_code: string
  process_type?: ProcessType | null
  name: string
  workshop: string
  reason?: string
}

export interface RecordOcrEvidence extends SharedOcrEvidence {
  bbox_image_rev?: number | null
  bbox_norm?: BboxNorm | null
  cell_bboxes?: Record<string, BboxNorm>
  confidence_breakdown?: {
    min_day_index?: number
    min_day_confidence?: number
    row_total?: number
    overall?: number
  }
  quantity_source?: QuantitySource
  section?: SectionType
  block_index?: number
  raw_label?: string
}

export interface SubmissionImage {
  id: number
  submission_id: number
  original_filename: string
  sort_order: number
  ocr_provider: string
  prompt_version?: string | null
  ocr_status: OCRStatus
  ocr_original_amount?: number | string | null
  ocr_generation?: number
  ocr_started_at?: string | null
  image_rev?: number
  ocr_evidence?: ImageOcrEvidence | null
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
  ocr_evidence?: RecordOcrEvidence | null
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
  rule_change_notice?: string | null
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
  export_stale?: boolean
  created_at: string
  updated_at: string
  images: SubmissionImage[]
  records: WorkRecord[]
  review_events: ReviewEventOut[]
  validation: ValidationSummary
}

export interface SubmissionUpdatePayload {
  deleted_record_ids?: number[]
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
  export_stale?: boolean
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
  first_image_id?: number | null
  first_image_rev?: number | null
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
  remark: string
  review_comment_summary: string | null
  total_amount: number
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
  recent: FinanceSummaryItem[]
}

// ===== Admin =====
export interface AdminStats {
  pending_review: number
  today_submitted: number
  export_due_count: number
  reexport_due_count: number
  business_date: string
  today_drafts: number
  today_pending: number
  today_unexported: number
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
  next_in_queue_id?: number | null
  remaining_in_queue?: number
  remaining_global_pending?: number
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
  risk_acknowledgements?: string[]
}

export type ReviewRequest = AdminReviewPayload

export interface ReopenPayload {
  reason: string
  version?: number
}

// ===== Settings =====
export type SettingValueType = 'str' | 'int' | 'float' | 'bool' | 'secret'
export type SettingSource = 'db' | 'env' | 'default'

export interface SettingsItemOut {
  key: string
  needs_url_resave?: boolean
  group: string
  label: string
  description: string
  value_type: SettingValueType
  value: unknown
  source: SettingSource
  fallback_value?: unknown
  fallback_source?: 'env' | 'default' | string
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

export interface SettingsRollbackChange {
  key: string
  label: string
  current_value: unknown
  target_value: unknown
  target_clear: boolean
}

export interface SettingsRollbackPreview {
  available: boolean
  audit_log_id: number | null
  created_at: string | null
  actor_name: string | null
  changes: SettingsRollbackChange[]
  skipped_secret_keys: string[]
  blocked_reason: string | null
}

export interface SettingsRollbackResult {
  settings: SettingsResponse
  rolled_back_keys: string[]
  skipped_secret_keys: string[]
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
  actor_name_snapshot?: string | null
  actor_username?: string | null
  action: string
  resource_type: string
  resource_id?: string | null
  summary: string
  diff?: unknown
  ip_address?: string | null
  created_at: string
}

export type AuditLogItem = AuditLogOut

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

export type EmployeeLookupItem = Pick<Employee, 'emp_code' | 'name' | 'workshop'>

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

export interface ImportFieldDiff {
  field: string
  label?: string
  before: unknown
  after: unknown
}

export interface ImportRowResult {
  row: number
  action: 'create' | 'update' | 'skip' | 'error'
  key: string
  message: string
  changes?: ImportFieldDiff[]
  field_diffs?: ImportFieldDiff[]
}

export interface MobileUploadTokenResponse {
  token: string
  upload_url: string
  expires_at: string
  submission_id: number | null
}

export interface MobileUploadInfo {
  work_date: string
  submission_id: number | null
  submission_no: string | null
  expires_at: string
  max_image_bytes: number
  uploaded_count: number
  submission_version?: number
  latest_image_id?: number
}

export interface MobileUploadResult {
  submission_id: number
  submission_no: string
  uploaded_count: number
  images: Array<{ id: number; original_filename: string; ocr_status: OCRStatus }>
}

export interface OnboardingStatus {
  initial_password_changed: boolean
  real_ocr_configured: boolean
  has_real_ocr_submission: boolean
  formal_master_data_ready: boolean
  finance_account_ready: boolean
  all_completed: boolean
  has_legacy_sample_data: boolean
  sample_employee_count: number
  sample_piece_rate_count: number
  is_mock_mode: boolean
}

export interface ClearSampleDataResult {
  deleted_employees: number
  deleted_piece_rates: number
  skipped_referenced: number
}

export interface ShutdownCheckStatus {
  last_backup_at: string | null
  days_since_last_backup: number | null
  is_localhost_request: boolean
  active_ocr_count: number
  in_flight_requests: number
  active_users_count: number
  active_users: Array<{ display_name: string; role: UserRole; last_seen_seconds_ago: number }>
  draining: boolean
  today_drafts: number
  today_pending: number
  today_unexported: number
  can_shutdown_safely: boolean
  ocr_provider: string
  is_mock_mode: boolean
  version: string
}

export interface HotBackupResult {
  filename: string
  size_bytes: number
  created_at: string
  backup_dir: string
}

export interface AccessCardInfo {
  lan_url: string
  hostname_url: string
  local_url: string
  ocr_provider: string
  is_mock_mode: boolean
  copy_text: string
}

export interface MasterDataImportResult {
  preview_token?: string | null
  field_diffs?: ImportFieldDiff[]
  error_rows?: Array<Record<string, unknown>>
  created: number
  updated: number
  skipped: number
  dry_run: boolean
  errors: string[]
  rows: ImportRowResult[]
}
