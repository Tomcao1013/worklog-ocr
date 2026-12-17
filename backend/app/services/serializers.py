import json

from app.core.config import Settings, settings
from app.models import Submission, SubmissionImage, WorkRecord
from app.schemas import (
    OCRSnapshot,
    SubmissionDetail,
    SubmissionImageOut,
    ValidationSummary,
    WorkRecordOut,
)
from app.services.validation import parse_ocr_snapshot, validate_submission


def serialize_image(img: SubmissionImage) -> SubmissionImageOut:
    ocr_error: str | None = None
    if img.ocr_status == "failed" and img.ocr_raw_json:
        try:
            raw = json.loads(img.ocr_raw_json)
            if isinstance(raw, dict) and raw.get("error"):
                ocr_error = str(raw["error"])
        except json.JSONDecodeError:
            ocr_error = img.ocr_raw_json[:200]
    return SubmissionImageOut(
        id=img.id,
        submission_id=img.submission_id,
        original_filename=img.original_filename,
        sort_order=img.sort_order,
        ocr_provider=img.ocr_provider,
        ocr_status=img.ocr_status,  # type: ignore[arg-type]
        created_at=img.created_at,
        ocr_error=ocr_error,
    )


def serialize_record(rec: WorkRecord) -> WorkRecordOut:
    snap_dict = parse_ocr_snapshot(rec.ocr_snapshot_json)
    snap = OCRSnapshot(**snap_dict) if snap_dict is not None else None
    return WorkRecordOut(
        id=rec.id,
        submission_id=rec.submission_id,
        image_id=rec.image_id,
        row_index=rec.row_index,
        staff_name=rec.staff_name,
        staff_code=rec.staff_code,
        workload=rec.workload,
        unit=rec.unit,
        note=rec.note,
        confidence=rec.confidence,
        is_verified=rec.is_verified,
        is_manually_edited=rec.is_manually_edited,
        ocr_snapshot=snap,
        created_at=rec.created_at,
        updated_at=rec.updated_at,
    )


def serialize_submission_detail(
    submission: Submission,
    cfg: Settings = settings,
) -> SubmissionDetail:
    images = list(submission.images)
    records = list(submission.records)
    validation = validate_submission(images, records, cfg=cfg)
    return SubmissionDetail(
        id=submission.id,
        submission_no=submission.submission_no,
        uploader_id=submission.uploader_id,
        uploader_name=submission.uploader.display_name if submission.uploader else "",
        uploader_username=submission.uploader.username if submission.uploader else "",
        work_date=submission.work_date,
        remark=submission.remark or "",
        status=submission.status,  # type: ignore[arg-type]
        reviewer_id=submission.reviewer_id,
        reviewer_name=submission.reviewer.display_name if submission.reviewer else None,
        review_comment=submission.review_comment,
        submitted_at=submission.submitted_at,
        reviewed_at=submission.reviewed_at,
        created_at=submission.created_at,
        updated_at=submission.updated_at,
        images=[serialize_image(img) for img in images],
        records=[serialize_record(rec) for rec in records],
        validation=ValidationSummary(**validation),
    )
