import json
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Any, Required

from pydantic import (
    BeforeValidator,
    Field,
    FiniteFloat,
    OnErrorOmit,
    TypeAdapter,
    ValidationError,
)
from sqlalchemy import String, case, cast, func, or_, select
from sqlalchemy.orm import Session
from typing_extensions import TypedDict

from app.core.config import Settings
from app.models import (
    AppSetting,
    AuditLog,
    Employee,
    PieceRate,
    SpecVocabulary,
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
from app.services.ocr.schema import RedInkCandidate, _soft_parse_bbox_norm
from app.services.ocr.vision_api import _extract_json_payload
from app.services.reconcile.arithmetic_checks import compute_amount
from app.services.reconcile.engine import _price_evidence
from app.services.reconcile.price_arbiter import (
    arbitrate_main_price,
    filter_price_candidates,
)
from app.services.settings_service import (
    EffectiveConfig,
    SettingsService,
    sanitize_urls_in_text,
    sanitize_urls_in_value,
)
from app.services.validation import (
    evaluate_submission_with_db,
    parse_json_dict,
    parse_json_list,
    parse_ocr_snapshot,
    resolve_duplicate_references,
)


def _dec_to_float(value: Decimal | float | None) -> float | None:
    if value is None:
        return None
    return float(value)


_Confidence = Annotated[float, Field(ge=0, le=1)]


class _CellConfidence(TypedDict):
    col_index: int
    confidence: _Confidence


class _RowConfidence(TypedDict, total=False):
    row_seq: Required[int]
    row_total: OnErrorOmit[_Confidence]
    daily_cells: OnErrorOmit[list[OnErrorOmit[_CellConfidence]]]


class _RecordConfidence(TypedDict, total=False):
    min_day_index: OnErrorOmit[int]
    min_day_confidence: OnErrorOmit[_Confidence]
    row_total: OnErrorOmit[_Confidence]
    overall: OnErrorOmit[_Confidence]


class _PriceCandidate(RedInkCandidate):
    applicable: bool | None = None
    exclude_reason: str | None = None


class _PriceArbitration(TypedDict, total=False):
    applicable_candidates: OnErrorOmit[list[OnErrorOmit[_PriceCandidate]]]
    selected: OnErrorOmit[str | FiniteFloat]
    selected_text: OnErrorOmit[str]
    candidates: OnErrorOmit[list[OnErrorOmit[FiniteFloat]]]


_BBox = Annotated[list[int], BeforeValidator(_soft_parse_bbox_norm)]
_ColumnKey = Annotated[str, Field(pattern=r"^(?:[1-9]|10)$")]


class _Evidence(TypedDict, total=False):
    bbox_norm: OnErrorOmit[_BBox]
    bbox_image_rev: OnErrorOmit[Annotated[int, Field(gt=0)]]
    cell_bboxes: OnErrorOmit[Annotated[dict[OnErrorOmit[_ColumnKey], OnErrorOmit[_BBox]], Field(min_length=1)]]
    document_confidence: OnErrorOmit[_Confidence]
    red_ink_candidates: OnErrorOmit[list[OnErrorOmit[_PriceCandidate]]]
    price_source: OnErrorOmit[str]
    price_arbitration: OnErrorOmit[_PriceArbitration]
    bottom_total_altered: OnErrorOmit[bool]
    confidence_breakdown: OnErrorOmit[_RecordConfidence | list[OnErrorOmit[_RowConfidence]]]
    auto_rotated_cw: OnErrorOmit[int]
    quantity_source: OnErrorOmit[str]
    section: OnErrorOmit[str]
    block_index: OnErrorOmit[int]
    raw_label: OnErrorOmit[str]


_EVIDENCE = TypeAdapter(_Evidence)


def _evidence_fields(data: dict[str, Any]) -> dict[str, Any]:
    clean = _EVIDENCE.validate_python(data, strict=True)
    result = _EVIDENCE.dump_python(clean, mode="json", exclude_none=True, exclude_unset=True)
    for candidate in result.get("red_ink_candidates", []):
        if candidate.get("applicable"):
            candidate["exclude_reason"] = None
    arbitration = result.get("price_arbitration", {})
    if "applicable_candidates" in arbitration:
        arbitration["applicable_candidates"] = [
            {**c, "exclude_reason": None} for c in arbitration["applicable_candidates"]
            if c.get("applicable") and (c.get("numeric_value") or 0) > 0 and c["zone"] != "spec_or_other"
        ]
    return result


def dump_ocr_evidence(result: Any, *, bbox_image_rev: int | None = None) -> str | None:
    evidence = getattr(result, "ocr_evidence", None)
    if evidence and bbox_image_rev is not None:
        evidence = {**evidence, "bbox_image_rev": bbox_image_rev}
    return json.dumps(_evidence_fields(evidence), ensure_ascii=False) if evidence else None


def _image_evidence(img: SubmissionImage, meta: dict[str, Any]) -> dict[str, Any] | None:
    if img.ocr_evidence_json is not None:
        return _evidence_fields(parse_json_dict(img.ocr_evidence_json) or {}) or None
    if img.ocr_status in ("pending", "processing"):
        return None
    # Mock stores the sheet directly; Vision stores the provider's chat response.
    raw = meta.get("raw", meta)
    sheet = raw if isinstance(raw, dict) else {}
    if "choices" in sheet:
        try:
            content = sheet["choices"][0]["message"]["content"]
            sheet = _extract_json_payload(content) if isinstance(content, str) else {}
        except (KeyError, IndexError, TypeError, json.JSONDecodeError):
            sheet = {}
    evidence = {**_evidence_fields(sheet), **_evidence_fields(meta)}
    header = sheet.get("header")
    total = header.get("upper_grand_total") if isinstance(header, dict) else None
    if isinstance(total, dict) and isinstance(total.get("is_altered"), bool):
        evidence.setdefault("bottom_total_altered", total["is_altered"])

    rows = sheet.get("rows")
    if isinstance(rows, list) and "confidence_breakdown" not in evidence:
        breakdown = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            cells = row.get("daily_cells")
            daily = [
                {"col_index": cell.get("col_index"), "confidence": cell["confidence"]}
                for cell in (cells if isinstance(cells, list) else [])
                if isinstance(cell, dict) and not cell.get("is_red_ink")
                and cell.get("confidence") is not None
            ]
            total = row.get("row_total")
            confidence = total.get("confidence") if isinstance(total, dict) else None
            if daily or confidence is not None:
                breakdown.append({
                    "row_seq": row.get("row_seq"),
                    "row_total": confidence,
                    "daily_cells": daily,
                })
        if breakdown:
            evidence.update(_evidence_fields({"confidence_breakdown": breakdown}))

    # Only replay red-ink selection with the original threshold, never today's rate library.
    candidates = evidence.get("red_ink_candidates")
    if isinstance(candidates, list) and candidates:
        config = parse_json_dict(img.config_snapshot_json) or {}
        limit = config.get("reconcile.max_reasonable_price")
        if isinstance(limit, (float, int)):
            parsed = [RedInkCandidate.model_validate(item) for item in candidates]
            valid, _ = filter_price_candidates(parsed, limit)
            price, flags = arbitrate_main_price(valid, None, [])
            replay = _price_evidence(price, flags, parsed, {id(c) for c, _ in valid})
            evidence["red_ink_candidates"] = replay["red_ink_candidates"]
            if price is not None:
                evidence.setdefault("price_source", "red_ink")
            arbitration = evidence.setdefault("price_arbitration", {})
            for key, value in replay["price_arbitration"].items():
                arbitration.setdefault(key, value)
    return evidence or None


def ocr_original_amounts(submission: Submission) -> dict[int, Decimal]:
    amounts = {img.id: img.ocr_original_amount for img in submission.images
               if img.ocr_original_amount is not None}
    # 旧图只能从仍存的快照还原，不能与已持久化的基线重复累计。
    legacy = {img.id for img in submission.images if img.ocr_original_amount is None}
    if legacy:
        for rec in submission.records:
            if rec.image_id not in legacy:
                continue
            snap = parse_ocr_snapshot(rec.ocr_snapshot_json)
            if snap is not None:
                amount = compute_amount(snap.get("quantity"), snap.get("unit_price"))
                amounts[rec.image_id] = amounts.get(rec.image_id, Decimal("0.00")) + (amount or 0)
    return amounts


def serialize_image(
    img: SubmissionImage,
    original_amount: Decimal | None,
    sheet_meta: dict[str, Any] | None = None,
) -> SubmissionImageOut:
    meta = sheet_meta or {}
    raw = (parse_json_dict(img.ocr_raw_json)
           if img.ocr_evidence_json is None or img.ocr_status in ("failed", "manual") else None)
    error = None
    if img.ocr_status in ("failed", "manual") and img.ocr_raw_json:
        if raw is None:
            error = sanitize_urls_in_text(img.ocr_raw_json)[:200]
        elif raw.get("error"):
            error = sanitize_urls_in_text(str(raw["error"]))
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
    for flag in flags:
        if flag.code == "OCR_FAILED":
            flag.message = sanitize_urls_in_text(flag.message)
            flag.meta = sanitize_urls_in_value(flag.meta)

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
        ocr_error=error,
        ocr_generation=img.ocr_generation,
        ocr_original_amount=str(original_amount) if original_amount is not None else None,
        ocr_started_at=img.ocr_started_at,
        image_rev=img.image_rev,
        ocr_evidence=_image_evidence(img, raw or {}),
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
    image_evidence: dict[str, Any] | None = None,
) -> WorkRecordOut:
    snap_dict = parse_ocr_snapshot(rec.ocr_snapshot_json)
    if rec.ocr_evidence_json is not None:
        evidence = _evidence_fields(parse_json_dict(rec.ocr_evidence_json) or {})
    else:
        evidence = _evidence_fields(snap_dict or {})
        if image_evidence and snap_dict:
            for key in ("document_confidence", "bottom_total_altered"):
                if key in image_evidence:
                    evidence.setdefault(key, image_evidence[key])
            if rec.process_type == "main":
                for key in ("red_ink_candidates", "price_source", "price_arbitration"):
                    if key in image_evidence:
                        evidence.setdefault(key, image_evidence[key])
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
        ocr_evidence=evidence or None,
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
            out_sheet_flags.append({**sanitize_urls_in_value(f), "resolved": resolved})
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
            out_rec_flags.append({**sanitize_urls_in_value(f), "resolved": resolved})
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


def submission_export_stats_subquery(submission_ids: list[int] | None = None):
    # 旧审计只有批次开关，无法确认通过的强制导出不作正式发薪依据。
    diff = case((func.json_valid(AuditLog.diff_json), AuditLog.diff_json), else_="{}")
    formal = func.coalesce(
        func.json_extract(diff, "$.submission_status") == "approved",
        func.json_extract(diff, "$.include_non_approved") == 0,
        True,
    )
    stmt = select(
        AuditLog.resource_id,
        func.max(AuditLog.created_at).label("last_exported_at"),
        func.max(AuditLog.created_at).filter(formal).label("last_formal_at"),
    ).where(
        AuditLog.resource_type == "submission",
        (AuditLog.action == "export") | AuditLog.action.startswith("export."),
        AuditLog.resource_id.is_not(None),
    )
    if submission_ids is not None:
        stmt = stmt.where(AuditLog.resource_id.in_([str(i) for i in submission_ids]))
    return stmt.group_by(AuditLog.resource_id).subquery()


_EXPORTS = submission_export_stats_subquery()
_LAST_FORMAL = _EXPORTS.c.last_formal_at
EXPORT_DUE = (Submission.status == "approved") & or_(
    _LAST_FORMAL.is_(None),
    Submission.reviewed_at.is_not(None) & (_LAST_FORMAL < Submission.reviewed_at),
    Submission.export_stale.is_(True),
)
REEXPORT_DUE = EXPORT_DUE & _LAST_FORMAL.is_not(None)


def with_export_stats(stmt):
    return stmt.outerjoin_from(Submission, _EXPORTS, _EXPORTS.c.resource_id == cast(Submission.id, String))


def compute_today_business_summary(db: Session, business_date: date) -> dict[str, int]:
    stmt = select(
        func.count().filter(Submission.status == "draft").label("today_drafts"),
        func.count().filter(Submission.status == "pending_review").label("today_pending"),
        func.count().filter(EXPORT_DUE).label("today_unexported"),
    ).where(Submission.work_date == business_date)
    return dict(db.execute(with_export_stats(stmt)).mappings().one())


def load_exported_at_map(db: Session, submission_ids: list[int]) -> dict[int, datetime]:
    if not submission_ids:
        return {}
    exports = submission_export_stats_subquery(submission_ids)
    rows = db.execute(select(exports.c.resource_id, exports.c.last_exported_at))
    return {int(resource_id): exported_at for resource_id, exported_at in rows}


def serialize_submission_detail(
    db: Session,
    submission: Submission,
    config: EffectiveConfig | Settings | None = None,
    *, finance_id: int | None = None,
) -> SubmissionDetail:
    eff = _resolve_config(db, config)
    notice = None
    if submission.status == "approved":
        validation, image_meta_map = _build_persisted_validation_for_approved(submission, eff)
        resolve_duplicate_references(db, validation["sheet_issues"], finance_id)
    else:
        validation, image_meta_map = evaluate_submission_with_db(db, submission, config=eff, finance_id=finance_id)
        changed = [select(model.id).where(model.updated_at > submission.updated_at).exists()
                   for model in (Employee, PieceRate, SpecVocabulary)]
        changed.append(select(AppSetting.key).where(
            AppSetting.updated_at > submission.updated_at,
            AppSetting.key.in_(("validation.ocr_low_confidence_threshold",
                                "validation.workload_high_warning_threshold",
                                "reconcile.max_reasonable_price", "reconcile.price_tolerance",
                                "reconcile.qty_tolerance")),
        ).exists())
        if db.scalar(select(or_(*changed))):
            notice = "主数据或校验规则在您上次保存后已更新，当前校验结果已按最新规则重算"

    images = list(submission.images)
    original_amounts = ocr_original_amounts(submission)
    records = list(submission.records)
    record_issues = validation.get("record_issues", {})
    review_events = _load_review_events(db, submission.id)
    exported_at = load_exported_at_map(db, [submission.id]).get(submission.id)

    image_outputs = [serialize_image(img, original_amounts.get(img.id), image_meta_map.get(img.id))
                     for img in images]
    evidence_by_image = {img.id: img.ocr_evidence for img in image_outputs}
    return SubmissionDetail(
        rule_change_notice=notice,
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
        export_stale=submission.export_stale,
        created_at=submission.created_at,
        updated_at=submission.updated_at,
        images=image_outputs,
        records=[
            serialize_record(rec, record_issues.get(str(rec.id), []), evidence_by_image.get(rec.image_id))
            for rec in records
        ],
        review_events=review_events,
        validation=ValidationSummary(**validation),
    )
