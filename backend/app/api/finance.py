import json
import uuid
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    HTTPException,
    Query,
    UploadFile,
    status,
)
from fastapi.responses import JSONResponse
from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from app.core.config import settings
from app.core.database import get_db
from app.core.deps import require_finance
from app.models import (
    Employee,
    Submission,
    SubmissionImage,
    User,
    WorkRecord,
    WorkRecordDailyCell,
    utc_now,
)
from app.schemas import (
    FinanceSubmissionListResponse,
    StatusCounts,
    SubmissionCreate,
    SubmissionDetail,
    SubmissionListItem,
    SubmissionStatus,
    SubmissionUpdate,
)
from app.services.ocr.preprocess import preprocess_image
from app.services.ocr_pipeline import run_image_ocr_pipeline
from app.services.reconcile.arithmetic_checks import compute_amount
from app.services.reconcile.price_arbiter import to_price_decimal
from app.services.serializers import serialize_submission_detail
from app.services.validation import (
    compute_is_manually_edited,
    compute_overall_triage_summary,
    evaluate_submission_with_db,
    parse_ocr_snapshot,
    validate_submission_with_db,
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
            selectinload(Submission.records).selectinload(WorkRecord.daily_cells),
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


def _unlink_safe(rel_path: str | None) -> None:
    if not rel_path:
        return
    upload_root = settings.resolved_upload_dir
    full_path = (upload_root / rel_path).resolve()
    if full_path.is_relative_to(upload_root) and full_path.exists():
        try:
            full_path.unlink()
        except OSError:
            pass


def _sum_submission_amount(records: list[WorkRecord]) -> float:
    total = sum(
        (Decimal(str(r.amount)) for r in records if r.amount is not None),
        Decimal(0),
    )
    return float(total)


@router.get("/submissions", response_model=FinanceSubmissionListResponse)
def list_my_submissions(
    status_filter: SubmissionStatus | None = Query(default=None, alias="status"),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> FinanceSubmissionListResponse:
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
            total_amount=_sum_submission_amount(list(sub.records)),
            sheet_count=sum(1 for img in sub.images if img.sheet_no),
            triage_summary=compute_overall_triage_summary(list(sub.images)),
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
    return serialize_submission_detail(db, submission)


@router.post("/submissions/{submission_id}/images", response_model=SubmissionDetail)
async def upload_submission_images(
    submission_id: int,
    background_tasks: BackgroundTasks,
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
    created_image_ids: list[int] = []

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
        if (
            content_type
            and content_type not in ALLOWED_CONTENT_TYPES
            and content_type != "application/octet-stream"
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"不支持的文件类型: {orig_name}",
            )

        data = await upload.read()
        if len(data) == 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail=f"文件 {orig_name} 为空"
            )
        if len(data) > MAX_IMAGE_BYTES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"文件 {orig_name} 超过 20MB 限制",
            )

        uid = uuid.uuid4().hex[:12]
        orig_saved_name = f"sub_{submission.id}_{uid}_orig{ext}"
        proc_saved_name = f"sub_{submission.id}_{uid}_proc.jpg"
        orig_rel_path = f"{sub_dir}/{orig_saved_name}"
        proc_rel_path = f"{sub_dir}/{proc_saved_name}"
        orig_full_path = target_dir / orig_saved_name
        proc_full_path = target_dir / proc_saved_name
        orig_full_path.write_bytes(data)

        try:
            preprocess_res = preprocess_image(
                orig_full_path,
                proc_full_path,
                max_edge=settings.OCR_IMAGE_MAX_EDGE,
            )
        except Exception as exc:
            _unlink_safe(orig_rel_path)
            _unlink_safe(proc_rel_path)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"图片 {orig_name} 无法读取或已损坏：{exc}",
            ) from exc

        img = SubmissionImage(
            submission_id=submission.id,
            orig_file_path=orig_rel_path,
            proc_file_path=proc_rel_path,
            original_filename=orig_name,
            sort_order=next_sort,
            preprocess_meta_json=json.dumps(preprocess_res.model_dump(), ensure_ascii=False),
            ocr_provider=settings.OCR_PROVIDER,
            ocr_status="pending",
            triage_status="yellow",
        )
        next_sort += 1
        db.add(img)
        db.flush()
        created_image_ids.append(img.id)

    submission.updated_at = utc_now()
    db.commit()

    for img_id in created_image_ids:
        background_tasks.add_task(run_image_ocr_pipeline, img_id)

    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(db, submission)


@router.post(
    "/submissions/{submission_id}/images/{image_id}/reprocess",
    response_model=SubmissionDetail,
)
def reprocess_submission_image(
    submission_id: int,
    image_id: int,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _load_owned_submission(db, submission_id, current_user.id)
    if submission.status not in EDITABLE_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="仅草稿或已退回状态的单据允许重新识别",
        )
    target = next((img for img in submission.images if img.id == image_id), None)
    if target is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="原图不存在")

    target.ocr_status = "pending"
    target.triage_status = "yellow"
    target.ocr_raw_json = None
    target.sheet_flags_json = None
    target.resolved_sheet_flags_json = json.dumps([], ensure_ascii=False)
    submission.updated_at = utc_now()
    db.commit()

    background_tasks.add_task(run_image_ocr_pipeline, target.id)

    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(db, submission)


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

    orig_rel = target.orig_file_path
    proc_rel = target.proc_file_path
    for rec in list(submission.records):
        if rec.image_id == image_id:
            db.delete(rec)
    db.delete(target)
    submission.updated_at = utc_now()
    db.commit()

    _unlink_safe(orig_rel)
    _unlink_safe(proc_rel)

    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(db, submission)


@router.get("/submissions/{submission_id}", response_model=SubmissionDetail)
def get_submission_detail(
    submission_id: int,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _load_owned_submission(db, submission_id, current_user.id)
    return serialize_submission_detail(db, submission)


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

    image_map = {img.id: img for img in submission.images}
    if payload.images is not None:
        for img_upd in payload.images:
            img = image_map.get(img_upd.id)
            if img is None:
                continue
            if img_upd.sheet_no is not None:
                img.sheet_no = img_upd.sheet_no.strip() or None
            if img_upd.normalized_product is not None:
                img.normalized_product = img_upd.normalized_product.strip() or None
            img.main_unit_price = to_price_decimal(img_upd.main_unit_price)
            img.resolved_sheet_flags_json = json.dumps(
                sorted(set(img_upd.resolved_sheet_flags)), ensure_ascii=False
            )

    active_employees = {
        e.emp_code: e
        for e in db.scalars(select(Employee).where(Employee.is_active.is_(True))).all()
    }

    valid_image_ids = set(image_map.keys())
    existing_map = {rec.id: rec for rec in submission.records}
    kept_ids: set[int] = set()

    for idx, item in enumerate(payload.records):
        image_id = item.image_id if item.image_id in valid_image_ids else None
        staff_code = (item.staff_code or "").strip()
        staff_name = (item.staff_name or "").strip()
        workshop = (item.workshop or "").strip()
        if staff_code in active_employees:
            emp = active_employees[staff_code]
            if not staff_name:
                staff_name = emp.name
            if not workshop:
                workshop = emp.workshop or ""

        unit_price = to_price_decimal(item.unit_price)
        amount = compute_amount(item.quantity, unit_price)
        unit = (item.unit or "").strip() or settings.OCR_DEFAULT_UNIT
        note = item.note.strip() if item.note and item.note.strip() else None
        resolved_flags = sorted(set(item.resolved_flags))

        if item.id is not None and item.id in existing_map:
            rec = existing_map[item.id]
            kept_ids.add(rec.id)
            rec.row_index = idx
            rec.image_id = image_id
            rec.section = item.section
            rec.block_index = item.block_index
            rec.emp_label_raw = (item.emp_label_raw or "").strip() or staff_code
            rec.staff_code = staff_code
            rec.staff_name = staff_name
            rec.workshop = workshop
            rec.process_type = item.process_type
            rec.product_spec = (item.product_spec or "").strip()
            rec.quantity = item.quantity
            rec.quantity_source = item.quantity_source
            rec.unit = unit
            rec.unit_price = unit_price
            rec.amount = amount
            rec.note = note
            rec.is_verified = bool(item.is_verified)
            rec.resolved_flags_json = json.dumps(resolved_flags, ensure_ascii=False)

            if item.daily_cells is not None:
                rec.daily_cells.clear()
                db.flush()
                for cell in item.daily_cells:
                    rec.daily_cells.append(
                        WorkRecordDailyCell(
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
                rec.is_altered = bool(item.is_altered) or any(
                    c.is_altered for c in item.daily_cells
                )
            else:
                rec.is_altered = bool(item.is_altered) or any(
                    c.is_altered for c in (rec.daily_cells or [])
                )

            snap = parse_ocr_snapshot(rec.ocr_snapshot_json)
            rec.is_manually_edited = compute_is_manually_edited(
                staff_code=rec.staff_code,
                staff_name=rec.staff_name,
                process_type=rec.process_type,
                product_spec=rec.product_spec,
                quantity=rec.quantity,
                unit=rec.unit,
                unit_price=rec.unit_price,
                ocr_snapshot=snap,
            )
            rec.updated_at = utc_now()
        else:
            daily_inputs = item.daily_cells or []
            rec = WorkRecord(
                submission_id=submission.id,
                image_id=image_id,
                row_index=idx,
                section=item.section,
                block_index=item.block_index,
                emp_label_raw=(item.emp_label_raw or "").strip() or staff_code,
                staff_code=staff_code,
                staff_name=staff_name,
                workshop=workshop,
                process_type=item.process_type,
                product_spec=(item.product_spec or "").strip(),
                quantity=item.quantity,
                quantity_source=item.quantity_source,
                unit=unit,
                unit_price=unit_price,
                amount=amount,
                confidence=None,
                is_altered=bool(item.is_altered) or any(c.is_altered for c in daily_inputs),
                resolved_flags_json=json.dumps(resolved_flags, ensure_ascii=False),
                is_verified=bool(item.is_verified),
                is_manually_edited=True,
                ocr_snapshot_json=None,
                note=note,
            )
            db.add(rec)
            db.flush()
            for cell in daily_inputs:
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

    for rec_id, rec in existing_map.items():
        if rec_id not in kept_ids:
            db.delete(rec)

    db.flush()
    submission.updated_at = utc_now()
    db.commit()

    # Re-evaluate and persist refreshed triage statuses and flags.
    submission = _load_owned_submission(db, submission.id, current_user.id)
    validation, image_meta_map = evaluate_submission_with_db(db, submission)
    for img in submission.images:
        meta = image_meta_map.get(img.id)
        if meta is None:
            continue
        img.triage_status = meta["triage_status"]
        img.sheet_flags_json = json.dumps(meta["flags"], ensure_ascii=False)
        img.date_columns_json = json.dumps(meta["date_columns"], ensure_ascii=False)
    for rec in submission.records:
        rec_flags = validation["record_issues"].get(str(rec.id), [])
        rec.flags_json = json.dumps(rec_flags, ensure_ascii=False)
    db.commit()

    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(db, submission)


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

    validation = validate_submission_with_db(db, submission)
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
    return serialize_submission_detail(db, submission)
