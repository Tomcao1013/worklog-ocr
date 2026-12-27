import json
import logging

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import SubmissionImage

logger = logging.getLogger(__name__)


def recover_stuck_ocr_images(db: Session) -> int:
    """Mark any pending/processing images left over from a prior crash/restart as failed."""
    stuck_images = list(
        db.scalars(
            select(SubmissionImage).where(
                SubmissionImage.ocr_status.in_(("pending", "processing"))
            )
        ).all()
    )
    if not stuck_images:
        return 0

    message = "服务重启导致识别任务中断，请点击「重新识别」重试"
    for img in stuck_images:
        try:
            raw = json.loads(img.ocr_raw_json) if img.ocr_raw_json else {}
        except json.JSONDecodeError:
            raw = img.ocr_raw_json
        if not isinstance(raw, dict):
            raw = {"raw": raw}
        if "error" in raw or "error_code" in raw:
            raw.setdefault("previous_error", {k: raw[k] for k in ("error", "error_code") if k in raw})
        raw.update(error_code="SERVER_RESTART", error=message)
        img.ocr_raw_json = json.dumps(raw, ensure_ascii=False)
        img.ocr_status = "failed"
        img.triage_status = "red"
        img.sheet_flags_json = json.dumps(
            [
                {
                    "code": "OCR_FAILED",
                    "severity": "error",
                    "message": message,
                }
            ],
            ensure_ascii=False,
        )
    db.commit()
    logger.warning("Recovered %d stuck OCR images on startup", len(stuck_images))
    return len(stuck_images)


def reset_image_for_reprocess(img: SubmissionImage) -> None:
    """Reset a SubmissionImage state to pending before re-enqueuing OCR pipeline."""
    img.ocr_status = "pending"
    img.ocr_started_at = None
    img.triage_status = "yellow"
    img.sheet_flags_json = None
    img.resolved_sheet_flags_json = None
