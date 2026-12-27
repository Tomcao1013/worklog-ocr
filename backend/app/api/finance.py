import hashlib
import json
import logging
import socket
import uuid
from contextlib import ExitStack
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Annotated, Literal

import jwt
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Body,
    Depends,
    File,
    HTTPException,
    Query,
    Request,
    UploadFile,
    status,
)
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import ColumnElement, delete, func, or_, select, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session, load_only, selectinload

from app.api import system
from app.api.admin import _lock_submission, _reserve_sqlite_writer
from app.api.auth import advance_user_guide_progress
from app.core.config import settings
from app.core.database import get_db
from app.core.deps import get_current_user, require_finance
from app.core.security import JWT_ALGORITHM
from app.models import (
    AppSetting,
    Employee,
    Submission,
    SubmissionCounter,
    SubmissionImage,
    SubmissionReviewEvent,
    User,
    WorkRecord,
    WorkRecordDailyCell,
    utc_now,
)
from app.schemas import (
    FinanceMonthSummary,
    FinanceSubmissionListItem,
    FinanceSubmissionListResponse,
    FinanceSummaryItem,
    FinanceSummaryOut,
    StatusCounts,
    SubmissionCreate,
    SubmissionDetail,
    SubmissionStatus,
    SubmissionUpdate,
    WorkRecordUpsert,
)
from app.schemas.schemas import ReprocessImageRequest, SubmissionSubmitRequest
from app.services.audit import log_audit
from app.services.exporter import build_csv_response, build_xlsx_response, is_reexport
from app.services.ocr.preprocess import preprocess_image
from app.services.ocr_pipeline import run_image_ocr_pipeline
from app.services.ocr_recovery import reset_image_for_reprocess
from app.services.reconcile.arithmetic_checks import compute_amount
from app.services.reconcile.price_arbiter import to_price_decimal
from app.services.serializers import (
    load_exported_at_map,
    ocr_original_amounts,
    serialize_record,
    serialize_submission_detail,
)
from app.services.settings_service import SettingsService
from app.services.validation import (
    compute_is_manually_edited,
    compute_overall_triage_summary,
    evaluate_submission_with_db,
    parse_json_dict,
    parse_json_list,
    parse_ocr_snapshot,
    validate_submission_with_db,
)

router = APIRouter(prefix="/finance", tags=["finance"])

IMAGE_EXTENSIONS = {
    "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
    "image/heic": ".heic", "image/heif": ".heif",
}
ALLOWED_EXTENSIONS = {".jpeg", *IMAGE_EXTENSIONS.values()}
EDITABLE_STATUSES = {"draft", "rejected"}


def _generate_submission_no(db: Session) -> str:
    date_key = datetime.now(UTC).strftime("%Y%m%d")
    stmt = (
        sqlite_insert(SubmissionCounter)
        .values(date_key=date_key, seq=1)
        .on_conflict_do_update(
            index_elements=[SubmissionCounter.date_key],
            set_={"seq": SubmissionCounter.seq + 1},
        )
        .returning(SubmissionCounter.seq)
    )
    seq = db.execute(stmt).scalar_one()
    return f"SUB-{date_key}-{seq:04d}"


def _load_owned_submission(db: Session, submission_id: int, user_id: int) -> Submission:
    stmt = (
        select(Submission)
        .options(
            selectinload(Submission.uploader),
            selectinload(Submission.reviewer),
            selectinload(Submission.images),
            selectinload(Submission.records).selectinload(WorkRecord.daily_cells),
            selectinload(Submission.review_events).selectinload(SubmissionReviewEvent.actor),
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


def _lock_editable_submission(db: Session, submission_id: int, user_id: int) -> Submission:
    return _check_editable(_lock_submission(db, submission_id), user_id)


def _check_editable(submission: Submission, user_id: int) -> Submission:
    if submission.uploader_id != user_id:
        raise HTTPException(status_code=403, detail="无权访问他人提交单")
    if submission.status not in EDITABLE_STATUSES:
        raise HTTPException(status_code=400, detail="仅草稿或已退回状态的单据允许修改")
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


def _sum_submission_amount(records: list[WorkRecord]) -> Decimal:
    return sum((r.amount for r in records if r.amount is not None), Decimal(0))


def _status_counts(db: Session, *filters: ColumnElement[bool]) -> StatusCounts:
    rows = db.execute(
        select(Submission.status, func.count(Submission.id))
        .where(*filters)
        .group_by(Submission.status)
    )
    counts = {st: cnt for st, cnt in rows}
    return StatusCounts(all=sum(counts.values()), **counts)


@router.get("/employees/lookup")
def list_active_employees(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[dict[str, str]]:
    if current_user.role not in ("finance", "admin"):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="仅财务人员或管理员可访问此接口")
    stmt = (
        select(Employee.emp_code, Employee.name, Employee.workshop)
        .where(Employee.is_active.is_(True))
        .order_by(Employee.emp_code)
    )
    return [dict(row) for row in db.execute(stmt).mappings()]


@router.get("/summary", response_model=FinanceSummaryOut)
def get_my_summary(
    month: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}$"),
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> FinanceSummaryOut:
    month = month or datetime.now().astimezone().strftime("%Y-%m")
    try:
        first = date.fromisoformat(f"{month}-01")
        next_month = date(first.year + first.month // 12, first.month % 12 + 1, 1)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="月份无效，请使用 YYYY-MM 格式") from exc

    owner = Submission.uploader_id == current_user.id
    counts = _status_counts(db, owner)

    def items(state: SubmissionStatus | None, *order_by: ColumnElement, limit: int = 5) -> list[FinanceSummaryItem]:
        stmt = select(Submission).where(owner)
        if state is not None:
            stmt = stmt.where(Submission.status == state)
        rows = db.scalars(
            stmt
            .options(
                selectinload(Submission.images).load_only(SubmissionImage.id),
                selectinload(Submission.records).load_only(WorkRecord.amount),
            )
            .order_by(*order_by)
            .limit(limit)
        )
        return [
            FinanceSummaryItem(
                id=sub.id,
                submission_no=sub.submission_no,
                work_date=sub.work_date,
                status=sub.status,
                remark=sub.remark or "",
                review_comment_summary=next(
                    (line.strip() for line in (sub.review_comment or "").splitlines() if line.strip()), None
                ),
                total_amount=float(_sum_submission_amount(sub.records)),
                image_count=len(sub.images),
                record_count=len(sub.records),
                review_comment=sub.review_comment,
                submitted_at=sub.submitted_at,
                reviewed_at=sub.reviewed_at,
                updated_at=sub.updated_at,
            )
            for sub in rows
        ]

    approved = db.scalars(
        select(Submission)
        .where(
            owner,
            Submission.status == "approved",
            Submission.work_date >= first,
            Submission.work_date < next_month,
        )
        .options(
            load_only(Submission.id),
            selectinload(Submission.records).load_only(WorkRecord.amount),
        )
    ).all()
    exported = load_exported_at_map(db, [sub.id for sub in approved])
    approved_amount = sum(_sum_submission_amount(sub.records) for sub in approved)
    return FinanceSummaryOut(
        rejected_count=counts.rejected,
        draft_count=counts.draft,
        pending_review_count=counts.pending_review,
        rejected=items("rejected", Submission.reviewed_at.desc(), Submission.id.desc()),
        drafts=items("draft", Submission.updated_at.desc(), Submission.id.desc()),
        pending=items("pending_review", Submission.submitted_at.asc(), Submission.id.asc()),
        recent=(
            items(None, Submission.updated_at.desc(), Submission.id.desc(), limit=3)
            if counts.rejected == counts.draft == counts.pending_review == 0 else []
        ),
        month=FinanceMonthSummary(
            month=month,
            approved_count=len(approved),
            approved_amount=float(approved_amount),
            unexported_count=len(approved) - len(exported),
        ),
    )


@router.get("/submissions", response_model=FinanceSubmissionListResponse)
def list_my_submissions(
    status_filter: SubmissionStatus | None = Query(default=None, alias="status"),
    keyword: str | None = Query(default=None),
    date_from: date | None = Query(default=None),
    date_to: date | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> FinanceSubmissionListResponse:
    filter_clauses = [Submission.uploader_id == current_user.id]
    if keyword and keyword.strip():
        like = f"%{keyword.strip()}%"
        filter_clauses.append(
            or_(
                Submission.submission_no.ilike(like), Submission.remark.ilike(like),
                Submission.records.any(or_(
                    WorkRecord.staff_code.ilike(like), WorkRecord.staff_name.ilike(like),
                    WorkRecord.product_spec.ilike(like),
                )),
                Submission.images.any(or_(
                    SubmissionImage.sheet_no.ilike(like), SubmissionImage.product_name_raw.ilike(like),
                    SubmissionImage.normalized_product.ilike(like),
                )),
            )
        )
    if date_from is not None:
        filter_clauses.append(Submission.work_date >= date_from)
    if date_to is not None:
        filter_clauses.append(Submission.work_date <= date_to)

    status_counts = _status_counts(db, *filter_clauses)

    base_stmt = select(Submission).where(*filter_clauses)
    if status_filter is not None:
        base_stmt = base_stmt.where(Submission.status == status_filter)

    total = db.scalar(select(func.count()).select_from(base_stmt.subquery())) or 0
    rows = db.scalars(
        base_stmt.options(
            selectinload(Submission.reviewer),
            selectinload(Submission.images),
            selectinload(Submission.records),
        )
        .order_by(Submission.updated_at.desc(), Submission.id.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()

    exported = load_exported_at_map(db, [sub.id for sub in rows])
    items = [
        FinanceSubmissionListItem(
            id=sub.id,
            first_image_id=sub.images[0].id if sub.images else None,
            first_image_rev=sub.images[0].image_rev if sub.images else None,
            submission_no=sub.submission_no,
            work_date=sub.work_date,
            remark=sub.remark or "",
            status=sub.status,  # type: ignore[arg-type]
            version=sub.version,
            reviewer_name=sub.reviewer.display_name if sub.reviewer else None,
            review_comment=sub.review_comment,
            submitted_at=sub.submitted_at,
            reviewed_at=sub.reviewed_at,
            exported_at=exported.get(sub.id),
            created_at=sub.created_at,
            updated_at=sub.updated_at,
            image_count=len(sub.images),
            record_count=len(sub.records),
            manually_edited_count=sum(1 for r in sub.records if r.is_manually_edited),
            verified_count=sum(1 for r in sub.records if r.is_verified),
            total_amount=float(_sum_submission_amount(sub.records)),
            sheet_count=sum(1 for img in sub.images if img.sheet_no),
            triage_summary=compute_overall_triage_summary(list(sub.images)),
            ocr_failed_count=sum(1 for img in sub.images if img.ocr_status == "failed"),
            ocr_processing_count=sum(
                1 for img in sub.images if img.ocr_status in ("pending", "processing")
            ),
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
    return serialize_submission_detail(db, submission, finance_id=current_user.id)


@router.delete("/submissions/{submission_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_empty_draft(
    submission_id: int,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> None:
    # A single conditional write checks all predicates under SQLite's write lock.
    removed = db.scalar(
        delete(Submission)
        .where(
            Submission.id == submission_id,
            Submission.uploader_id == current_user.id,
            Submission.status == "draft",
            ~Submission.images.any(),
            ~Submission.records.any(),
        )
        .returning(Submission.id)
    )
    if removed is None:
        raise HTTPException(status_code=400, detail="仅允许删除本人无原图且无明细的空草稿")
    db.commit()


class MobileUploadRequest(BaseModel):
    work_date: date
    submission_id: int | None = Field(default=None, gt=0, le=2**63 - 1, strict=True)


def _mobile_key() -> str:
    # 普通登录解码器不检查 purpose，不能共用签名密钥。
    return hashlib.sha256(f"{settings.SECRET_KEY}:mobile_upload_v1".encode()).hexdigest()


def _mobile_url(request: Request, token: str) -> str:
    url = request.url.replace(path="/m/upload", query="", fragment=f"token={token}")
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("8.8.8.8", 80))
            ip = sock.getsockname()[0]
            if not ip.startswith("127.") and ip != "0.0.0.0":
                url = url.replace(hostname=ip)
    except OSError:
        try:
            for *_, address in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
                ip = address[0]
                if not ip.startswith("127.") and ip != "0.0.0.0":
                    url = url.replace(hostname=ip)
                    break
        except OSError:
            pass  # 无可用网卡时保留请求 Host。
    return str(url)


class MobileUploadContext(MobileUploadRequest):
    sub_epoch: int = Field(strict=True, ge=0)
    submission_no: str | None = Field(min_length=1, strict=True)


def _check_mobile_binding(sub: Submission, context: MobileUploadContext) -> None:
    if (
        sub.work_date != context.work_date
        or sub.mobile_upload_epoch != context.sub_epoch
        or (context.submission_id is not None and sub.submission_no != context.submission_no)
    ):
        raise HTTPException(401, "扫码上传凭证无效或已过期")


def _mobile_submission(
    db: Session, context: MobileUploadContext, session_no: str, user_id: int,
) -> Submission | None:
    if context.submission_id is None:
        sub = db.scalar(select(Submission).where(Submission.submission_no == session_no).execution_options(populate_existing=True))
        if sub is None:
            return None
    else:
        sub = db.get(Submission, context.submission_id, populate_existing=True)
        if sub is None:
            raise HTTPException(404, "提交单不存在")
    _check_mobile_binding(sub, context)
    return _check_editable(sub, user_id)


@router.post("/mobile-upload-token")
def issue_mobile_upload_token(
    payload: MobileUploadRequest,
    request: Request,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
):
    sub = None
    if payload.submission_id is not None:
        sub = db.get(Submission, payload.submission_id)
        if sub is None:
            raise HTTPException(404, "提交单不存在")
        _check_editable(sub, current_user.id)
        if sub.work_date != payload.work_date:
            raise HTTPException(400, "记账日期与目标提交单不一致")
    expires = datetime.now(UTC).replace(microsecond=0) + timedelta(minutes=30)
    token = jwt.encode(
        {
            "purpose": "mobile_upload", "sub": str(current_user.id),
            "tv": current_user.token_version, "work_date": payload.work_date.isoformat(),
            "submission_id": payload.submission_id, "exp": expires,
            "sub_epoch": int(sub.mobile_upload_epoch) if sub else 0,
            "submission_no": sub.submission_no if sub else None,
        },
        _mobile_key(), algorithm=JWT_ALGORITHM,
        # 同一秒签发的两张二维码也应对应独立会话。
        headers={"nonce": uuid.uuid4().hex},
    )
    return {
        "token": token, "upload_url": _mobile_url(request, token),
        "expires_at": expires, "submission_id": payload.submission_id,
    }


def _mobile_context(request: Request, db: Session):
    token = request.headers.get("X-Mobile-Upload-Token")
    invalid = HTTPException(401, "扫码上传凭证无效或已过期")
    if not token:
        raise invalid
    try:
        claims = jwt.decode(token, _mobile_key(), algorithms=[JWT_ALGORITHM], options={"require": ["exp"]})
        if claims["purpose"] != "mobile_upload" or type(claims["tv"]) is not int:
            raise invalid
        user_id = int(claims["sub"])
        context = MobileUploadContext(
            work_date=claims["work_date"], submission_id=claims["submission_id"],
            sub_epoch=claims["sub_epoch"], submission_no=claims["submission_no"],
        )
        if (context.submission_id is None) != (context.submission_no is None):
            raise invalid
        expires = datetime.fromtimestamp(claims["exp"], UTC)
    except (jwt.PyJWTError, KeyError, ValueError, TypeError, OverflowError, OSError) as exc:
        raise invalid from exc
    if not 0 < user_id < 2**63:
        raise invalid
    user = db.get(User, user_id, populate_existing=True)
    if not user or not user.is_active or user.role != "finance" or user.token_version != claims["tv"]:
        raise invalid
    # 用已签名的头和载荷定位会话，不存令牌，也不复用同日其他草稿。
    session_no = "MOB-" + hashlib.sha256(token.rsplit(".", 1)[0].encode()).hexdigest()[:28]
    sub = _mobile_submission(db, context, session_no, user_id)
    return user_id, context, expires, session_no, sub


mobile_router = APIRouter(prefix="/finance/mobile-upload", tags=["finance"])


@mobile_router.get("/info")
def mobile_upload_info(request: Request, db: Session = Depends(get_db)):
    _, context, expires, _, sub = _mobile_context(request, db)
    return {
        "work_date": context.work_date, "submission_id": sub.id if sub else None,
        "submission_no": sub.submission_no if sub else None, "expires_at": expires,
        "max_image_bytes": SettingsService.get_effective(db).upload_max_image_bytes,
        "uploaded_count": len(sub.images) if sub else 0,
        "submission_version": sub.version if sub else 0,
        "latest_image_id": max((img.id for img in sub.images), default=0) if sub else 0,
    }


@mobile_router.post("/images")
async def mobile_upload_images(
    request: Request,
    background_tasks: BackgroundTasks,
    files: list[UploadFile] = File(...),
    db: Session = Depends(get_db),
):
    state = getattr(request.app.state, "system", None)
    if state and state.draining:
        raise HTTPException(503, "系统正在准备停服维护，暂停新上传和重新识别")
    _, context, _, _, _ = _mobile_context(request, db)
    with ExitStack() as cleanup:
        images = await _store_images(db, context.submission_id, files, cleanup)
        # 预处理结束后再占用写锁，串行化同一二维码的首次上传。
        _reserve_sqlite_writer(db)
        user_id, context, _, session_no, sub = _mobile_context(request, db)
        if sub is None:
            sub = Submission(submission_no=session_no, uploader_id=user_id, work_date=context.work_date)
            db.add(sub)
            db.flush()
        else:
            sub = _lock_editable_submission(db, sub.id, user_id)
            _check_mobile_binding(sub, context)
        sub.version += 1
        result = {
            "submission_id": sub.id, "submission_no": sub.submission_no,
            "uploaded_count": len(sub.images) + len(images),
        }
        _append_images(db, sub, images)
        result["images"] = [
            {"id": img.id, "original_filename": img.original_filename, "ocr_status": img.ocr_status}
            for img in images
        ]
        _commit_images(db, images, background_tasks, cleanup)
    return result


# main 为整个 finance.router 强制登录；借用仅挂载 /api 的入口，保留完整财务路径。
system.router.routes.extend(mobile_router.routes)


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

    with ExitStack() as cleanup:
        images = await _store_images(db, submission_id, files, cleanup)
        submission = _lock_editable_submission(db, submission_id, current_user.id)
        _append_images(db, submission, images)
        _commit_images(db, images, background_tasks, cleanup)

    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(db, submission, finance_id=current_user.id)


def _append_images(db: Session, submission: Submission, images: list[SubmissionImage]) -> None:
    # SQLite can reuse a deleted maximum ROWID; allocate under the existing writer lock.
    deleted = db.get(AppSetting, "max_deleted_image_id")
    if deleted is not None:
        last_id = max(int(deleted.value_json), db.scalar(select(func.max(SubmissionImage.id))) or 0)
        for offset, img in enumerate(images, 1):
            img.id = last_id + offset
    next_sort = max((img.sort_order for img in submission.images), default=-1) + 1
    for index, img in enumerate(images, next_sort):
        img.submission_id = submission.id
        img.sort_order = index
    db.add_all(images)
    submission.updated_at = utc_now()
    db.flush()
    advance_user_guide_progress(db, submission.uploader_id, "finance", "uploaded")


def _commit_images(
    db: Session, images: list[SubmissionImage], background_tasks: BackgroundTasks, cleanup: ExitStack,
) -> None:
    jobs = [(img.id, img.ocr_generation) for img in images]
    db.commit()
    cleanup.pop_all()
    for img_id, generation in jobs:
        background_tasks.add_task(run_image_ocr_pipeline, img_id, expected_generation=generation)


async def _store_images(
    db: Session, submission_id: int | None, files: list[UploadFile], cleanup: ExitStack
) -> list[SubmissionImage]:
    eff = SettingsService.get_effective(db)
    upload_root = settings.resolved_upload_dir
    sub_dir = datetime.now().strftime("%Y/%m")
    target_dir = upload_root / sub_dir
    target_dir.mkdir(parents=True, exist_ok=True)

    images = []

    for upload in files:
        orig_name = Path(upload.filename or "image.png").name
        ext = Path(orig_name).suffix.lower()
        content_type = (upload.content_type or "").lower()
        if ext not in ALLOWED_EXTENSIONS:
            ext = IMAGE_EXTENSIONS.get(content_type, "")
            if not ext:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"不支持的文件格式: {orig_name}，仅支持 JPG / PNG / WEBP / HEIC / HEIF",
                )
        if (
            content_type
            and content_type not in IMAGE_EXTENSIONS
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
        if len(data) > eff.upload_max_image_bytes:
            max_mb = eff.upload_max_image_bytes / (1024 * 1024)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"文件 {orig_name} 超过 {max_mb:.1f}MB 限制",
            )

        uid = uuid.uuid4().hex[:12]
        prefix = f"sub_{submission_id or 'mobile'}_{uid}"
        orig_saved_name = f"{prefix}_orig{ext}"
        proc_saved_name = f"{prefix}_proc.jpg"
        orig_rel_path = f"{sub_dir}/{orig_saved_name}"
        proc_rel_path = f"{sub_dir}/{proc_saved_name}"
        orig_full_path = target_dir / orig_saved_name
        proc_full_path = target_dir / proc_saved_name
        cleanup.callback(_unlink_safe, orig_rel_path)
        cleanup.callback(_unlink_safe, proc_rel_path)
        orig_full_path.write_bytes(data)

        try:
            preprocess_res = preprocess_image(
                orig_full_path,
                proc_full_path,
                max_edge=eff.ocr_image_max_edge,
                low_res_short_edge=eff.low_res_short_edge,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=f"图片 {orig_name} 预处理失败：{exc}") from exc
        except Exception as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"图片 {orig_name} 无法读取或已损坏：{exc}",
            ) from exc

        img = SubmissionImage(
            orig_file_path=orig_rel_path,
            proc_file_path=proc_rel_path,
            original_filename=orig_name,
            preprocess_meta_json=json.dumps(preprocess_res.model_dump(), ensure_ascii=False),
            ocr_provider=eff.ocr_provider,
            ocr_status="pending",
            triage_status="yellow",
        )
        images.append(img)
    return images


@router.post(
    "/submissions/{submission_id}/images/{image_id}/switch-to-manual",
    response_model=SubmissionDetail,
)
def switch_to_manual(
    submission_id: int,
    image_id: int,
    request: Request,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _lock_editable_submission(db, submission_id, current_user.id)
    target = next((img for img in submission.images if img.id == image_id), None)
    if target is None:
        raise HTTPException(404, "原图不存在")
    if target.ocr_status in ("pending", "processing"):
        raise HTTPException(409, "图片正在识别中，请稍后重试")
    if target.ocr_status != "failed":
        raise HTTPException(409, "仅识别失败的图片可切换为手工补录")

    target.ocr_status = "manual"
    submission.version += 1
    submission.updated_at = utc_now()
    log_audit(
        db,
        actor_id=current_user.id,
        action="image.switch_to_manual",
        resource_type="submission_image",
        resource_id=image_id,
        summary=f"提交单 {submission.submission_no} 图片切换为手工补录",
        diff={"submission_id": submission_id, "from": "failed", "to": "manual"},
        request=request,
    )
    return _commit_submission_detail(db, submission_id, current_user.id)


@router.post(
    "/submissions/{submission_id}/images/{image_id}/reprocess",
    response_model=SubmissionDetail,
)
def reprocess_submission_image(
    submission_id: int,
    image_id: int,
    background_tasks: BackgroundTasks,
    payload: Annotated[ReprocessImageRequest | None, Body()] = None,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _lock_editable_submission(db, submission_id, current_user.id)
    if payload is None or payload.version is None:
        raise HTTPException(400, "重新识别必须提供当前单据版本号，请刷新后重试")
    if payload.version != submission.version:
        raise HTTPException(409, "单据已被其他窗口修改，请刷新核对后再重新识别")
    angle = payload.extra_rotate_cw
    target = db.scalar(
        update(SubmissionImage)
        .where(SubmissionImage.id == image_id, SubmissionImage.submission_id == submission_id)
        .values(ocr_generation=func.coalesce(SubmissionImage.ocr_generation, 1) + 1)
        .returning(SubmissionImage)
        .execution_options(populate_existing=True)
    )
    if target is None:
        raise HTTPException(status_code=404, detail="原图不存在")
    generation = target.ocr_generation
    reset_image_for_reprocess(target)
    target.ocr_raw_json = None
    submission.version += 1
    submission.updated_at = utc_now()
    with ExitStack() as cleanup:
        if angle is not None:
            previous = parse_json_dict(target.preprocess_meta_json) or {}
            # 旧版自动纠偏只在预处理结果中记录 applied_extra_rotate_cw。
            prev_rot = int(previous.get("total_rotate_cw", previous.get(
                "auto_rotated_cw", previous.get("applied_extra_rotate_cw", 0)
            )) or 0) % 360
            target_rot = 0 if angle == 0 and payload.reset_rotation else (prev_rot + angle) % 360
            root = settings.resolved_upload_dir
            orig = (root / target.orig_file_path).resolve()
            thumbs = (root / "thumbs").resolve()
            if not orig.is_relative_to(root) or not orig.is_file() or not thumbs.is_relative_to(root):
                raise HTTPException(404, "图片文件不存在")
            old_proc = target.proc_file_path
            target.image_rev += 1
            suffix = f"{image_id}_r{target.image_rev}_{uuid.uuid4().hex[:12]}"
            proc = orig.with_name(f"sub_{submission_id}_{suffix}_proc.jpg")
            thumb = thumbs / f".{suffix}.jpg"
            cleanup.callback(proc.unlink, missing_ok=True)
            cleanup.callback(thumb.unlink, missing_ok=True)
            eff = SettingsService.get_effective(db)
            try:
                meta = preprocess_image(
                    orig, proc, max_edge=eff.ocr_image_max_edge, extra_rotate_cw=target_rot,
                    low_res_short_edge=eff.low_res_short_edge, thumb_path=thumb,
                )
            except (ValueError, OSError) as exc:
                raise HTTPException(400, "图片旋转预处理失败，请检查原图") from exc
            target.proc_file_path = proc.relative_to(root).as_posix()
            target.preprocess_meta_json = json.dumps({**meta.model_dump(), "total_rotate_cw": target_rot})
        result = _commit_submission_detail(db, submission_id, current_user.id)
        cleanup.pop_all()

    if angle is not None:
        if (root / old_proc).resolve() != orig:
            _unlink_safe(old_proc)
        try:
            thumb.replace(thumbs / f"{image_id}.jpg")
        except OSError:
            # 缓存可由文件接口重建，不能中断已提交的 OCR 任务。
            logging.getLogger(__name__).exception("无法发布图片 %s 的缩略图", image_id)
            _unlink_safe(thumb.relative_to(root).as_posix())
    background_tasks.add_task(run_image_ocr_pipeline, image_id, expected_generation=generation)
    return result


@router.delete("/submissions/{submission_id}/images/{image_id}", response_model=SubmissionDetail)
def delete_submission_image(
    submission_id: int,
    image_id: int,
    version: int | None = Query(default=None),
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _lock_editable_submission(db, submission_id, current_user.id)
    if version is None:
        raise HTTPException(400, "删除原图必须提供当前单据版本号，请刷新后重试")
    if version != submission.version:
        raise HTTPException(409, "单据已被其他窗口修改，请刷新核对后再删除原图")
    target = next((img for img in submission.images if img.id == image_id), None)
    if target is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="原图不存在")

    orig_rel = target.orig_file_path
    proc_rel = target.proc_file_path
    for rec in list(submission.records):
        if rec.image_id == image_id:
            db.delete(rec)
    db.flush()  # Delete loaded rows before the image's FK cascade runs.
    deleted = db.get(AppSetting, "max_deleted_image_id")
    if deleted is None:
        db.add(AppSetting(key="max_deleted_image_id", value_json=str(image_id)))
    elif image_id > int(deleted.value_json):
        deleted.value_json = str(image_id)
    db.delete(target)
    submission.version += 1
    submission.updated_at = utc_now()
    db.commit()

    _unlink_safe(orig_rel)
    _unlink_safe(proc_rel)

    submission = _load_owned_submission(db, submission.id, current_user.id)
    return serialize_submission_detail(db, submission, finance_id=current_user.id)


@router.get("/submissions/{submission_id}", response_model=SubmissionDetail)
def get_submission_detail(
    submission_id: int,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _load_owned_submission(db, submission_id, current_user.id)
    return serialize_submission_detail(db, submission, finance_id=current_user.id)


@router.put("/submissions/{submission_id}", response_model=SubmissionDetail)
def update_submission(
    submission_id: int,
    payload: SubmissionUpdate,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _lock_editable_submission(db, submission_id, current_user.id)
    if payload.version is None:
        raise HTTPException(status_code=400, detail="保存必须提供当前单据版本号，请刷新后重试")

    image_map = {img.id: img for img in submission.images}
    existing_map = {rec.id: rec for rec in submission.records}
    for item in payload.records:
        if item.id is not None and item.id > 0 and item.id not in existing_map:
            raise HTTPException(status_code=409, detail="部分明细已被删除或更新，请刷新后重试")

    # Reserve the version before editing rows so an intervening OCR commit cannot be lost.
    if payload.version != submission.version or db.scalar(
        update(Submission)
        .where(
            Submission.id == submission_id,
            Submission.version == submission.version,
            Submission.status.in_(EDITABLE_STATUSES),
        )
        .values(version=Submission.version + 1)
        .returning(Submission.id)
    ) is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="该提交单已被其他窗口修改，请刷新后重试",
        )

    active_ocr_image_ids = {
        img.id for img in submission.images if img.ocr_status in ("pending", "processing")
    }
    ocr_conflict = "部分原图正在识别中，暂不可编辑其明细，请稍后刷新"
    deleted_ids = set(payload.deleted_record_ids or []) & existing_map.keys()
    if any(existing_map[rid].image_id in active_ocr_image_ids for rid in deleted_ids):
        raise HTTPException(status_code=409, detail=ocr_conflict)

    if deleted_ids:
        # 旧库图片只能在删除明细前从完整快照还原基线。
        for image_id, amount in ocr_original_amounts(submission).items():
            if image_map[image_id].ocr_original_amount is None:
                image_map[image_id].ocr_original_amount = amount

    eff = SettingsService.get_effective(db)
    if payload.work_date is not None:
        submission.work_date = payload.work_date
    if payload.remark is not None:
        submission.remark = payload.remark

    if payload.images is not None:
        for img_upd in payload.images:
            img = image_map.get(img_upd.id)
            if img is None:
                continue
            sheet_no = img.sheet_no if img_upd.sheet_no is None else img_upd.sheet_no.strip() or None
            product = img.normalized_product if img_upd.normalized_product is None else img_upd.normalized_product.strip() or None
            price = to_price_decimal(img_upd.main_unit_price)
            flags = set(img_upd.resolved_sheet_flags)
            if img.id in active_ocr_image_ids:
                if (
                    sheet_no != img.sheet_no or product != img.normalized_product
                    or price != img.main_unit_price
                    or flags != set(parse_json_list(img.resolved_sheet_flags_json))
                ):
                    raise HTTPException(status_code=409, detail=ocr_conflict)
                continue
            img.sheet_no = sheet_no
            img.normalized_product = product
            img.main_unit_price = price
            img.resolved_sheet_flags_json = json.dumps(sorted(flags), ensure_ascii=False)

    active_employees = {
        e.emp_code: e
        for e in db.scalars(select(Employee).where(Employee.is_active.is_(True))).all()
    }

    for idx, item in enumerate(payload.records):
        image_id = item.image_id
        existing_rec = existing_map.get(item.id) if item.id is not None else None
        if image_id in active_ocr_image_ids or (
            existing_rec is not None and existing_rec.image_id in active_ocr_image_ids
        ):
            if existing_rec is None or existing_rec.image_id != image_id:
                raise HTTPException(status_code=409, detail=ocr_conflict)
            # Compare the editable API fields, not derived values or the batch-wide row order.
            current = WorkRecordUpsert.model_validate(serialize_record(existing_rec).model_dump())
            current.row_index = item.row_index
            if item.daily_cells is None:
                current.daily_cells = None
            if item != current:
                raise HTTPException(status_code=409, detail=ocr_conflict)
            continue
        if (
            existing_rec is not None
            and existing_rec.ocr_snapshot_json is not None
            and existing_rec.image_id is not None
            and image_id != existing_rec.image_id
        ):
            raise HTTPException(status_code=400, detail="OCR 识别记录不可变更或解除来源原图关联")
        if image_id is not None and image_id not in image_map:
            raise HTTPException(status_code=409, detail="关联原图已被删除，请刷新后重试")
        staff_code = (item.staff_code or "").strip()
        staff_name = (item.staff_name or "").strip()
        workshop = (item.workshop or "").strip()
        if staff_code in active_employees:
            emp = active_employees[staff_code]
            code_changed = existing_rec is not None and existing_rec.staff_code != staff_code
            user_kept_old_name = existing_rec is not None and staff_name == (existing_rec.staff_name or "")
            if not staff_name or (code_changed and user_kept_old_name):
                staff_name = emp.name
            if not workshop or code_changed:
                workshop = emp.workshop or ""


        unit_price = to_price_decimal(item.unit_price)
        amount = compute_amount(item.quantity, unit_price)
        unit = (item.unit or "").strip() or eff.ocr_default_unit
        note = item.note.strip() if item.note and item.note.strip() else None
        resolved_flags = sorted(set(item.resolved_flags))

        if item.id is not None and item.id in existing_map:
            rec = existing_map[item.id]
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

    if payload.deleted_record_ids is None and existing_map.keys() - {item.id for item in payload.records}:
        raise HTTPException(status_code=400, detail="删除记录必须显式提供 deleted_record_ids，请刷新页面后重试")

    for rec_id in deleted_ids:
        db.delete(existing_map[rec_id])

    submission.updated_at = utc_now()
    db.flush()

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
    return _commit_submission_detail(db, submission_id, current_user.id)


def _commit_submission_detail(db: Session, submission_id: int, user_id: int) -> SubmissionDetail:
    # 在提交释锁前固定响应，避免读到其他窗口后续写入的版本。
    db.flush()
    submission = _load_owned_submission(db, submission_id, user_id)
    result = serialize_submission_detail(db, submission, finance_id=user_id)
    db.commit()
    return result


@router.post("/submissions/{submission_id}/submit", response_model=SubmissionDetail)
def submit_submission(
    submission_id: int,
    payload: Annotated[SubmissionSubmitRequest | None, Body()] = None,
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    submission = _lock_editable_submission(db, submission_id, current_user.id)
    if payload is None or payload.version is None:
        raise HTTPException(status_code=400, detail="提交审核必须提供当前单据版本号，请刷新后重试")
    if submission.version != payload.version:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="单据已被其他窗口修改，请刷新核对后再提交",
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

    old_status = submission.status
    now = utc_now()
    submission.status = "pending_review"
    submission.submitted_at = now
    submission.reviewer_id = None
    submission.reviewed_at = None
    submission.review_comment = None
    submission.version += 1
    submission.mobile_upload_epoch += 1
    submission.updated_at = now
    db.add(
        SubmissionReviewEvent(
            submission_id=submission.id,
            action="submit",
            from_status=old_status,
            to_status="pending_review",
            actor_id=current_user.id,
            comment=None,
        )
    )
    advance_user_guide_progress(db, current_user.id, "finance", "completed")
    return _commit_submission_detail(db, submission_id, current_user.id)


@router.get("/submissions/{submission_id}/export")
def export_my_submission(
    submission_id: int,
    request: Request,
    fmt: Literal["xlsx", "csv"] | None = Query(default=None, alias="format"),
    confirm_mock: bool = Query(default=False),
    current_user: User = Depends(require_finance),
    db: Session = Depends(get_db),
) -> StreamingResponse:
    submission = _lock_submission(db, submission_id)
    if submission.uploader_id != current_user.id:
        raise HTTPException(status_code=403, detail="无权访问他人提交单")
    if submission.status != "approved":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="仅已通过审核的提交单支持导出",
        )

    eff = SettingsService.get_effective(db)
    export_fmt = fmt or eff.export_default_format
    build = build_csv_response if export_fmt == "csv" else build_xlsx_response
    response = build(
        [submission], is_mock_mode=eff.ocr_provider == "mock", confirm_mock=confirm_mock,
        reexport=is_reexport(db, [submission]),
    )
    submission.export_stale = False
    log_audit(
        db,
        actor_id=current_user.id,
        action="export.submission",
        resource_type="submission",
        resource_id=submission.id,
        summary=f"财务导出已通过工资单 {submission.submission_no}",
        diff={"format": export_fmt},
        request=request,
    )
    db.commit()
    return response
