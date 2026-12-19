import json
import logging
import tempfile
from pathlib import Path
from typing import Any

from sqlalchemy import delete, func, select

from app.core import database
from app.core.config import settings
from app.models import (
    Submission,
    SubmissionImage,
    WorkRecord,
    WorkRecordDailyCell,
    utc_now,
)
from app.services.ocr import get_ocr_provider
from app.services.ocr.preprocess import preprocess_image
from app.services.reconcile.engine import reconcile_extracted_sheet
from app.services.validation import (
    augment_master_with_sibling_sheets,
    load_hint_terms,
    load_master_data_context,
    parse_json_dict,
)

logger = logging.getLogger(__name__)
ORIENTATION_RETRY_DEGREES = {90, 180, 270}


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

        img.ocr_status = "processing"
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

    try:
        provider = get_ocr_provider()
        extracted, meta = await _extract_with_provider(
            provider, proc_path, original_filename, hint_terms
        )

        # Orientation self-healing: retry at most once when L2 detects rotated image.
        if extracted.image_orientation_deg in ORIENTATION_RETRY_DEGREES:
            deg = extracted.image_orientation_deg
            new_meta = preprocess_image(
                orig_path,
                proc_path,
                max_edge=settings.OCR_IMAGE_MAX_EDGE,
                extra_rotate_cw=deg,
            )
            preprocess_meta = new_meta.model_dump()
            extracted, meta = await _extract_with_provider(
                provider, proc_path, original_filename, hint_terms
            )

        reconciled = reconcile_extracted_sheet(
            extracted,
            master_ctx,
            preprocess_meta=preprocess_meta,
            low_conf_threshold=settings.OCR_LOW_CONFIDENCE_THRESHOLD,
            default_unit=settings.OCR_DEFAULT_UNIT,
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

            if submission is not None:
                submission.updated_at = utc_now()
            db.commit()
    except Exception as exc:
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
            submission = err_db.get(Submission, img.submission_id)
            if submission is not None:
                submission.updated_at = utc_now()
            err_db.commit()
