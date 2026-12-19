import json
from decimal import Decimal
from typing import Any

from sqlalchemy.orm import Session

from app.core.config import Settings, settings
from app.models import Submission, SubmissionImage, WorkRecord
from app.schemas import (
    DailyCellOut,
    DateColumnOut,
    FlagItemOut,
    OCRSnapshot,
    SubmissionDetail,
    SubmissionImageOut,
    ValidationSummary,
    WorkRecordOut,
)
from app.services.validation import (
    evaluate_submission_with_db,
    parse_json_dict,
    parse_json_list,
    parse_ocr_snapshot,
)


def _dec_to_float(value: Decimal | float | None) -> float | None:
    if value is None:
        return None
    return float(value)


def _extract_ocr_error(img: SubmissionImage) -> str | None:
    if img.ocr_status != "failed" or not img.ocr_raw_json:
        return None
    try:
        raw = json.loads(img.ocr_raw_json)
        if isinstance(raw, dict) and raw.get("error"):
            return str(raw["error"])
    except json.JSONDecodeError:
        return img.ocr_raw_json[:200]
    return None


def serialize_image(
    img: SubmissionImage,
    sheet_meta: dict[str, Any] | None = None,
) -> SubmissionImageOut:
    meta = sheet_meta or {}
    preprocess_meta = parse_json_dict(img.preprocess_meta_json)
    extra_specs = [
        item for item in parse_json_list(img.extra_spec_json) if isinstance(item, dict)
    ]
    raw_date_cols = meta.get("date_columns")
    if raw_date_cols is None:
        raw_date_cols = parse_json_list(img.date_columns_json)
    date_columns = [
        DateColumnOut(**col) for col in raw_date_cols if isinstance(col, dict) and "col_index" in col
    ]

    resolved_sheet_flags = meta.get("resolved_sheet_flags")
    if resolved_sheet_flags is None:
        resolved_sheet_flags = [str(c) for c in parse_json_list(img.resolved_sheet_flags_json)]

    raw_flags = meta.get("flags")
    if raw_flags is None:
        resolved_set = set(resolved_sheet_flags)
        raw_flags = [
            {**f, "resolved": f.get("severity") == "warning" and f.get("code") in resolved_set}
            for f in parse_json_list(img.sheet_flags_json)
            if isinstance(f, dict)
        ]
    flags = [FlagItemOut(**f) for f in raw_flags if isinstance(f, dict)]

    triage_status = meta.get("triage_status") or img.triage_status or "yellow"
    process_totals = meta.get("process_totals") or {}

    return SubmissionImageOut(
        id=img.id,
        submission_id=img.submission_id,
        original_filename=img.original_filename,
        sort_order=img.sort_order,
        ocr_provider=img.ocr_provider,
        prompt_version=img.prompt_version,
        ocr_status=img.ocr_status,  # type: ignore[arg-type]
        created_at=img.created_at,
        ocr_error=_extract_ocr_error(img),
        preprocess_meta=preprocess_meta,
        sheet_no=img.sheet_no,
        form_title=img.form_title,
        product_name_raw=img.product_name_raw,
        price_field_text_raw=img.price_field_text_raw,
        extra_specs=extra_specs,
        normalized_product=img.normalized_product,
        main_unit_price=_dec_to_float(img.main_unit_price),
        date_columns=date_columns,
        upper_grand_total_raw=img.upper_grand_total_raw,
        upper_grand_total=img.upper_grand_total,
        triage_status=triage_status,  # type: ignore[arg-type]
        flags=flags,
        resolved_sheet_flags=list(resolved_sheet_flags),
        process_totals=process_totals,
    )


def serialize_record(
    rec: WorkRecord,
    live_flags: list[dict[str, Any]] | None = None,
) -> WorkRecordOut:
    snap_dict = parse_ocr_snapshot(rec.ocr_snapshot_json)
    snap: OCRSnapshot | None = None
    if snap_dict is not None:
        snap = OCRSnapshot(
            staff_code=str(snap_dict.get("staff_code") or ""),
            staff_name=str(snap_dict.get("staff_name") or ""),
            process_type=snap_dict.get("process_type") or "main",  # type: ignore[arg-type]
            product_spec=str(snap_dict.get("product_spec") or ""),
            quantity=float(snap_dict["quantity"]) if snap_dict.get("quantity") is not None else None,
            unit=str(snap_dict.get("unit") or "条"),
            unit_price=(
                float(snap_dict["unit_price"]) if snap_dict.get("unit_price") is not None else None
            ),
        )

    resolved_flags = [str(c) for c in parse_json_list(rec.resolved_flags_json)]
    if live_flags is not None:
        flags = [FlagItemOut(**f) for f in live_flags if isinstance(f, dict)]
    else:
        resolved_set = set(resolved_flags)
        flags = [
            FlagItemOut(
                **{
                    **f,
                    "resolved": f.get("severity") == "warning" and f.get("code") in resolved_set,
                }
            )
            for f in parse_json_list(rec.flags_json)
            if isinstance(f, dict)
        ]

    daily_cells = [
        DailyCellOut(
            id=cell.id,
            col_index=cell.col_index,
            day_number=cell.day_number,
            date_header_raw=cell.date_header_raw,
            raw_text=cell.raw_text,
            value=cell.value,
            is_altered=cell.is_altered,
            is_red_ink=cell.is_red_ink,
            confidence=cell.confidence,
        )
        for cell in (rec.daily_cells or [])
    ]

    return WorkRecordOut(
        id=rec.id,
        submission_id=rec.submission_id,
        image_id=rec.image_id,
        row_index=rec.row_index,
        section=rec.section,  # type: ignore[arg-type]
        block_index=rec.block_index,
        emp_label_raw=rec.emp_label_raw,
        staff_code=rec.staff_code,
        staff_name=rec.staff_name,
        workshop=rec.workshop,
        process_type=rec.process_type,  # type: ignore[arg-type]
        product_spec=rec.product_spec,
        quantity=rec.quantity,
        quantity_source=rec.quantity_source,  # type: ignore[arg-type]
        unit=rec.unit,
        unit_price=_dec_to_float(rec.unit_price),
        amount=_dec_to_float(rec.amount),
        confidence=rec.confidence,
        is_altered=rec.is_altered,
        flags=flags,
        resolved_flags=resolved_flags,
        is_verified=rec.is_verified,
        is_manually_edited=rec.is_manually_edited,
        ocr_snapshot=snap,
        daily_cells=daily_cells,
        note=rec.note,
        created_at=rec.created_at,
        updated_at=rec.updated_at,
    )


def serialize_submission_detail(
    db: Session,
    submission: Submission,
    cfg: Settings = settings,
) -> SubmissionDetail:
    validation, image_meta_map = evaluate_submission_with_db(db, submission, cfg=cfg)
    images = list(submission.images)
    records = list(submission.records)
    record_issues = validation.get("record_issues", {})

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
        images=[serialize_image(img, image_meta_map.get(img.id)) for img in images],
        records=[
            serialize_record(rec, record_issues.get(str(rec.id), [])) for rec in records
        ],
        validation=ValidationSummary(**validation),
    )
