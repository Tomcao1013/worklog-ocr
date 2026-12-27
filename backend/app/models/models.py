from datetime import UTC, date, datetime
from decimal import Decimal

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship, validates

from app.core.database import Base


def utc_now() -> datetime:
    return datetime.now(UTC)


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    username: Mapped[str] = mapped_column(String(64), unique=True, index=True, nullable=False)
    display_name: Mapped[str] = mapped_column(String(64), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[str] = mapped_column(String(16), nullable=False, default="finance")
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    token_version: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)


class UserGuideProgress(Base):
    __tablename__ = "user_guide_progress"
    __table_args__ = (
        CheckConstraint("step IN ('new', 'started', 'uploaded', 'completed')"),
        CheckConstraint("role != 'admin' OR step != 'uploaded'"),
    )
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    role: Mapped[str] = mapped_column(String(16), primary_key=True)
    step: Mapped[str] = mapped_column(String(24), nullable=False, default="new")
    skipped: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class Submission(Base):
    __tablename__ = "submissions"
    mobile_upload_epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    submission_no: Mapped[str] = mapped_column(String(32), unique=True, index=True, nullable=False)
    uploader_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), index=True, nullable=False)
    work_date: Mapped[date] = mapped_column(Date, index=True, nullable=False)
    remark: Mapped[str | None] = mapped_column(Text, nullable=True, default="")
    status: Mapped[str] = mapped_column(String(24), index=True, nullable=False, default="draft")
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    export_stale: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    reviewer_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("users.id"), nullable=True)
    review_comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )

    uploader: Mapped[User] = relationship("User", foreign_keys=[uploader_id])
    reviewer: Mapped[User | None] = relationship("User", foreign_keys=[reviewer_id])
    images: Mapped[list["SubmissionImage"]] = relationship(
        "SubmissionImage",
        back_populates="submission",
        cascade="all, delete-orphan",
        order_by="SubmissionImage.sort_order, SubmissionImage.id",
    )
    records: Mapped[list["WorkRecord"]] = relationship(
        "WorkRecord",
        back_populates="submission",
        cascade="all, delete-orphan",
        order_by="WorkRecord.row_index, WorkRecord.id",
    )
    review_events: Mapped[list["SubmissionReviewEvent"]] = relationship(
        "SubmissionReviewEvent",
        back_populates="submission",
        cascade="all, delete-orphan",
        order_by="SubmissionReviewEvent.created_at, SubmissionReviewEvent.id",
    )


class SubmissionImage(Base):
    __tablename__ = "submission_images"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    submission_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("submissions.id", ondelete="CASCADE"), index=True, nullable=False
    )
    orig_file_path: Mapped[str] = mapped_column(String(255), nullable=False)
    proc_file_path: Mapped[str] = mapped_column(String(255), nullable=False)
    original_filename: Mapped[str] = mapped_column(String(255), nullable=False)
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    preprocess_meta_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    ocr_provider: Mapped[str] = mapped_column(String(32), nullable=False, default="mock")
    prompt_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    ocr_status: Mapped[str] = mapped_column(String(24), nullable=False, default="pending")
    ocr_generation: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    ocr_started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    image_rev: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    ocr_original_amount: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    ocr_raw_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    ocr_evidence_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    config_snapshot_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Sheet-level header fields
    sheet_no: Mapped[str | None] = mapped_column(String(32), index=True, nullable=True)
    form_title: Mapped[str | None] = mapped_column(String(128), nullable=True)
    product_name_raw: Mapped[str | None] = mapped_column(String(128), nullable=True)
    price_field_text_raw: Mapped[str | None] = mapped_column(String(255), nullable=True)
    extra_spec_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    normalized_product: Mapped[str | None] = mapped_column(String(128), nullable=True)
    main_unit_price: Mapped[Decimal | None] = mapped_column(Numeric(10, 4), nullable=True)
    date_columns_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    upper_grand_total_raw: Mapped[str | None] = mapped_column(String(64), nullable=True)
    upper_grand_total: Mapped[float | None] = mapped_column(Float, nullable=True)
    # Triage & sheet flags
    triage_status: Mapped[str] = mapped_column(String(16), nullable=False, default="yellow")
    sheet_flags_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    resolved_sheet_flags_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)

    submission: Mapped[Submission] = relationship("Submission", back_populates="images")

    @validates("ocr_status")
    def _reset_ocr_baseline(self, key: str, status: str) -> str:
        if status == "pending":
            self.ocr_original_amount = None
            self.ocr_evidence_json = None
        return status


class WorkRecord(Base):
    __tablename__ = "work_records"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    submission_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("submissions.id", ondelete="CASCADE"), index=True, nullable=False
    )
    image_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("submission_images.id", ondelete="CASCADE"), index=True, nullable=True
    )
    row_index: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    section: Mapped[str] = mapped_column(String(24), nullable=False, default="upper_main")
    block_index: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    emp_label_raw: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    staff_code: Mapped[str] = mapped_column(String(64), index=True, nullable=False, default="")
    staff_name: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    workshop: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    process_type: Mapped[str] = mapped_column(String(24), nullable=False, default="main")
    product_spec: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    quantity: Mapped[float | None] = mapped_column(Float, nullable=True)
    quantity_source: Mapped[str] = mapped_column(String(32), nullable=False, default="row_total")
    unit: Mapped[str] = mapped_column(String(32), nullable=False, default="条")
    unit_price: Mapped[Decimal | None] = mapped_column(Numeric(10, 4), nullable=True)
    amount: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    is_altered: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    flags_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    resolved_flags_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    is_verified: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_manually_edited: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    ocr_snapshot_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    ocr_evidence_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )

    submission: Mapped[Submission] = relationship("Submission", back_populates="records")
    daily_cells: Mapped[list["WorkRecordDailyCell"]] = relationship(
        "WorkRecordDailyCell",
        back_populates="record",
        cascade="all, delete-orphan",
        order_by="WorkRecordDailyCell.col_index, WorkRecordDailyCell.id",
    )


class WorkRecordDailyCell(Base):
    __tablename__ = "work_record_daily_cells"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    record_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("work_records.id", ondelete="CASCADE"), index=True, nullable=False
    )
    col_index: Mapped[int] = mapped_column(Integer, nullable=False)
    day_number: Mapped[int | None] = mapped_column(Integer, nullable=True)
    date_header_raw: Mapped[str | None] = mapped_column(String(32), nullable=True)
    raw_text: Mapped[str | None] = mapped_column(String(64), nullable=True)
    value: Mapped[float | None] = mapped_column(Float, nullable=True)
    is_altered: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_red_ink: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)

    record: Mapped[WorkRecord] = relationship("WorkRecord", back_populates="daily_cells")


class Employee(Base):
    __tablename__ = "employees"
    is_sample: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    emp_code: Mapped[str] = mapped_column(String(32), unique=True, index=True, nullable=False)
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    workshop: Mapped[str] = mapped_column(String(64), nullable=False, default="毛条车间")
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class PieceRate(Base):
    __tablename__ = "piece_rates"
    __table_args__ = (UniqueConstraint("product_key", "process_type", "workshop", name="uq_piece_rate_key"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    is_sample: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")
    product_key: Mapped[str] = mapped_column(String(128), index=True, nullable=False)
    process_type: Mapped[str] = mapped_column(String(24), nullable=False)  # main | chemao | chengmao
    unit_price: Mapped[Decimal] = mapped_column(Numeric(10, 4), nullable=False)
    workshop: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    remark: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class SpecVocabulary(Base):
    __tablename__ = "spec_vocabularies"
    __table_args__ = (
        UniqueConstraint("vocab_type", "raw_pattern", name="uq_spec_vocab_type_pattern"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    vocab_type: Mapped[str] = mapped_column(String(24), index=True, nullable=False)  # hint_term | alias_rule
    category: Mapped[str] = mapped_column(
        String(24), nullable=False, default="product"
    )  # product | craft | unit | process
    raw_pattern: Mapped[str] = mapped_column(String(128), nullable=False)
    canonical_value: Mapped[str | None] = mapped_column(String(128), nullable=True)
    priority: Mapped[int] = mapped_column(Integer, nullable=False, default=100)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class AppSetting(Base):
    __tablename__ = "app_settings"
    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    is_secret: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    encrypted_value: Mapped[str | None] = mapped_column(Text, nullable=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    updated_by: Mapped[int | None] = mapped_column(Integer, ForeignKey("users.id"), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class SubmissionReviewEvent(Base):
    __tablename__ = "submission_review_events"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    submission_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("submissions.id", ondelete="CASCADE"), index=True, nullable=False
    )
    action: Mapped[str] = mapped_column(String(24), nullable=False)  # submit | approve | reject | reopen
    from_status: Mapped[str] = mapped_column(String(24), nullable=False)
    to_status: Mapped[str] = mapped_column(String(24), nullable=False)
    actor_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False)
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    annotations_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)

    submission: Mapped[Submission] = relationship("Submission", back_populates="review_events")
    actor: Mapped[User] = relationship("User", foreign_keys=[actor_id])


class SubmissionCounter(Base):
    __tablename__ = "submission_counters"
    date_key: Mapped[str] = mapped_column(String(8), primary_key=True)
    seq: Mapped[int] = mapped_column(Integer, nullable=False, default=0)


class AuditLog(Base):
    __tablename__ = "audit_logs"
    actor_name_snapshot: Mapped[str | None] = mapped_column(String(64), nullable=True)
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    actor_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("users.id"), index=True, nullable=True)
    action: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
    resource_type: Mapped[str] = mapped_column(String(32), index=True, nullable=False)
    resource_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    summary: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    diff_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    ip_address: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True, nullable=False, default=utc_now)

    actor: Mapped[User | None] = relationship("User", foreign_keys=[actor_id])


class OcrCall(Base):
    __tablename__ = "ocr_calls"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    image_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("submission_images.id", ondelete="CASCADE"), index=True, nullable=False
    )
    provider: Mapped[str] = mapped_column(String(32), nullable=False)
    model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    prompt_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    latency_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    status: Mapped[str] = mapped_column(String(16), index=True, nullable=False)  # ok | failed
    error_code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    prompt_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    completion_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    retry_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True, nullable=False, default=utc_now)
