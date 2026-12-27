from datetime import date, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

# ===== Shared Literals =====
FlagSeverity = Literal["error", "warning", "info"]
ProcessType = Literal["main", "chemao", "chengmao"]
SectionType = Literal["upper_main", "bottom_process"]
QuantitySource = Literal["row_total", "daily_sum_fallback", "manual"]
TriageStatus = Literal["green", "yellow", "red"]
SubmissionStatus = Literal["draft", "pending_review", "approved", "rejected"]
OCRStatus = Literal["pending", "processing", "completed", "failed", "manual"]
VocabType = Literal["hint_term", "alias_rule"]
VocabCategory = Literal["product", "craft", "unit", "process"]


GuideStep = Literal["new", "started", "uploaded", "completed"]
GuideEvent = Literal["start", "skip"]


# ===== Auth =====
class UserGuideOut(BaseModel):
    step: GuideStep
    skipped: bool


class UserGuideEventRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    event: GuideEvent


class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=128)


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=6, max_length=128)


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    username: str
    display_name: str
    role: Literal["finance", "admin"]
    is_active: bool
    last_login_at: datetime | None = None
    created_at: datetime
    ocr_provider: str | None = None
    is_mock_mode: bool | None = None


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: UserOut


# ===== OCR & Validation =====
class OCRSnapshot(BaseModel):
    staff_code: str = ""
    staff_name: str = ""
    process_type: ProcessType = "main"
    product_spec: str = ""
    quantity: float | None = None
    unit: str = "条"
    unit_price: float | None = None


class FlagItemOut(BaseModel):
    code: str
    severity: FlagSeverity
    field: str
    message: str
    suggested_value: Any = None
    meta: dict[str, Any] | None = None
    resolved: bool = False


class DateColumnOut(BaseModel):
    col_index: int
    raw_text: str | None = None
    day_number: int | None = None
    sub_annotation: str | None = None
    suggested_day: int | None = None


class DailyCellOut(BaseModel):
    id: int | None = None
    col_index: int
    day_number: int | None = None
    date_header_raw: str | None = None
    raw_text: str | None = None
    value: float | None = None
    is_altered: bool = False
    is_red_ink: bool = False
    confidence: float | None = None


class DailyCellUpsert(BaseModel):
    col_index: int
    day_number: int | None = None
    date_header_raw: str | None = None
    raw_text: str | None = None
    value: float | None = None
    is_altered: bool = False
    is_red_ink: bool = False
    confidence: float | None = None


class ValidationThresholds(BaseModel):
    ocr_low_confidence: float
    workload_high_warning: float


class BatchErrorItem(BaseModel):
    code: str
    message: str


class ValidationSummary(BaseModel):
    can_submit: bool
    error_count: int
    warning_count: int
    unresolved_warning_count: int = 0
    batch_errors: list[BatchErrorItem] = Field(default_factory=list)
    sheet_issues: dict[str, list[FlagItemOut]] = Field(default_factory=dict)
    record_issues: dict[str, list[FlagItemOut]] = Field(default_factory=dict)
    thresholds: ValidationThresholds


# ===== Submissions & Records =====
class SubmissionImageOut(BaseModel):
    id: int
    submission_id: int
    original_filename: str
    sort_order: int
    ocr_provider: str
    prompt_version: str | None = None
    ocr_status: OCRStatus
    ocr_original_amount: str | None = None
    created_at: datetime
    ocr_error: str | None = None
    ocr_generation: int = 1
    ocr_started_at: datetime | None = None
    image_rev: int = 1
    ocr_evidence: dict[str, Any] | None = None
    preprocess_meta: dict[str, Any] | None = None
    sheet_no: str | None = None
    form_title: str | None = None
    product_name_raw: str | None = None
    price_field_text_raw: str | None = None
    extra_specs: list[dict[str, Any]] = Field(default_factory=list)
    normalized_product: str | None = None
    main_unit_price: float | None = None
    date_columns: list[DateColumnOut] = Field(default_factory=list)
    upper_grand_total_raw: str | None = None
    upper_grand_total: float | None = None
    triage_status: TriageStatus = "yellow"
    flags: list[FlagItemOut] = Field(default_factory=list)
    resolved_sheet_flags: list[str] = Field(default_factory=list)
    process_totals: dict[str, float | None] = Field(default_factory=dict)


class SubmissionImageUpdate(BaseModel):
    id: int
    sheet_no: str | None = None
    normalized_product: str | None = None
    main_unit_price: float | None = None
    resolved_sheet_flags: list[str] = Field(default_factory=list)


class WorkRecordOut(BaseModel):
    id: int
    submission_id: int
    image_id: int | None
    row_index: int
    section: SectionType
    block_index: int
    emp_label_raw: str
    staff_code: str
    staff_name: str
    workshop: str
    process_type: ProcessType
    product_spec: str
    quantity: float | None
    quantity_source: QuantitySource
    unit: str
    unit_price: float | None
    amount: float | None
    confidence: float | None
    is_altered: bool
    flags: list[FlagItemOut] = Field(default_factory=list)
    resolved_flags: list[str] = Field(default_factory=list)
    is_verified: bool
    is_manually_edited: bool
    ocr_snapshot: OCRSnapshot | None = None
    ocr_evidence: dict[str, Any] | None = None
    daily_cells: list[DailyCellOut] = Field(default_factory=list)
    note: str | None
    created_at: datetime
    updated_at: datetime


class ReviewAnnotation(BaseModel):
    image_id: int | None = None
    record_id: int | None = None
    field: str | None = None
    message: str = Field(min_length=1, max_length=500)


class ReviewEventOut(BaseModel):
    id: int
    submission_id: int
    action: Literal["submit", "approve", "reject", "reopen"]
    from_status: str
    to_status: str
    actor_id: int
    actor_name: str
    comment: str | None = None
    annotations: list[ReviewAnnotation] = Field(default_factory=list)
    created_at: datetime


class SubmissionDetail(BaseModel):
    id: int
    submission_no: str
    uploader_id: int
    uploader_name: str
    uploader_username: str
    work_date: date
    remark: str
    status: SubmissionStatus
    version: int = 1
    export_stale: bool
    reviewer_id: int | None = None
    reviewer_name: str | None = None
    review_comment: str | None = None
    submitted_at: datetime | None = None
    reviewed_at: datetime | None = None
    exported_at: datetime | None = None
    created_at: datetime
    updated_at: datetime
    images: list[SubmissionImageOut]
    records: list[WorkRecordOut]
    review_events: list[ReviewEventOut] = Field(default_factory=list)
    validation: ValidationSummary
    rule_change_notice: str | None = None


class ReprocessImageRequest(BaseModel):
    version: int | None = Field(default=None, strict=True)
    extra_rotate_cw: Literal[0, 90, 180, 270] | None = None
    reset_rotation: bool = False

    @field_validator("extra_rotate_cw", mode="before")
    @classmethod
    def require_integer_angle(cls, value):
        if value is not None and type(value) is not int:
            raise ValueError("旋转角度必须为整数")
        return value


class SubmissionListItem(BaseModel):
    id: int
    submission_no: str
    work_date: date
    remark: str
    status: SubmissionStatus
    version: int = 1
    reviewer_name: str | None = None
    review_comment: str | None = None
    submitted_at: datetime | None = None
    reviewed_at: datetime | None = None
    exported_at: datetime | None = None
    created_at: datetime
    updated_at: datetime
    image_count: int
    record_count: int
    manually_edited_count: int
    verified_count: int
    total_amount: float = 0.0
    sheet_count: int = 0
    triage_summary: dict[str, int] = Field(default_factory=dict)


class FinanceSubmissionListItem(SubmissionListItem):
    first_image_id: int | None = None
    first_image_rev: int | None = None
    ocr_failed_count: int = 0
    ocr_processing_count: int = 0


class StatusCounts(BaseModel):
    all: int = 0
    draft: int = 0
    pending_review: int = 0
    approved: int = 0
    rejected: int = 0


class FinanceSubmissionListResponse(BaseModel):
    items: list[FinanceSubmissionListItem]
    total: int
    page: int
    page_size: int
    status_counts: StatusCounts


class FinanceSummaryItem(BaseModel):
    id: int
    submission_no: str
    work_date: date
    status: SubmissionStatus
    image_count: int
    record_count: int
    review_comment: str | None
    submitted_at: datetime | None
    reviewed_at: datetime | None
    updated_at: datetime
    remark: str = ""
    review_comment_summary: str | None = None
    total_amount: float = 0.0


class FinanceMonthSummary(BaseModel):
    month: str
    approved_count: int
    approved_amount: float
    unexported_count: int


class FinanceSummaryOut(BaseModel):
    rejected_count: int
    draft_count: int
    pending_review_count: int
    rejected: list[FinanceSummaryItem]
    drafts: list[FinanceSummaryItem]
    pending: list[FinanceSummaryItem]
    month: FinanceMonthSummary
    recent: list[FinanceSummaryItem] = Field(default_factory=list)


class SubmissionCreate(BaseModel):
    work_date: date | None = None
    remark: str = ""


class WorkRecordUpsert(BaseModel):
    id: int | None = None
    image_id: int | None = None
    row_index: int = 0
    section: SectionType = "upper_main"
    block_index: int = 1
    emp_label_raw: str = ""
    staff_code: str = ""
    staff_name: str = ""
    workshop: str = ""
    process_type: ProcessType = "main"
    product_spec: str = ""
    quantity: float | None = None
    quantity_source: QuantitySource = "manual"
    unit: str = "条"
    unit_price: float | None = None
    note: str | None = None
    is_verified: bool = False
    is_altered: bool = False
    resolved_flags: list[str] = Field(default_factory=list)
    daily_cells: list[DailyCellUpsert] | None = None


class SubmissionSubmitRequest(BaseModel):
    version: int | None = None


class SubmissionUpdate(BaseModel):
    work_date: date | None = None
    remark: str | None = None
    version: int | None = None
    images: list[SubmissionImageUpdate] | None = None
    records: list[WorkRecordUpsert] = Field(default_factory=list)
    deleted_record_ids: list[int] | None = None


SubmissionUpdateRequest = SubmissionUpdate


# ===== Admin =====
class AdminStats(BaseModel):
    pending_review: int = 0
    today_submitted: int = 0
    export_due_count: int = 0
    reexport_due_count: int = 0
    business_date: date
    today_drafts: int = 0
    today_pending: int = 0
    today_unexported: int = 0
    approved: int = 0
    rejected: int = 0
    oldest_pending_hours: float | None = None
    ocr_failed_images: int = 0


class AdminSubmissionListItem(SubmissionListItem):
    export_stale: bool
    uploader_id: int
    uploader_name: str
    uploader_username: str
    low_confidence_count: int = 0


class AdminSubmissionListResponse(BaseModel):
    items: list[AdminSubmissionListItem]
    total: int
    page: int
    page_size: int
    status_counts: StatusCounts = Field(default_factory=StatusCounts)


class ReviewRequest(BaseModel):
    risk_acknowledgements: list[str] | None = None
    action: Literal["approve", "reject"]
    review_comment: str | None = None
    version: int | None = None
    annotations: list[ReviewAnnotation] = Field(default_factory=list)


class ReopenRequest(BaseModel):
    reason: str = Field(min_length=1, max_length=500)
    version: int | None = None


class SubmissionNeighbors(BaseModel):
    prev_id: int | None = None
    next_id: int | None = None
    next_pending_id: int | None = None
    remaining_pending_count: int = 0
    next_in_queue_id: int | None = None
    remaining_in_queue: int = 0
    remaining_global_pending: int = 0


# ===== Settings =====
class BackupStatusOut(BaseModel):
    last_backup_at: datetime | None = None
    days_since_last_backup: int | None = None
    backup_interval_days: int
    due: bool


class SettingUpdate(BaseModel):
    key: str
    value: Any = None
    clear: bool = False
    version: int | None = None


class SettingsUpdateRequest(BaseModel):
    items: list[SettingUpdate] = Field(default_factory=list)


class SettingsItemOut(BaseModel):
    key: str
    group: str
    label: str
    description: str
    value_type: Literal["str", "int", "float", "bool", "secret"]
    value: Any = None
    source: Literal["db", "env", "default"]
    is_secret: bool = False
    has_value: bool = False
    version: int = 0
    updated_at: datetime | None = None
    constraints: dict[str, Any] = Field(default_factory=dict)


class SettingsResponse(BaseModel):
    items: list[SettingsItemOut]
    env_only: list[dict[str, str]] = Field(default_factory=list)


class OCRTestRequest(BaseModel):
    provider: str | None = None
    api_base_url: str | None = None
    api_key: str | None = None
    clear_api_key: bool = False
    model: str | None = None
    structured_mode: str | None = None
    timeout_seconds: int | None = Field(default=None, ge=1, le=10)


class OCRTestResponse(BaseModel):
    ok: bool
    provider: str
    model: str
    latency_ms: int
    structured_mode_used: str | None = None
    json_schema_supported: bool | None = None
    message: str


# ===== Audit & Metrics =====
class AuditLogOut(BaseModel):
    id: int
    actor_id: int | None = None
    actor_name: str | None = None
    actor_name_snapshot: str | None = None
    actor_username: str | None = None
    action: str
    resource_type: str
    resource_id: str | None = None
    summary: str
    diff: Any = None
    ip_address: str | None = None
    created_at: datetime


class AuditLogListResponse(BaseModel):
    items: list[AuditLogOut]
    total: int
    page: int
    page_size: int


class OcrErrorCount(BaseModel):
    error_code: str
    count: int


class OcrModelUsage(BaseModel):
    model: str | None
    provider: str
    calls: int
    prompt_tokens: int
    completion_tokens: int
    estimated_cost: float | None


class OcrUsageOut(BaseModel):
    calls: int
    failed_calls: int
    prompt_tokens: int
    completion_tokens: int
    calls_missing_usage: int
    estimated_cost: float | None
    cost_per_submission: float | None
    latency_p50_ms: float | None
    latency_p95_ms: float | None
    top_errors: list[OcrErrorCount]
    by_model: list[OcrModelUsage]
    last_success_at: datetime | None
    price_input_per_mtok: float
    price_output_per_mtok: float


class UploaderThroughput(BaseModel):
    user_id: int
    display_name: str
    submitted_count: int


class ReviewerThroughput(BaseModel):
    user_id: int
    display_name: str
    approved_count: int
    rejected_count: int


class ThroughputOut(BaseModel):
    uploaders: list[UploaderThroughput]
    reviewers: list[ReviewerThroughput]


class MetricsQualityOut(BaseModel):
    avg_review_hours: float | None = None
    low_confidence_rate: float | None = None
    manual_edit_rate: float | None = None
    rejection_rate: float | None = None


class MetricsOverviewOut(MetricsQualityOut):
    range: Literal["1d", "7d", "30d"]
    usage: OcrUsageOut
    quality: MetricsQualityOut
    throughput: ThroughputOut
    rejected_awaiting_fix_count: int = 0
    pending_review_count: int = 0
    oldest_pending_hours: float | None = None
    ocr_failed_images_count: int = 0
    ocr_processing_images_count: int = 0
    ocr_total_calls: int = 0
    ocr_success_rate: float | None = None
    ocr_avg_latency_ms: float | None = None


class UserCreate(BaseModel):
    username: str = Field(min_length=2, max_length=64, pattern=r"^[a-zA-Z0-9_.-]+$")
    display_name: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=6, max_length=128)
    role: Literal["finance", "admin"] = "finance"


class UserUpdate(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=64)
    role: Literal["finance", "admin"] | None = None
    is_active: bool | None = None
    password: str | None = Field(default=None, min_length=6, max_length=128)


class ErrorWithValidation(BaseModel):
    detail: str
    validation: dict[str, Any]


# ===== Master Data =====
class EmployeeCreate(BaseModel):
    emp_code: str = Field(min_length=1, max_length=32)
    name: str = Field(min_length=1, max_length=64)
    workshop: str = Field(default="毛条车间", max_length=64)
    is_active: bool = True


class EmployeeUpdate(BaseModel):
    emp_code: str | None = Field(default=None, min_length=1, max_length=32)
    name: str | None = Field(default=None, min_length=1, max_length=64)
    workshop: str | None = Field(default=None, max_length=64)
    is_active: bool | None = None


class EmployeeOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    emp_code: str
    name: str
    workshop: str
    is_active: bool
    created_at: datetime
    updated_at: datetime


class PieceRateCreate(BaseModel):
    product_key: str = Field(min_length=1, max_length=128)
    process_type: ProcessType
    unit_price: float = Field(gt=0)
    workshop: str = Field(default="", max_length=64)
    is_active: bool = True
    remark: str | None = None


class PieceRateUpdate(BaseModel):
    product_key: str | None = Field(default=None, min_length=1, max_length=128)
    process_type: ProcessType | None = None
    unit_price: float | None = Field(default=None, gt=0)
    workshop: str | None = Field(default=None, max_length=64)
    is_active: bool | None = None
    remark: str | None = None


class PieceRateOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    product_key: str
    process_type: ProcessType
    unit_price: float
    workshop: str
    is_active: bool
    remark: str | None = None
    created_at: datetime
    updated_at: datetime


class SpecVocabularyCreate(BaseModel):
    vocab_type: VocabType
    category: VocabCategory = "product"
    raw_pattern: str = Field(min_length=1, max_length=128)
    canonical_value: str | None = Field(default=None, max_length=128)
    priority: int = 100
    is_active: bool = True


class SpecVocabularyUpdate(BaseModel):
    vocab_type: VocabType | None = None
    category: VocabCategory | None = None
    raw_pattern: str | None = Field(default=None, min_length=1, max_length=128)
    canonical_value: str | None = Field(default=None, max_length=128)
    priority: int | None = None
    is_active: bool | None = None


class SpecVocabularyOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    vocab_type: VocabType
    category: VocabCategory
    raw_pattern: str
    canonical_value: str | None = None
    priority: int
    is_active: bool
    created_at: datetime
    updated_at: datetime


class EmployeeListResponse(BaseModel):
    items: list[EmployeeOut]
    total: int
    page: int
    page_size: int


class PieceRateListResponse(BaseModel):
    items: list[PieceRateOut]
    total: int
    page: int
    page_size: int


class SpecVocabularyListResponse(BaseModel):
    items: list[SpecVocabularyOut]
    total: int
    page: int
    page_size: int


class ImportRowResult(BaseModel):
    row: int
    action: Literal["create", "update", "skip", "error"]
    key: str = ""
    message: str = ""


class MasterDataImportResult(BaseModel):
    created: int = 0
    updated: int = 0
    skipped: int = 0
    dry_run: bool = False
    errors: list[str] = Field(default_factory=list)
    rows: list[ImportRowResult] = Field(default_factory=list)
