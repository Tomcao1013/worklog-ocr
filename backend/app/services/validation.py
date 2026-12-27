import json
import math
from collections import defaultdict
from decimal import Decimal
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.models import (
    Employee,
    PieceRate,
    SpecVocabulary,
    Submission,
    SubmissionImage,
    WorkRecord,
)
from app.services.reconcile.arithmetic_checks import validate_quantity_and_price
from app.services.reconcile.employee_matcher import (
    is_valid_staff_code,
    match_employee,
    parse_emp_label,
)
from app.services.reconcile.engine import revalidate_sheet_state
from app.services.reconcile.price_arbiter import (
    check_price_against_master,
    clean_price_decimal,
    to_price_decimal,
)
from app.services.reconcile.types import (
    EditableDailyCellInput,
    EditableRecordInput,
    EditableSheetInput,
    FlagItem,
    MasterAliasRule,
    MasterDataContext,
    MasterEmployee,
    MasterPieceRate,
    ProcessType,
    TriageStatus,
)
from app.services.settings_service import EffectiveConfig, SettingsService

ACTIVE_SUBMISSION_STATUSES = ("draft", "pending_review", "approved")
IN_PROGRESS_OCR_STATUSES = ("pending", "processing")


def parse_ocr_snapshot(snapshot_json: str | None) -> dict[str, Any] | None:
    if not snapshot_json:
        return None
    try:
        data = json.loads(snapshot_json)
        return data if isinstance(data, dict) else None
    except json.JSONDecodeError:
        return None


def parse_json_list(raw: str | None) -> list[Any]:
    if not raw:
        return []
    try:
        data = json.loads(raw)
        return data if isinstance(data, list) else []
    except json.JSONDecodeError:
        return []


def parse_json_dict(raw: str | None) -> dict[str, Any] | None:
    if not raw:
        return None
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else None
    except json.JSONDecodeError:
        return None


def _floats_equal(a: float | None, b: float | None, tol: float = 1e-9) -> bool:
    if a is None and b is None:
        return True
    if a is None or b is None:
        return False
    if not (math.isfinite(a) and math.isfinite(b)):
        return False
    return abs(a - b) <= tol


def _decimals_equal(a: Decimal | float | None, b: Decimal | float | None) -> bool:
    da = to_price_decimal(a)
    db = to_price_decimal(b)
    if da is None and db is None:
        return True
    if da is None or db is None:
        return False
    return da == db


def compute_is_manually_edited(
    *,
    staff_code: str,
    staff_name: str,
    process_type: str,
    product_spec: str,
    quantity: float | None,
    unit: str | None,
    unit_price: Decimal | float | None,
    ocr_snapshot: dict[str, Any] | None,
) -> bool:
    if ocr_snapshot is None:
        return True

    orig_code = str(ocr_snapshot.get("staff_code") or "").strip()
    orig_name = str(ocr_snapshot.get("staff_name") or "").strip()
    orig_proc = str(ocr_snapshot.get("process_type") or "main").strip()
    orig_spec = str(ocr_snapshot.get("product_spec") or "").strip()
    orig_qty_raw = ocr_snapshot.get("quantity")
    orig_qty = float(orig_qty_raw) if orig_qty_raw is not None else None
    orig_unit = str(ocr_snapshot.get("unit") or "").strip()
    orig_price_raw = ocr_snapshot.get("unit_price")

    if (staff_code or "").strip() != orig_code:
        return True
    if (staff_name or "").strip() != orig_name:
        return True
    if (process_type or "main").strip() != orig_proc:
        return True
    if (product_spec or "").strip() != orig_spec:
        return True
    if not _floats_equal(quantity, orig_qty):
        return True
    if (unit or "").strip() != orig_unit:
        return True
    return not _decimals_equal(unit_price, orig_price_raw)


def load_hint_terms(db: Session) -> list[str]:
    terms = db.scalars(
        select(SpecVocabulary.raw_pattern)
        .where(
            SpecVocabulary.vocab_type == "hint_term",
            SpecVocabulary.is_active.is_(True),
        )
        .order_by(SpecVocabulary.priority.desc(), SpecVocabulary.id.asc())
    ).all()
    return [t.strip() for t in terms if t and t.strip()]


def load_master_data_context(
    db: Session,
    exclude_submission_id: int | None = None,
) -> MasterDataContext:
    employees = db.scalars(select(Employee).where(Employee.is_active.is_(True))).all()
    employees_by_code = {
        e.emp_code: MasterEmployee(
            emp_code=e.emp_code,
            name=e.name,
            workshop=e.workshop or "",
            is_active=e.is_active,
        )
        for e in employees
    }

    rates = db.scalars(select(PieceRate).where(PieceRate.is_active.is_(True))).all()
    piece_rates = [
        MasterPieceRate(
            product_key=r.product_key,
            process_type=r.process_type,  # type: ignore[arg-type]
            unit_price=Decimal(str(r.unit_price)),
            workshop=r.workshop or "",
            is_active=r.is_active,
        )
        for r in rates
    ]

    vocabs = db.scalars(
        select(SpecVocabulary)
        .where(
            SpecVocabulary.vocab_type == "alias_rule",
            SpecVocabulary.is_active.is_(True),
        )
        .order_by(SpecVocabulary.priority.desc(), SpecVocabulary.id.asc())
    ).all()
    alias_rules = [
        MasterAliasRule(
            raw_pattern=v.raw_pattern,
            canonical_value=v.canonical_value,
            priority=v.priority,
            category=v.category,
            is_active=v.is_active,
        )
        for v in vocabs
        if v.canonical_value
    ]

    sheet_stmt = (
        select(SubmissionImage.sheet_no, Submission.submission_no)
        .join(Submission, SubmissionImage.submission_id == Submission.id)
        .where(
            Submission.status.in_(ACTIVE_SUBMISSION_STATUSES),
            SubmissionImage.sheet_no.is_not(None),
            SubmissionImage.sheet_no != "",
        )
    )
    if exclude_submission_id is not None:
        sheet_stmt = sheet_stmt.where(Submission.id != exclude_submission_id)

    existing_sheet_nos: dict[str, list[str]] = defaultdict(list)
    for sheet_no, sub_no in db.execute(sheet_stmt).all():
        if sheet_no and sub_no not in existing_sheet_nos[sheet_no]:
            existing_sheet_nos[sheet_no].append(sub_no)

    entry_stmt = (
        select(
            SubmissionImage.sheet_no,
            WorkRecord.staff_code,
            WorkRecord.process_type,
            WorkRecord.unit_price,
        )
        .join(SubmissionImage, WorkRecord.image_id == SubmissionImage.id)
        .join(Submission, WorkRecord.submission_id == Submission.id)
        .where(
            Submission.status.in_(ACTIVE_SUBMISSION_STATUSES),
            SubmissionImage.sheet_no.is_not(None),
            SubmissionImage.sheet_no != "",
            WorkRecord.staff_code != "",
            WorkRecord.unit_price.is_not(None),
        )
    )
    if exclude_submission_id is not None:
        entry_stmt = entry_stmt.where(Submission.id != exclude_submission_id)

    existing_entry_keys: set[tuple[str, str, str, Decimal]] = set()
    for sheet_no, staff_code, process_type, unit_price in db.execute(entry_stmt).all():
        if sheet_no and staff_code and unit_price is not None:
            existing_entry_keys.add(
                (sheet_no, staff_code, process_type, clean_price_decimal(Decimal(str(unit_price))))
            )

    return MasterDataContext(
        employees_by_code=employees_by_code,
        piece_rates=piece_rates,
        alias_rules=alias_rules,
        existing_sheet_nos=dict(existing_sheet_nos),
        existing_entry_keys=existing_entry_keys,
    )


def augment_master_with_sibling_sheets(
    base_master: MasterDataContext,
    submission_no: str,
    other_images: list[SubmissionImage],
    other_records_by_image: dict[int, list[WorkRecord]],
) -> MasterDataContext:
    """Extend MasterDataContext with sheets/entries from sibling images in the same batch."""
    sheet_nos: dict[str, list[str]] = (
        {k: list(v) for k, v in base_master.existing_sheet_nos.items()}
        if isinstance(base_master.existing_sheet_nos, dict)
        else {k: [] for k in base_master.existing_sheet_nos}
    )
    entry_keys = set(base_master.existing_entry_keys)

    for sibling in other_images:
        if sibling.ocr_status in IN_PROGRESS_OCR_STATUSES:
            continue
        sno = (sibling.sheet_no or "").strip()
        if not sno:
            continue
        if submission_no not in sheet_nos.get(sno, []):
            sheet_nos.setdefault(sno, []).append(submission_no)
        for rec in other_records_by_image.get(sibling.id, []):
            if rec.staff_code and rec.unit_price is not None:
                entry_keys.add(
                    (
                        sno,
                        rec.staff_code,
                        rec.process_type,
                        clean_price_decimal(Decimal(str(rec.unit_price))),
                    )
                )

    return base_master.model_copy(
        update={
            "existing_sheet_nos": sheet_nos,
            "existing_entry_keys": entry_keys,
        }
    )


def _flag_to_out_dict(flag: FlagItem, resolved_codes: set[str]) -> dict[str, Any]:
    data = flag.model_dump()
    data["resolved"] = flag.severity == "warning" and flag.code in resolved_codes
    return data


def _build_editable_sheet_input(
    img: SubmissionImage,
    image_records: list[WorkRecord],
) -> EditableSheetInput:
    preprocess_meta = parse_json_dict(img.preprocess_meta_json)
    low_resolution = bool(preprocess_meta and preprocess_meta.get("low_resolution"))
    extra_specs = [
        item for item in parse_json_list(img.extra_spec_json) if isinstance(item, dict)
    ]
    date_columns = [
        item for item in parse_json_list(img.date_columns_json) if isinstance(item, dict)
    ]
    resolved_sheet_flags = [
        str(c) for c in parse_json_list(img.resolved_sheet_flags_json)
    ]

    record_inputs: list[EditableRecordInput] = []
    for rec in image_records:
        daily_cells = [
            EditableDailyCellInput(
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
        resolved_flags = [str(c) for c in parse_json_list(rec.resolved_flags_json)]
        record_inputs.append(
            EditableRecordInput(
                record_id=rec.id,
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
                unit_price=Decimal(str(rec.unit_price)) if rec.unit_price is not None else None,
                confidence=rec.confidence,
                is_altered=rec.is_altered,
                daily_cells=daily_cells,
                resolved_flags=resolved_flags,
                note=rec.note,
            )
        )

    return EditableSheetInput(
        sheet_no=img.sheet_no,
        product_name_raw=img.product_name_raw,
        price_field_text_raw=img.price_field_text_raw,
        extra_specs=extra_specs,
        normalized_product=img.normalized_product,
        main_unit_price=Decimal(str(img.main_unit_price)) if img.main_unit_price is not None else None,
        date_columns=date_columns,
        upper_grand_total=img.upper_grand_total,
        resolved_sheet_flags=resolved_sheet_flags,
        ocr_failed=(img.ocr_status == "failed"),
        low_resolution=low_resolution,
        records=record_inputs,
    )


def _resolve_effective_config(
    db: Session | None,
    config: EffectiveConfig | Settings | None,
) -> EffectiveConfig:
    if isinstance(config, EffectiveConfig):
        return config
    if isinstance(config, Settings):
        return SettingsService.from_env_only(config)
    return SettingsService.get_effective(db)


def resolve_duplicate_references(
    db: Session, sheet_issues: dict[str, list[dict[str, Any]]], finance_id: int | None,
) -> None:
    # 新旧快照分别存对象和单号；图片与校验摘要共享同一份旗标。
    duplicates = []
    numbers = set()
    for flags in sheet_issues.values():
        for flag in flags:
            if flag.get("code") != "DUPLICATE_SHEET_NO":
                continue
            meta = flag.get("meta") or {}
            refs = [ref.get("submission_no") if isinstance(ref, dict) else ref
                    for ref in meta.get("existing_submissions", [])]
            duplicates.append((flag, refs))
            numbers.update(no for no in refs if isinstance(no, str))
    if not duplicates:
        return
    stmt = select(Submission).where(Submission.submission_no.in_(numbers))
    if finance_id is not None:
        stmt = stmt.where(Submission.uploader_id == finance_id)
    visible = {sub.submission_no: {
        "id": sub.id, "submission_no": sub.submission_no, "work_date": str(sub.work_date),
        "status": sub.status, "uploader_id": sub.uploader_id, "can_view": True,
    } for sub in db.scalars(stmt)}
    for flag, refs in duplicates:
        meta = flag.get("meta") or {}
        flag["message"] = f"单号 {meta.get('sheet_no', '')} 已存在于其他提交批次"
        flag["meta"] = {**meta, "existing_submissions": [
            visible.get(no, {"can_view": False}) for no in refs if isinstance(no, str)
        ]}


def evaluate_submission_with_db(
    db: Session,
    submission: Submission,
    config: EffectiveConfig | Settings | None = None,
    *, finance_id: int | None = None,
) -> tuple[dict[str, Any], dict[int, dict[str, Any]]]:
    """Run L3 deterministic validation for an entire submission batch.

    Returns (json_serializable_validation_summary, per_image_meta_map).
    """
    eff = _resolve_effective_config(db, config)
    images = list(submission.images)
    records = list(submission.records)
    base_master = load_master_data_context(db, exclude_submission_id=submission.id)

    batch_errors: list[dict[str, str]] = []
    ocr_in_progress = any(img.ocr_status in IN_PROGRESS_OCR_STATUSES for img in images)
    if len(images) == 0:
        batch_errors.append({"code": "NO_IMAGES", "message": "至少需要上传 1 张单据原图"})
    if ocr_in_progress:
        batch_errors.append({"code": "OCR_IN_PROGRESS", "message": "仍有图片正在识别中，请等待完成"})
    elif len(records) == 0:
        batch_errors.append({"code": "NO_RECORDS", "message": "至少需要包含 1 条计件明细"})

    records_by_image: dict[int, list[WorkRecord]] = defaultdict(list)
    orphan_records: list[WorkRecord] = []
    for rec in records:
        if rec.image_id is None:
            orphan_records.append(rec)
        else:
            records_by_image[rec.image_id].append(rec)

    sheet_issues: dict[str, list[dict[str, Any]]] = {}
    record_issues: dict[str, list[dict[str, Any]]] = {}
    image_meta_map: dict[int, dict[str, Any]] = {}

    error_count = len(batch_errors)
    warning_count = 0
    unresolved_warning_count = 0

    for img in images:
        img_recs = records_by_image.get(img.id, [])
        resolved_sheet_codes = {str(c) for c in parse_json_list(img.resolved_sheet_flags_json)}

        if img.ocr_status in IN_PROGRESS_OCR_STATUSES:
            image_meta_map[img.id] = {
                "triage_status": "yellow",
                "flags": [],
                "date_columns": parse_json_list(img.date_columns_json),
                "process_totals": {
                    "upper_sum": None,
                    "main_sum": None,
                    "chemao_sum": None,
                    "chengmao_sum": None,
                },
                "resolved_sheet_flags": sorted(resolved_sheet_codes),
            }
            continue

        sibling_images = [other for other in images if other.id != img.id]
        sheet_master = augment_master_with_sibling_sheets(
            base_master,
            submission.submission_no,
            sibling_images,
            records_by_image,
        )
        sheet_input = _build_editable_sheet_input(img, img_recs)
        res = revalidate_sheet_state(
            sheet_input,
            sheet_master,
            low_conf_threshold=eff.ocr_low_confidence_threshold,
            default_unit=eff.ocr_default_unit,
            workload_high_warning_threshold=eff.workload_high_warning_threshold,
            max_reasonable_price=eff.max_reasonable_price,
            price_tolerance=eff.price_tolerance,
            qty_tolerance=eff.qty_tolerance,
            auto_verify_green=eff.auto_verify_green,
        )

        out_sheet_flags = [_flag_to_out_dict(f, resolved_sheet_codes) for f in res.sheet_flags]
        if out_sheet_flags:
            sheet_issues[str(img.id)] = out_sheet_flags

        error_count += res.error_count
        warning_count += res.warning_count
        unresolved_warning_count += res.unresolved_warning_count

        per_record_flags_out: dict[int, list[dict[str, Any]]] = {}
        for idx, rec in enumerate(img_recs):
            rec_flags = res.record_flags.get(idx, [])
            resolved_rec_codes = {str(c) for c in parse_json_list(rec.resolved_flags_json)}
            out_rec_flags = [_flag_to_out_dict(f, resolved_rec_codes) for f in rec_flags]
            per_record_flags_out[rec.id] = out_rec_flags
            if out_rec_flags:
                record_issues[str(rec.id)] = out_rec_flags

        image_meta_map[img.id] = {
            "triage_status": res.triage_status,
            "flags": out_sheet_flags,
            "record_flags": per_record_flags_out,
            "date_columns": res.date_columns,
            "process_totals": res.process_sums,
            "resolved_sheet_flags": sorted(resolved_sheet_codes),
        }

    # Validate manually added orphan records without an attached image
    for rec in orphan_records:
        flags: list[FlagItem] = []
        raw_code = (rec.staff_code or "").strip()
        proc: ProcessType = rec.process_type  # type: ignore[assignment]
        if raw_code:
            if not is_valid_staff_code(raw_code):
                _, parsed_proc, emp_flags = parse_emp_label(raw_code, rec.section)
                if not emp_flags:
                    proc = parsed_proc
                flags.extend(emp_flags)
            staff_code = raw_code
        else:
            staff_code = ""
            flags.append(
                FlagItem(
                    code="INVALID_EMP_LABEL",
                    severity="error",
                    field="emp_label_raw",
                    message="工号不能为空",
                )
            )
        _, _, roster_flags = match_employee(staff_code, base_master.employees_by_code)
        flags.extend(roster_flags)
        unit_price = to_price_decimal(
            Decimal(str(rec.unit_price)) if rec.unit_price is not None else None
        )
        flags.extend(validate_quantity_and_price(rec.quantity, unit_price, check_quantity=True))
        flags.extend(
            check_price_against_master(
                unit_price,
                (rec.product_spec or "").strip() or None,
                proc,
                rec.workshop,
                base_master.piece_rates,
                price_tolerance=eff.price_tolerance,
            )
        )
        if rec.confidence is not None and rec.confidence < eff.ocr_low_confidence_threshold:
            flags.append(
                FlagItem(
                    code="LOW_CONFIDENCE",
                    severity="warning",
                    field="confidence",
                    message=f"识别置信度偏低（{round(rec.confidence * 100)}%），建议对照原图复核",
                )
            )
        resolved_rec_codes = {str(c) for c in parse_json_list(rec.resolved_flags_json)}
        out_flags = [_flag_to_out_dict(f, resolved_rec_codes) for f in flags]
        if out_flags:
            record_issues[str(rec.id)] = out_flags
        for f in flags:
            if f.severity == "error":
                error_count += 1
            elif f.severity == "warning":
                warning_count += 1
                if f.code not in resolved_rec_codes:
                    unresolved_warning_count += 1

    resolve_duplicate_references(db, sheet_issues, finance_id)
    validation = {
        "can_submit": error_count == 0,
        "error_count": error_count,
        "warning_count": warning_count,
        "unresolved_warning_count": unresolved_warning_count,
        "batch_errors": batch_errors,
        "sheet_issues": sheet_issues,
        "record_issues": record_issues,
        "thresholds": {
            "ocr_low_confidence": eff.ocr_low_confidence_threshold,
            "workload_high_warning": eff.workload_high_warning_threshold,
        },
    }
    return validation, image_meta_map


def validate_submission_with_db(
    db: Session,
    submission: Submission,
    config: EffectiveConfig | Settings | None = None,
) -> dict[str, Any]:
    validation, _ = evaluate_submission_with_db(db, submission, config=config, finance_id=submission.uploader_id)
    return validation


def compute_overall_triage_summary(images: list[SubmissionImage]) -> dict[str, int]:
    summary: dict[str, int] = {"green": 0, "yellow": 0, "red": 0}
    for img in images:
        st: TriageStatus = img.triage_status if img.triage_status in summary else "yellow"  # type: ignore[assignment]
        summary[st] += 1
    return summary
