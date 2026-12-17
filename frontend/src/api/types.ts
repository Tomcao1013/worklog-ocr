export type UserRole = 'finance' | 'admin'
export type SubmissionStatus = 'draft' | 'pending_review' | 'approved' | 'rejected'
export type OCRStatus = 'pending' | 'completed' | 'failed'

export interface User {
  id: number
  username: string
  display_name: string
  role: UserRole
  is_active: boolean
  created_at: string
}

export interface TokenResponse {
  access_token: string
  token_type: string
  user: User
}

export interface OCRSnapshot {
  staff_name: string
  staff_code: string
  workload: number | null
  unit: string | null
}

export interface ValidationThresholds {
  ocr_low_confidence: number
  workload_high_warning: number
}

export interface RecordIssueItem {
  field: string
  code: string
  message: string
  related_record_ids?: number[] | null
}

export interface RecordIssues {
  errors: RecordIssueItem[]
  warnings: RecordIssueItem[]
}

export interface BatchErrorItem {
  code: string
  message: string
}

export interface ValidationSummary {
  can_submit: boolean
  error_count: number
  warning_count: number
  batch_errors: BatchErrorItem[]
  record_issues: Record<string, RecordIssues>
  thresholds: ValidationThresholds
}

export interface SubmissionImage {
  id: number
  submission_id: number
  original_filename: string
  sort_order: number
  ocr_provider: string
  ocr_status: OCRStatus
  created_at: string
  ocr_error?: string | null
  /** Client-only optimistic preview URL while uploading */
  local_preview_url?: string
}

export interface WorkRecord {
  id: number | null
  /** Stable client-side key for React rendering & focus targeting */
  client_key: string
  submission_id: number
  image_id: number | null
  row_index: number
  staff_name: string
  staff_code: string
  workload: number | null
  /** Raw string input for smooth editing of decimals/empty */
  workload_input: string
  unit: string | null
  note: string | null
  confidence: number | null
  is_verified: boolean
  is_manually_edited: boolean
  ocr_snapshot: OCRSnapshot | null
  created_at?: string
  updated_at?: string
}

export interface WorkRecordAPI {
  id: number
  submission_id: number
  image_id: number | null
  row_index: number
  staff_name: string
  staff_code: string
  workload: number | null
  unit: string | null
  note: string | null
  confidence: number | null
  is_verified: boolean
  is_manually_edited: boolean
  ocr_snapshot: OCRSnapshot | null
  created_at: string
  updated_at: string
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
  reviewer_id: number | null
  reviewer_name: string | null
  review_comment: string | null
  submitted_at: string | null
  reviewed_at: string | null
  created_at: string
  updated_at: string
  images: SubmissionImage[]
  records: WorkRecordAPI[]
  validation: ValidationSummary
}

export interface SubmissionListItem {
  id: number
  submission_no: string
  work_date: string
  remark: string
  status: SubmissionStatus
  review_comment: string | null
  submitted_at: string | null
  reviewed_at: string | null
  created_at: string
  updated_at: string
  image_count: number
  record_count: number
  manually_edited_count: number
  verified_count: number
}

export interface StatusCounts {
  all: number
  draft: number
  pending_review: number
  approved: number
  rejected: number
}

export interface FinanceSubmissionListResponse {
  items: SubmissionListItem[]
  total: number
  page: number
  page_size: number
  status_counts: StatusCounts
}

export interface AdminStats {
  pending_review: number
  today_submitted: number
  approved: number
  rejected: number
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
}

export interface WorkRecordUpsert {
  id: number | null
  image_id: number | null
  row_index: number
  staff_name: string
  staff_code: string
  workload: number | null
  unit: string | null
  note: string | null
  is_verified: boolean
}
