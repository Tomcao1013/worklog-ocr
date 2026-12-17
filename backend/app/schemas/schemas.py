from datetime import date, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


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
    staff_name: str = ""
    staff_code: str = ""
    workload: float | None = None
    unit: str | None = None


class ValidationThresholds(BaseModel):
    ocr_low_confidence: float
    workload_high_warning: float


class RecordIssueItem(BaseModel):
    field: str
    code: str
    message: str
    related_record_ids: list[int] | None = None


class RecordIssues(BaseModel):
    errors: list[RecordIssueItem] = Field(default_factory=list)
    warnings: list[RecordIssueItem] = Field(default_factory=list)


class BatchErrorItem(BaseModel):
    code: str
    message: str


class ValidationSummary(BaseModel):
    can_submit: bool
    error_count: int
    warning_count: int
    batch_errors: list[BatchErrorItem] = Field(default_factory=list)
    record_issues: dict[str, RecordIssues] = Field(default_factory=dict)
    thresholds: ValidationThresholds


# ===== Submissions & Records =====
SubmissionStatus = Literal["draft", "pending_review", "approved", "rejected"]
OCRStatus = Literal["pending", "completed", "failed"]


class SubmissionImageOut(BaseModel):
    id: int
    submission_id: int
    original_filename: str
    sort_order: int
    ocr_provider: str
    ocr_status: OCRStatus
    created_at: datetime
    ocr_error: str | None = None


class WorkRecordOut(BaseModel):
    id: int
    submission_id: int
    image_id: int | None
    row_index: int
    staff_name: str
    staff_code: str
    workload: float | None
    unit: str | None
    note: str | None
    confidence: float | None
    is_verified: bool
    is_manually_edited: bool
    ocr_snapshot: OCRSnapshot | None = None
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
    staff_name: str = ""
    staff_code: str = ""
    workload: float | None = None
    unit: str | None = None
    note: str | None = None
    is_verified: bool = False


class SubmissionUpdate(BaseModel):
    work_date: date | None = None
    remark: str | None = None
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
