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

    for img in stuck_images:
        img.ocr_status = "failed"
        img.triage_status = "red"
        img.sheet_flags_json = json.dumps(
            [
                {
                    "code": "OCR_FAILED",
                    "severity": "error",
                    "message": "服务重启导致识别任务中断，请点击「重新识别」重试",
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
    img.triage_status = "yellow"
    img.sheet_flags_json = None
    img.resolved_sheet_flags_json = None
