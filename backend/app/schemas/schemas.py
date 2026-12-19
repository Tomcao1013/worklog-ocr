from datetime import date, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

# ===== Shared Literals =====
FlagSeverity = Literal["error", "warning", "info"]
ProcessType = Literal["main", "chemao", "chengmao"]
SectionType = Literal["upper_main", "bottom_process"]
QuantitySource = Literal["row_total", "daily_sum_fallback", "manual"]
TriageStatus = Literal["green", "yellow", "red"]
SubmissionStatus = Literal["draft", "pending_review", "approved", "rejected"]
OCRStatus = Literal["pending", "processing", "completed", "failed"]
VocabType = Literal["hint_term", "alias_rule"]
VocabCategory = Literal["product", "craft", "unit", "process"]


# ===== Auth =====
class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=128)


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    username: str
    display_name: str
    role: Literal["finance", "admin"]
    is_active: bool
    created_at: datetime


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
    created_at: datetime
    ocr_error: str | None = None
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
    daily_cells: list[DailyCellOut] = Field(default_factory=list)
    note: str | None
    created_at: datetime
    updated_at: datetime


class SubmissionDetail(BaseModel):
    id: int
    submission_no: str
    uploader_id: int
    uploader_name: str
    uploader_username: str
    work_date: date
    remark: str
    status: SubmissionStatus
    reviewer_id: int | None = None
    reviewer_name: str | None = None
    review_comment: str | None = None
    submitted_at: datetime | None = None
    reviewed_at: datetime | None = None
    created_at: datetime
    updated_at: datetime
    images: list[SubmissionImageOut]
    records: list[WorkRecordOut]
    validation: ValidationSummary


class SubmissionListItem(BaseModel):
    id: int
    submission_no: str
    work_date: date
    remark: str
    status: SubmissionStatus
    review_comment: str | None = None
    submitted_at: datetime | None = None
    reviewed_at: datetime | None = None
    created_at: datetime
    updated_at: datetime
    image_count: int
    record_count: int
    manually_edited_count: int
    verified_count: int
    total_amount: float = 0.0
    sheet_count: int = 0
    triage_summary: dict[str, int] = Field(default_factory=dict)


class StatusCounts(BaseModel):
    all: int = 0
    draft: int = 0
    pending_review: int = 0
    approved: int = 0
    rejected: int = 0


class FinanceSubmissionListResponse(BaseModel):
    items: list[SubmissionListItem]
    total: int
    page: int
    page_size: int
    status_counts: StatusCounts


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


class SubmissionUpdate(BaseModel):
    work_date: date | None = None
    remark: str | None = None
    images: list[SubmissionImageUpdate] | None = None
    records: list[WorkRecordUpsert] = Field(default_factory=list)


# ===== Admin =====
class AdminStats(BaseModel):
    pending_review: int = 0
    today_submitted: int = 0
    approved: int = 0
    rejected: int = 0


class AdminSubmissionListItem(SubmissionListItem):
    uploader_id: int
    uploader_name: str
    uploader_username: str
    low_confidence_count: int = 0


class AdminSubmissionListResponse(BaseModel):
    items: list[AdminSubmissionListItem]
    total: int
    page: int
    page_size: int


class ReviewRequest(BaseModel):
    action: Literal["approve", "reject"]
    review_comment: str | None = None


class UserCreate(BaseModel):
    username: str = Field(min_length=2, max_length=64, pattern=r"^[a-zA-Z0-9_.-]+$")
    display_name: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=6, max_length=128)
    role: Literal["finance", "admin"] = "finance"


class UserUpdate(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=64)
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


class MasterDataImportResult(BaseModel):
    created: int = 0
    updated: int = 0
    skipped: int = 0
    errors: list[str] = Field(default_factory=list)
