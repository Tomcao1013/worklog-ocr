import json
import math
from collections import defaultdict
from typing import Any

from app.core.config import Settings, settings
from app.models import SubmissionImage, WorkRecord


def parse_ocr_snapshot(snapshot_json: str | None) -> dict[str, Any] | None:
    if not snapshot_json:
        return None
    try:
        data = json.loads(snapshot_json)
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


def compute_is_manually_edited(
    *,
    staff_name: str,
    staff_code: str,
    workload: float | None,
    unit: str | None,
    ocr_snapshot: dict[str, Any] | None,
) -> bool:
    if ocr_snapshot is None:
        # Manually added row (no OCR origin)
        return True

    orig_name = str(ocr_snapshot.get("staff_name") or "").strip()
    orig_code = str(ocr_snapshot.get("staff_code") or "").strip()
    orig_workload_raw = ocr_snapshot.get("workload")
    orig_workload = float(orig_workload_raw) if orig_workload_raw is not None else None
    orig_unit = str(ocr_snapshot.get("unit") or "").strip()

    if (staff_name or "").strip() != orig_name:
        return True
    if (staff_code or "").strip() != orig_code:
        return True
    if not _floats_equal(workload, orig_workload):
        return True
    return (unit or "").strip() != orig_unit


def validate_submission(
    images: list[SubmissionImage],
    records: list[WorkRecord],
    cfg: Settings = settings,
) -> dict[str, Any]:
    batch_errors: list[dict[str, str]] = []
    if len(images) == 0:
        batch_errors.append({"code": "no_images", "message": "至少需要上传 1 张单据原图"})
    if len(records) == 0:
        batch_errors.append({"code": "no_records", "message": "至少需要包含 1 条工作量明细"})

    code_map: dict[str, list[int]] = defaultdict(list)
    for rec in records:
        norm_code = (rec.staff_code or "").strip().upper()
        if norm_code:
            code_map[norm_code].append(rec.id)

    record_issues: dict[str, dict[str, list[dict[str, Any]]]] = {}
    error_count = len(batch_errors)
    warning_count = 0

    for rec in records:
        errors: list[dict[str, Any]] = []
        warnings: list[dict[str, Any]] = []

        if not (rec.staff_name or "").strip():
            errors.append(
                {"field": "staff_name", "code": "empty_staff_name", "message": "工作人员姓名不能为空"}
            )
        if not (rec.staff_code or "").strip():
            errors.append(
                {"field": "staff_code", "code": "empty_staff_code", "message": "工作人员编号不能为空"}
            )
        if rec.workload is None or not math.isfinite(rec.workload) or rec.workload < 0:
            errors.append(
                {"field": "workload", "code": "invalid_workload", "message": "工作量必须为非负数字"}
            )

        norm_code = (rec.staff_code or "").strip().upper()
        if norm_code and len(code_map[norm_code]) > 1:
            related_ids = [rid for rid in code_map[norm_code] if rid != rec.id]
            warnings.append(
                {
                    "field": "staff_code",
                    "code": "duplicate_staff_code",
                    "message": f"编号 {rec.staff_code.strip()} 在本次提交中重复出现",
                    "related_record_ids": related_ids,
                }
            )

        if rec.confidence is not None and rec.confidence < cfg.OCR_LOW_CONFIDENCE_THRESHOLD:
            pct = round(rec.confidence * 100)
            warnings.append(
                {
                    "field": "confidence",
                    "code": "low_confidence",
                    "message": f"OCR 置信度偏低（{pct}%），建议优先对照原图",
                }
            )

        if rec.workload is not None and math.isfinite(rec.workload):
            if rec.workload == 0:
                warnings.append(
                    {
                        "field": "workload",
                        "code": "zero_workload",
                        "message": "工作量为 0，请确认是否准确",
                    }
                )
            elif rec.workload > cfg.WORKLOAD_HIGH_WARNING_THRESHOLD:
                warnings.append(
                    {
                        "field": "workload",
                        "code": "high_workload",
                        "message": f"工作量超过提醒阈值（{cfg.WORKLOAD_HIGH_WARNING_THRESHOLD:g}），请核对",
                    }
                )

        if errors or warnings:
            record_issues[str(rec.id)] = {"errors": errors, "warnings": warnings}
            error_count += len(errors)
            warning_count += len(warnings)

    return {
        "can_submit": error_count == 0,
        "error_count": error_count,
        "warning_count": warning_count,
        "batch_errors": batch_errors,
        "record_issues": record_issues,
        "thresholds": {
            "ocr_low_confidence": cfg.OCR_LOW_CONFIDENCE_THRESHOLD,
            "workload_high_warning": cfg.WORKLOAD_HIGH_WARNING_THRESHOLD,
        },
    }
