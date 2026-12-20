import inspect
import json
import logging
import tempfile
import time
from pathlib import Path
from typing import Any

from sqlalchemy import delete, func, select

from app.core import database
from app.core.config import settings
from app.models import (
    OcrCall,
    Submission,
    SubmissionImage,
    WorkRecord,
    WorkRecordDailyCell,
    utc_now,
)
from app.services.ocr import get_ocr_provider
from app.services.ocr.preprocess import preprocess_image
from app.services.reconcile.engine import reconcile_extracted_sheet
from app.services.settings_service import EffectiveConfig, SettingsService
from app.services.validation import (
    augment_master_with_sibling_sheets,
    load_hint_terms,
    load_master_data_context,
    parse_json_dict,
)

logger = logging.getLogger(__name__)
ORIENTATION_RETRY_DEGREES = {90, 180, 270}


def _resolve_ocr_provider(config: EffectiveConfig) -> Any:
    """Call get_ocr_provider(config=config), preserving compatibility with 0-arg test doubles."""
    fn = get_ocr_provider
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return fn(config=config)
    params = sig.parameters
    if "config" in params or any(
        p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
    ):
        return fn(config=config)
    if len(params) == 0:
        return fn()
    return fn(config)


def _extract_call_metrics(
    provider: Any,
    meta: dict[str, Any],
) -> tuple[int | None, int | None, int]:
    usage = meta.get("usage") if isinstance(meta, dict) else None
    if not isinstance(usage, dict) and provider is not None:
        raw_usage = getattr(provider, "last_usage", None)
        if isinstance(raw_usage, dict):
            usage = raw_usage
    prompt_tokens = usage.get("prompt_tokens") if isinstance(usage, dict) else None
    completion_tokens = usage.get("completion_tokens") if isinstance(usage, dict) else None
    retry_count = 0
    if isinstance(meta, dict) and isinstance(meta.get("retry_count"), int):
        retry_count = meta["retry_count"]
    elif provider is not None and isinstance(getattr(provider, "last_retry_count", None), int):
        retry_count = int(provider.last_retry_count)
    return prompt_tokens, completion_tokens, retry_count


def _sum_opt(a: int | None, b: int | None) -> int | None:
    return None if a is None and b is None else (a or 0) + (b or 0)


async def _extract_with_provider(
    provider: Any,
    proc_path: Path,
    original_filename: str,
    hint_terms: list[str],
):
    if getattr(provider, "name", None) == "mock" and original_filename:
        safe_name = Path(original_filename).name
        if safe_name and safe_name not in {".", ".."}:
            with tempfile.TemporaryDirectory() as tmpdir:
                alias_path = Path(tmpdir) / safe_name
                alias_path.symlink_to(proc_path)
                return await provider.extract(alias_path, vocab_terms=hint_terms)
    return await provider.extract(proc_path, vocab_terms=hint_terms)


async def run_image_ocr_pipeline(image_id: int, session_factory=None) -> None:
    """Run L1 orientation self-heal + L2 VLM extraction + L3 reconciliation for one image.

    Resolves `database.SessionLocal` and `get_ocr_provider()` dynamically at call time so
    test monkeypatching works reliably.
    """
    factory = session_factory or database.SessionLocal

    # Phase 1: load metadata, mark processing, and release DB transaction before awaiting I/O.
    with factory() as db:
        img = db.get(SubmissionImage, image_id)
        if img is None:
            return
        submission = db.get(Submission, img.submission_id)
        if submission is None:
            return

        eff = SettingsService.get_effective(db)
        img.ocr_status = "processing"
        img.config_snapshot_json = json.dumps(eff.to_snapshot_dict(), ensure_ascii=False)
        db.commit()

        submission_id = submission.id
        submission_no = submission.submission_no
        orig_rel = img.orig_file_path
        proc_rel = img.proc_file_path
        original_filename = img.original_filename
        preprocess_meta: dict[str, Any] | None = parse_json_dict(img.preprocess_meta_json)
        hint_terms = load_hint_terms(db)
        base_master = load_master_data_context(db, exclude_submission_id=submission_id)

        siblings = list(
            db.scalars(
                select(SubmissionImage).where(
                    SubmissionImage.submission_id == submission_id,
                    SubmissionImage.id != image_id,
                )
            ).all()
        )
        sibling_records_by_image: dict[int, list[WorkRecord]] = {}
        if siblings:
            sibling_ids = [s.id for s in siblings]
            for rec in db.scalars(
                select(WorkRecord).where(WorkRecord.image_id.in_(sibling_ids))
            ).all():
                if rec.image_id is not None:
                    sibling_records_by_image.setdefault(rec.image_id, []).append(rec)

        master_ctx = augment_master_with_sibling_sheets(
            base_master,
            submission_no,
            siblings,
            sibling_records_by_image,
        )

    upload_root = settings.resolved_upload_dir
    orig_path = (upload_root / orig_rel).resolve()
    proc_path = (upload_root / proc_rel).resolve()

    t0 = time.monotonic()
    provider: Any = None
    meta: dict[str, Any] = {}
    accumulated = {"pt": None, "ct": None, "retry": 0, "orientation_retry": False}

    async def extract_and_accumulate():
        # A failed retry has no meta. Read only that attempt's provider counters.
        call_meta: dict[str, Any] = {}
        try:
            sheet, call_meta = await _extract_with_provider(
                provider, proc_path, original_filename, hint_terms
            )
            return sheet, call_meta
        finally:
            pt, ct, retries = _extract_call_metrics(provider, call_meta)
            accumulated["pt"] = _sum_opt(accumulated["pt"], pt)
            accumulated["ct"] = _sum_opt(accumulated["ct"], ct)
            accumulated["retry"] += retries + int(accumulated["orientation_retry"])

    try:
        provider = _resolve_ocr_provider(eff)
        extracted, meta = await extract_and_accumulate()

        # Orientation self-healing: retry at most once when L2 detects rotated image.
        if extracted.image_orientation_deg in ORIENTATION_RETRY_DEGREES:
            deg = extracted.image_orientation_deg
            new_meta = preprocess_image(
                orig_path,
                proc_path,
                max_edge=eff.ocr_image_max_edge,
                extra_rotate_cw=deg,
                low_res_short_edge=eff.low_res_short_edge,
            )
            preprocess_meta = new_meta.model_dump()
            accumulated["orientation_retry"] = True
            extracted, meta = await extract_and_accumulate()

        latency_ms = max(0, int((time.monotonic() - t0) * 1000))

        reconciled = reconcile_extracted_sheet(
            extracted,
            master_ctx,
            preprocess_meta=preprocess_meta,
            low_conf_threshold=eff.ocr_low_confidence_threshold,
            default_unit=eff.ocr_default_unit,
            workload_high_warning_threshold=eff.workload_high_warning_threshold,
            max_reasonable_price=eff.max_reasonable_price,
            price_tolerance=eff.price_tolerance,
            qty_tolerance=eff.qty_tolerance,
            auto_verify_green=eff.auto_verify_green,
        )

        # Phase 3: persist sheet header, reconciled records, and daily cells atomically.
        with factory() as db:
            img = db.get(SubmissionImage, image_id)
            if img is None:
                return
            submission = db.get(Submission, img.submission_id)

            # Remove any previous records for this image (clean reprocess).
            db.execute(delete(WorkRecord).where(WorkRecord.image_id == image_id))

            max_row_idx = db.scalar(
                select(func.max(WorkRecord.row_index)).where(
                    WorkRecord.submission_id == submission_id,
                    WorkRecord.image_id != image_id,
                )
            )
            base_row_index = (max_row_idx + 1) if max_row_idx is not None else 0

            img.ocr_provider = provider.name
            img.prompt_version = meta.get("prompt_version")
            img.ocr_raw_json = json.dumps(meta, ensure_ascii=False, default=str)
            if preprocess_meta is not None:
                img.preprocess_meta_json = json.dumps(preprocess_meta, ensure_ascii=False)
            img.sheet_no = reconciled.sheet_no
            img.form_title = reconciled.form_title
            img.product_name_raw = reconciled.product_name_raw
            img.price_field_text_raw = reconciled.price_field_text_raw
            img.extra_spec_json = json.dumps(reconciled.extra_specs, ensure_ascii=False)
            img.normalized_product = reconciled.normalized_product
            img.main_unit_price = reconciled.main_unit_price
            img.date_columns_json = json.dumps(reconciled.date_columns, ensure_ascii=False)
            img.upper_grand_total_raw = reconciled.upper_grand_total_raw
            img.upper_grand_total = reconciled.upper_grand_total
            img.triage_status = reconciled.triage_status
            img.sheet_flags_json = json.dumps(
                [f.model_dump() for f in reconciled.sheet_flags], ensure_ascii=False
            )
            img.resolved_sheet_flags_json = json.dumps([], ensure_ascii=False)
            img.ocr_status = "completed"

            for item in reconciled.records:
                snapshot = {
                    "staff_code": item.staff_code,
                    "staff_name": item.staff_name,
                    "process_type": item.process_type,
                    "product_spec": item.product_spec,
                    "quantity": item.quantity,
                    "unit": item.unit,
                    "unit_price": float(item.unit_price) if item.unit_price is not None else None,
                }
                rec = WorkRecord(
                    submission_id=submission_id,
                    image_id=image_id,
                    row_index=base_row_index + item.row_index,
                    section=item.section,
                    block_index=item.block_index,
                    emp_label_raw=item.emp_label_raw,
                    staff_code=item.staff_code,
                    staff_name=item.staff_name,
                    workshop=item.workshop,
                    process_type=item.process_type,
                    product_spec=item.product_spec,
                    quantity=item.quantity,
                    quantity_source=item.quantity_source,
                    unit=item.unit,
                    unit_price=item.unit_price,
                    amount=item.amount,
                    confidence=item.confidence,
                    is_altered=item.is_altered,
                    flags_json=json.dumps(
                        [f.model_dump() for f in item.flags], ensure_ascii=False
                    ),
                    resolved_flags_json=json.dumps([], ensure_ascii=False),
                    # Option A green-light auto-verify on initial OCR ingest.
                    is_verified=reconciled.auto_verify_eligible,
                    is_manually_edited=False,
                    ocr_snapshot_json=json.dumps(snapshot, ensure_ascii=False),
                    note=item.note,
                )
                db.add(rec)
                db.flush()

                for cell in item.daily_cells:
                    db.add(
                        WorkRecordDailyCell(
                            record_id=rec.id,
                            col_index=cell.col_index,
                            day_number=cell.day_number,
                            date_header_raw=cell.date_header_raw,
                            raw_text=cell.raw_text,
                            value=cell.value,
                            is_altered=cell.is_altered,
                            is_red_ink=cell.is_red_ink,
                            confidence=cell.confidence,
                        )
                    )

            db.add(
                OcrCall(
                    image_id=image_id,
                    provider=getattr(provider, "name", eff.ocr_provider),
                    model=meta.get("model") or (eff.ocr_model if eff.ocr_provider == "vision_api" else None),
                    prompt_version=meta.get("prompt_version"),
                    latency_ms=latency_ms,
                    status="ok",
                    error_code=None,
                    prompt_tokens=accumulated["pt"],
                    completion_tokens=accumulated["ct"],
                    retry_count=accumulated["retry"],
                )
            )

            if submission is not None:
                submission.updated_at = utc_now()
            db.commit()
    except Exception as exc:
        latency_ms = max(0, int((time.monotonic() - t0) * 1000))
        logger.exception("OCR pipeline failed for image_id=%s", image_id)
        with factory() as err_db:
            err_db.rollback()
            img = err_db.get(SubmissionImage, image_id)
            if img is None:
                return
            img.ocr_status = "failed"
            img.triage_status = "red"
            img.ocr_raw_json = json.dumps({"error": str(exc)}, ensure_ascii=False)
            img.sheet_flags_json = json.dumps(
                [
                    {
                        "code": "OCR_FAILED",
                        "severity": "error",
                        "field": "ocr_status",
                        "message": f"OCR 识别失败：{exc}",
                        "suggested_value": None,
                        "meta": None,
                    }
                ],
                ensure_ascii=False,
            )
            err_db.add(
                OcrCall(
                    image_id=image_id,
                    provider=getattr(provider, "name", eff.ocr_provider),
                    model=meta.get("model") or (eff.ocr_model if eff.ocr_provider == "vision_api" else None),
                    prompt_version=meta.get("prompt_version"),
                    latency_ms=latency_ms,
                    status="failed",
                    error_code=type(exc).__name__[:64],
                    prompt_tokens=accumulated["pt"],
                    completion_tokens=accumulated["ct"],
                    retry_count=accumulated["retry"],
                )
            )
            submission = err_db.get(Submission, img.submission_id)
            if submission is not None:
                submission.updated_at = utc_now()
            err_db.commit()
