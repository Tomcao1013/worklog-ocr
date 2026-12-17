import json
import uuid
from datetime import date, datetime
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile, status
from fastapi.responses import JSONResponse
from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from app.core.config import settings
from app.core.database import get_db
from app.core.deps import require_finance
from app.models import Submission, SubmissionImage, User, WorkRecord, utc_now
from app.schemas import (
    FinanceSubmissionListResponse,
    StatusCounts,
    SubmissionCreate,
    SubmissionDetail,
    SubmissionListItem,
    SubmissionStatus,
    SubmissionUpdate,
)
from app.services.ocr import get_ocr_provider
from app.services.serializers import serialize_submission_detail
from app.services.validation import (
    compute_is_manually_edited,
    parse_ocr_snapshot,
    validate_submission,
)

router = APIRouter(prefix="/finance", tags=["finance"])

ALLOWED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
ALLOWED_CONTENT_TYPES = {"image/jpeg", "image/png", "image/webp"}
MAX_IMAGE_BYTES = 20 * 1024 * 1024  # 20MB
EDITABLE_STATUSES = {"draft", "rejected"}


def _generate_submission_no(db: Session) -> str:
    today_str = datetime.now().strftime("%Y%m%d")
    prefix = f"SUB-{today_str}-"
    existing_nos = db.scalars(
        select(Submission.submission_no).where(Submission.submission_no.like(f"{prefix}%"))
    ).all()
    max_seq = 0
    for no in existing_nos:
        suffix = no[len(prefix) :]
        if suffix.isdigit():
            max_seq = max(max_seq, int(suffix))
    return f"{prefix}{max_seq + 1:03d}"


def _load_owned_submission(db: Session, submission_id: int, user_id: int) -> Submission:
    stmt = (
        select(Submission)
        .options(
            selectinload(Submission.uploader),
            selectinload(Submission.reviewer),
            selectinload(Submission.images),
            selectinload(Submission.records),
        )
        .where(Submission.id == submission_id)
        .execution_options(populate_existing=True)
    )
    submission = db.scalar(stmt)
    if submission is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="提交单不存在")
    if submission.uploader_id != user_id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权访问他人提交单")
    return submission


@router.get("/submissions", response_model=FinanceSubmissionListResponse)
def list_my_submissions(
    status_filter: SubmissionStatus | None = Query(default=None, alias="status"),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> FinanceSubmissionListResponse:
    # Status counts across all user's submissions
    count_rows = db.execute(
        select(Submission.status, func.count(Submission.id))
        .where(Submission.uploader_id == current_user.id)
        .group_by(Submission.status)
    ).all()
    counts_dict = {st: cnt for st, cnt in count_rows}
    status_counts = StatusCounts(
        all=sum(counts_dict.values()),
        draft=counts_dict.get("draft", 0),
        pending_review=counts_dict.get("pending_review", 0),
        approved=counts_dict.get("approved", 0),
        rejected=counts_dict.get("rejected", 0),
    )

    base_stmt = select(Submission).where(Submission.uploader_id == current_user.id)
    if status_filter is not None:
        base_stmt = base_stmt.where(Submission.status == status_filter)

    total = db.scalar(select(func.count()).select_from(base_stmt.subquery())) or 0
    rows = db.scalars(
        base_stmt.options(selectinload(Submission.images), selectinload(Submission.records))
        .order_by(Submission.updated_at.desc(), Submission.id.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()

    items = [
        SubmissionListItem(
            id=sub.id,
            submission_no=sub.submission_no,
            work_date=sub.work_date,
            remark=sub.remark or "",
            status=sub.status,  # type: ignore[arg-type]
            review_comment=sub.review_comment,
            submitted_at=sub.submitted_at,
            reviewed_at=sub.reviewed_at,
            created_at=sub.created_at,
            updated_at=sub.updated_at,
            image_count=len(sub.images),
            record_count=len(sub.records),
            manually_edited_count=sum(1 for r in sub.records if r.is_manually_edited),
            verified_count=sum(1 for r in sub.records if r.is_verified),
        )
        for sub in rows
    ]
    return FinanceSubmissionListResponse(
        items=items,
        total=total,
        page=page,
        page_size=page_size,
        status_counts=status_counts,
    )


@router.post("/submissions", response_model=SubmissionDetail, status_code=status.HTTP_201_CREATED)
def create_submission(
    payload: SubmissionCreate,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = Submission(
        submission_no=_generate_submission_no(db),
        uploader_id=current_user.id,
        work_date=payload.work_date or date.today(),
        remark=(payload.remark or "").strip(),
        status="draft",
    )
    db.add(submission)
    db.commit()
    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(submission)


@router.post("/submissions/{submission_id}/images", response_model=SubmissionDetail)
async def upload_submission_images(
    submission_id: int,
    files: list[UploadFile] = File(...),
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _load_owned_submission(db, submission_id, current_user.id)
    if submission.status not in EDITABLE_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="仅草稿或已退回状态的单据允许上传原图",
        )
    if not files:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="请至少选择一张图片")

    upload_root = settings.resolved_upload_dir
    sub_dir = datetime.now().strftime("%Y/%m")
    target_dir = upload_root / sub_dir
    target_dir.mkdir(parents=True, exist_ok=True)

    next_sort = max((img.sort_order for img in submission.images), default=-1) + 1
    next_row_idx = max((rec.row_index for rec in submission.records), default=-1) + 1
    ocr_provider = get_ocr_provider()

    for upload in files:
        orig_name = Path(upload.filename or "image.png").name
        ext = Path(orig_name).suffix.lower()
        content_type = (upload.content_type or "").lower()
        if ext not in ALLOWED_EXTENSIONS:
            if content_type == "image/png":
                ext = ".png"
            elif content_type == "image/jpeg":
                ext = ".jpg"
            elif content_type == "image/webp":
                ext = ".webp"
            else:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"不支持的文件格式: {orig_name}，仅支持 JPG / PNG / WEBP",
                )
        if content_type and content_type not in ALLOWED_CONTENT_TYPES and content_type != "application/octet-stream":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"不支持的文件类型: {orig_name}",
            )

        data = await upload.read()
        if len(data) == 0:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"文件 {orig_name} 为空")
        if len(data) > MAX_IMAGE_BYTES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"文件 {orig_name} 超过 20MB 限制",
            )

        saved_name = f"sub_{submission.id}_{uuid.uuid4().hex[:12]}{ext}"
        rel_path = f"{sub_dir}/{saved_name}"
        full_path = target_dir / saved_name
        full_path.write_bytes(data)

        img = SubmissionImage(
            submission_id=submission.id,
            file_path=rel_path,
            original_filename=orig_name,
            sort_order=next_sort,
            ocr_provider=ocr_provider.name,
            ocr_status="pending",
        )
        next_sort += 1
        db.add(img)
        db.flush()

        try:
            ocr_records, raw_payload = await ocr_provider.extract(full_path)
            img.ocr_status = "completed"
            img.ocr_raw_json = json.dumps(raw_payload, ensure_ascii=False)
            for item in ocr_records:
                snapshot = {
                    "staff_name": item.staff_name,
                    "staff_code": item.staff_code,
                    "workload": item.workload,
                    "unit": item.unit,
                }
                rec = WorkRecord(
                    submission_id=submission.id,
                    image_id=img.id,
                    row_index=next_row_idx,
                    staff_name=item.staff_name,
                    staff_code=item.staff_code,
                    workload=item.workload,
                    unit=item.unit,
                    note=item.note,
                    confidence=item.confidence,
                    is_verified=False,
                    is_manually_edited=False,
                    ocr_snapshot_json=json.dumps(snapshot, ensure_ascii=False),
                )
                next_row_idx += 1
                db.add(rec)
        except Exception as exc:  # noqa: BLE001
            img.ocr_status = "failed"
            img.ocr_raw_json = json.dumps({"error": str(exc)}, ensure_ascii=False)

    submission.updated_at = utc_now()
    db.commit()
    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(submission)


@router.delete("/submissions/{submission_id}/images/{image_id}", response_model=SubmissionDetail)
def delete_submission_image(
    submission_id: int,
    image_id: int,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _load_owned_submission(db, submission_id, current_user.id)
    if submission.status not in EDITABLE_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="仅草稿或已退回状态的单据允许删除原图",
        )
    target = next((img for img in submission.images if img.id == image_id), None)
    if target is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="原图不存在")

    file_rel = target.file_path
    # Explicitly remove associated records as well as the image
    for rec in list(submission.records):
        if rec.image_id == image_id:
            db.delete(rec)
    db.delete(target)
    submission.updated_at = utc_now()
    db.commit()

    # Best-effort file cleanup
    upload_root = settings.resolved_upload_dir
    full_path = (upload_root / file_rel).resolve()
    if full_path.is_relative_to(upload_root) and full_path.exists():
        try:
            full_path.unlink()
        except OSError:
            pass

    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(submission)


@router.get("/submissions/{submission_id}", response_model=SubmissionDetail)
def get_submission_detail(
    submission_id: int,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _load_owned_submission(db, submission_id, current_user.id)
    return serialize_submission_detail(submission)


@router.put("/submissions/{submission_id}", response_model=SubmissionDetail)
def update_submission(
    submission_id: int,
    payload: SubmissionUpdate,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _load_owned_submission(db, submission_id, current_user.id)
    if submission.status not in EDITABLE_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="仅草稿或已退回状态的单据允许修改",
        )

    if payload.work_date is not None:
        submission.work_date = payload.work_date
    if payload.remark is not None:
        submission.remark = payload.remark

    valid_image_ids = {img.id for img in submission.images}
    existing_map = {rec.id: rec for rec in submission.records}
    kept_ids: set[int] = set()

    for idx, item in enumerate(payload.records):
        image_id = item.image_id if item.image_id in valid_image_ids else None
        if item.id is not None and item.id in existing_map:
            rec = existing_map[item.id]
            kept_ids.add(rec.id)
            rec.row_index = idx
            rec.image_id = image_id
            rec.staff_name = item.staff_name or ""
            rec.staff_code = item.staff_code or ""
            rec.workload = item.workload
            rec.unit = item.unit if (item.unit or "").strip() else None
            rec.note = item.note if (item.note or "").strip() else None
            rec.is_verified = bool(item.is_verified)
            snap = parse_ocr_snapshot(rec.ocr_snapshot_json)
            rec.is_manually_edited = compute_is_manually_edited(
                staff_name=rec.staff_name,
                staff_code=rec.staff_code,
                workload=rec.workload,
                unit=rec.unit,
                ocr_snapshot=snap,
            )
            rec.updated_at = utc_now()
        else:
            rec = WorkRecord(
                submission_id=submission.id,
                image_id=image_id,
                row_index=idx,
                staff_name=item.staff_name or "",
                staff_code=item.staff_code or "",
                workload=item.workload,
                unit=item.unit if (item.unit or "").strip() else None,
                note=item.note if (item.note or "").strip() else None,
                confidence=None,
                is_verified=bool(item.is_verified),
                is_manually_edited=True,
                ocr_snapshot_json=None,
            )
            db.add(rec)

    for rec_id, rec in existing_map.items():
        if rec_id not in kept_ids:
            db.delete(rec)

    submission.updated_at = utc_now()
    db.commit()
    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(submission)


@router.post("/submissions/{submission_id}/submit", response_model=SubmissionDetail)
def submit_submission(
    submission_id: int,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _load_owned_submission(db, submission_id, current_user.id)
    if submission.status not in EDITABLE_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="仅草稿或已退回状态的单据允许提交",
        )

    validation = validate_submission(list(submission.images), list(submission.records))
    if not validation["can_submit"]:
        return JSONResponse(  # type: ignore[return-value]
            status_code=status.HTTP_400_BAD_REQUEST,
            content={
                "detail": "存在未通过的必填或格式校验项，请修正后再提交",
                "validation": validation,
            },
        )

    now = utc_now()
    submission.status = "pending_review"
    submission.submitted_at = now
    submission.reviewer_id = None
    submission.reviewed_at = None
    submission.review_comment = None
    submission.updated_at = now
    db.commit()

    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(submission)
