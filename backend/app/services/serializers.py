import json
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
from typing import Any

from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.models import (
    AuditLog,
    Submission,
    SubmissionImage,
    SubmissionReviewEvent,
    User,
    WorkRecord,
)
from app.schemas import (
    DailyCellOut,
    DateColumnOut,
    FlagItemOut,
    OCRSnapshot,
    ReviewAnnotation,
    ReviewEventOut,
    SubmissionDetail,
    SubmissionImageOut,
    ValidationSummary,
    WorkRecordOut,
)
from app.services.settings_service import EffectiveConfig, SettingsService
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


def _resolve_config(
    db: Session,
    config: EffectiveConfig | Settings | None,
) -> EffectiveConfig:
    if isinstance(config, EffectiveConfig):
        return config
    if isinstance(config, Settings):
        return SettingsService.from_env_only(config)
    return SettingsService.get_effective(db)


def _sum_record_quantities(records: list[WorkRecord]) -> float | None:
    vals = [Decimal(str(r.quantity)) for r in records if r.quantity is not None]
    return float(sum(vals, Decimal(0))) if vals else None


def _build_persisted_validation_for_approved(
    submission: Submission,
    eff: EffectiveConfig,
) -> tuple[dict[str, Any], dict[int, dict[str, Any]]]:
    """Reconstruct ValidationSummary from persisted flags without live recomputation."""
    images = list(submission.images)
    records = list(submission.records)
    records_by_image: dict[int, list[WorkRecord]] = defaultdict(list)
    for rec in records:
        if rec.image_id is not None:
            records_by_image[rec.image_id].append(rec)

    sheet_issues: dict[str, list[dict[str, Any]]] = {}
    record_issues: dict[str, list[dict[str, Any]]] = {}
    image_meta_map: dict[int, dict[str, Any]] = {}

    error_count = 0
    warning_count = 0
    unresolved_warning_count = 0

    low_conf = eff.ocr_low_confidence_threshold
    workload_high = eff.workload_high_warning_threshold
    snapshot_applied = False

    for img in images:
        if not snapshot_applied and img.config_snapshot_json:
            snap = parse_json_dict(img.config_snapshot_json)
            if snap:
                if "validation.ocr_low_confidence_threshold" in snap:
                    low_conf = float(snap["validation.ocr_low_confidence_threshold"])
                if "validation.workload_high_warning_threshold" in snap:
                    workload_high = float(snap["validation.workload_high_warning_threshold"])
                snapshot_applied = True

        resolved_sheet_codes = {str(c) for c in parse_json_list(img.resolved_sheet_flags_json)}
        raw_sheet_flags = [
            f for f in parse_json_list(img.sheet_flags_json) if isinstance(f, dict)
        ]
        out_sheet_flags: list[dict[str, Any]] = []
        for f in raw_sheet_flags:
            sev = f.get("severity")
            code = f.get("code")
            resolved = bool(sev == "warning" and code in resolved_sheet_codes)
            out_sheet_flags.append({**f, "resolved": resolved})
            if sev == "error":
                error_count += 1
            elif sev == "warning":
                warning_count += 1
                if not resolved:
                    unresolved_warning_count += 1
        if out_sheet_flags:
            sheet_issues[str(img.id)] = out_sheet_flags

        img_recs = records_by_image.get(img.id, [])
        process_totals = {
            "upper_sum": _sum_record_quantities([r for r in img_recs if r.section == "upper_main"]),
            "main_sum": _sum_record_quantities([r for r in img_recs if r.process_type == "main"]),
            "chemao_sum": _sum_record_quantities([r for r in img_recs if r.process_type == "chemao"]),
            "chengmao_sum": _sum_record_quantities(
                [r for r in img_recs if r.process_type == "chengmao"]
            ),
        }
        image_meta_map[img.id] = {
            "triage_status": img.triage_status or "green",
            "flags": out_sheet_flags,
            "date_columns": parse_json_list(img.date_columns_json),
            "process_totals": process_totals,
            "resolved_sheet_flags": sorted(resolved_sheet_codes),
        }

    for rec in records:
        resolved_rec_codes = {str(c) for c in parse_json_list(rec.resolved_flags_json)}
        raw_rec_flags = [f for f in parse_json_list(rec.flags_json) if isinstance(f, dict)]
        out_rec_flags: list[dict[str, Any]] = []
        for f in raw_rec_flags:
            sev = f.get("severity")
            code = f.get("code")
            resolved = bool(sev == "warning" and code in resolved_rec_codes)
            out_rec_flags.append({**f, "resolved": resolved})
            if sev == "error":
                error_count += 1
            elif sev == "warning":
                warning_count += 1
                if not resolved:
                    unresolved_warning_count += 1
        if out_rec_flags:
            record_issues[str(rec.id)] = out_rec_flags

    validation = {
        "can_submit": False,
        "error_count": error_count,
        "warning_count": warning_count,
        "unresolved_warning_count": unresolved_warning_count,
        "batch_errors": [],
        "sheet_issues": sheet_issues,
        "record_issues": record_issues,
        "thresholds": {
            "ocr_low_confidence": low_conf,
            "workload_high_warning": workload_high,
        },
    }
    return validation, image_meta_map


def _load_review_events(db: Session, submission_id: int) -> list[ReviewEventOut]:
    rows = db.execute(
        select(SubmissionReviewEvent, User.display_name)
        .outerjoin(User, SubmissionReviewEvent.actor_id == User.id)
        .where(SubmissionReviewEvent.submission_id == submission_id)
        .order_by(SubmissionReviewEvent.created_at.asc(), SubmissionReviewEvent.id.asc())
    ).all()

    events: list[ReviewEventOut] = []
    for ev, actor_name in rows:
        annotations: list[ReviewAnnotation] = []
        for item in parse_json_list(ev.annotations_json):
            if isinstance(item, dict):
                try:
                    annotations.append(ReviewAnnotation(**item))
                except (ValidationError, TypeError, ValueError):
                    pass
        events.append(
            ReviewEventOut(
                id=ev.id,
                submission_id=ev.submission_id,
                action=ev.action,  # type: ignore[arg-type]
                from_status=ev.from_status,
                to_status=ev.to_status,
                actor_id=ev.actor_id,
                actor_name=actor_name or "",
                comment=ev.comment,
                annotations=annotations,
                created_at=ev.created_at,
            )
        )
    return events


def load_exported_at_map(db: Session, submission_ids: list[int]) -> dict[int, datetime]:
    if not submission_ids:
        return {}

    rows = db.execute(
        select(AuditLog.resource_id, func.max(AuditLog.created_at))
        .where(
            AuditLog.action == "export.submission",
            AuditLog.resource_id.in_([str(i) for i in submission_ids]),
        )
        .group_by(AuditLog.resource_id)
    )
    return {int(resource_id): exported_at for resource_id, exported_at in rows}


def serialize_submission_detail(
    db: Session,
    submission: Submission,
    config: EffectiveConfig | Settings | None = None,
) -> SubmissionDetail:
    eff = _resolve_config(db, config)
    if submission.status == "approved":
        validation, image_meta_map = _build_persisted_validation_for_approved(submission, eff)
    else:
        validation, image_meta_map = evaluate_submission_with_db(db, submission, config=eff)

    images = list(submission.images)
    records = list(submission.records)
    record_issues = validation.get("record_issues", {})
    review_events = _load_review_events(db, submission.id)
    exported_at = load_exported_at_map(db, [submission.id]).get(submission.id)

    return SubmissionDetail(
        id=submission.id,
        submission_no=submission.submission_no,
        uploader_id=submission.uploader_id,
        uploader_name=submission.uploader.display_name if submission.uploader else "",
        uploader_username=submission.uploader.username if submission.uploader else "",
        work_date=submission.work_date,
        remark=submission.remark or "",
        status=submission.status,  # type: ignore[arg-type]
        version=submission.version,
        reviewer_id=submission.reviewer_id,
        reviewer_name=submission.reviewer.display_name if submission.reviewer else None,
        review_comment=submission.review_comment,
        submitted_at=submission.submitted_at,
        reviewed_at=submission.reviewed_at,
        exported_at=exported_at,
        created_at=submission.created_at,
        updated_at=submission.updated_at,
        images=[serialize_image(img, image_meta_map.get(img.id)) for img in images],
        records=[
            serialize_record(rec, record_issues.get(str(rec.id), [])) for rec in records
        ],
        review_events=review_events,
        validation=ValidationSummary(**validation),
    )
