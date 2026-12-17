import csv
import io
from datetime import UTC, date, datetime
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, selectinload

from app.core.config import settings
from app.core.database import get_db
from app.core.deps import require_admin
from app.core.security import hash_password
from app.models import Submission, User, WorkRecord, utc_now
from app.schemas import (
    AdminStats,
    AdminSubmissionListItem,
    AdminSubmissionListResponse,
    ReviewRequest,
    SubmissionDetail,
    UserCreate,
    UserOut,
    UserUpdate,
)
from app.services.serializers import serialize_submission_detail
from app.services.validation import parse_ocr_snapshot

router = APIRouter(prefix="/admin", tags=["admin"])

STATUS_LABELS = {
    "draft": "草稿",
    "pending_review": "待复核",
    "approved": "已通过",
    "rejected": "已退回",
}

CSV_HEADERS = [
    "提交单号",
    "工作日期",
    "上传人",
    "提交状态",
    "提交时间",
    "审核人",
    "审核时间",
    "来源图片",
    "序号",
    "工作人员姓名",
    "工作人员编号",
    "当天工作量",
    "单位",
    "单行备注",
    "OCR置信度",
    "财务已核对",
    "人工修改",
    "OCR原始值",
]


def _safe_csv_text(value: object) -> str:
    if value is None:
        return ""
    text = str(value)
    if text and text[0] in ("=", "+", "-", "@", "\t", "\r"):
        return f"'{text}"
    return text


def _format_dt(dt: datetime | None) -> str:
    if dt is None:
        return ""
    if dt.tzinfo is not None:
        dt = dt.astimezone()
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def _build_admin_filter_stmt(
    status_filter: str | None,
    uploader_id: int | None,
    date_from: date | None,
    date_to: date | None,
    keyword: str | None,
):
    stmt = select(Submission).where(Submission.status != "draft")
    if status_filter and status_filter != "all":
        stmt = stmt.where(Submission.status == status_filter)
    if uploader_id is not None:
        stmt = stmt.where(Submission.uploader_id == uploader_id)
    if date_from is not None:
        stmt = stmt.where(Submission.work_date >= date_from)
    if date_to is not None:
        stmt = stmt.where(Submission.work_date <= date_to)
    if keyword and keyword.strip():
        kw = f"%{keyword.strip()}%"
        uploader_match = select(User.id).where(
            or_(User.display_name.ilike(kw), User.username.ilike(kw))
        )
        record_match = select(WorkRecord.submission_id).where(
            or_(WorkRecord.staff_name.ilike(kw), WorkRecord.staff_code.ilike(kw))
        )
        stmt = stmt.where(
            or_(
                Submission.submission_no.ilike(kw),
                Submission.remark.ilike(kw),
                Submission.uploader_id.in_(uploader_match),
                Submission.id.in_(record_match),
            )
        )
    return stmt


def _build_csv_response(submissions: list[Submission], filename: str) -> StreamingResponse:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(CSV_HEADERS)

    for sub in submissions:
        img_name_map = {img.id: img.original_filename for img in sub.images}
        uploader_name = sub.uploader.display_name if sub.uploader else ""
        reviewer_name = sub.reviewer.display_name if sub.reviewer else ""
        for idx, rec in enumerate(sub.records, start=1):
            snap = parse_ocr_snapshot(rec.ocr_snapshot_json)
            if snap is None:
                edit_label = "手工新增"
                orig_text = ""
            elif rec.is_manually_edited:
                edit_label = "已修改"
                orig_text = (
                    f"{snap.get('staff_name', '')} / {snap.get('staff_code', '')} / "
                    f"{snap.get('workload', '')}{snap.get('unit') or ''}"
                )
            else:
                edit_label = "未修改"
                orig_text = ""

            writer.writerow(
                [
                    _safe_csv_text(sub.submission_no),
                    sub.work_date.isoformat(),
                    _safe_csv_text(uploader_name),
                    STATUS_LABELS.get(sub.status, sub.status),
                    _format_dt(sub.submitted_at),
                    _safe_csv_text(reviewer_name),
                    _format_dt(sub.reviewed_at),
                    _safe_csv_text(img_name_map.get(rec.image_id or -1, "")),
                    idx,
                    _safe_csv_text(rec.staff_name),
                    _safe_csv_text(rec.staff_code),
                    "" if rec.workload is None else f"{rec.workload:g}",
                    _safe_csv_text(rec.unit or ""),
                    _safe_csv_text(rec.note or ""),
                    "" if rec.confidence is None else f"{round(rec.confidence * 100)}%",
                    "是" if rec.is_verified else "否",
                    edit_label,
                    _safe_csv_text(orig_text),
                ]
            )

    content = ("\ufeff" + buf.getvalue()).encode("utf-8")
    encoded_name = quote(filename)
    return StreamingResponse(
        iter([content]),
        media_type="text/csv; charset=utf-8-sig",
        headers={
            "Content-Disposition": f"attachment; filename=\"{encoded_name}\"; filename*=UTF-8''{encoded_name}"
        },
    )


@router.get("/stats", response_model=AdminStats)
def get_admin_stats(
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> AdminStats:
    rows = db.execute(
        select(Submission.status, func.count(Submission.id))
        .where(Submission.status != "draft")
        .group_by(Submission.status)
    ).all()
    counts = {st: cnt for st, cnt in rows}

    # Count today's submitted (local date boundaries converted to UTC)
    local_now = datetime.now().astimezone()
    start_of_day = local_now.replace(hour=0, minute=0, second=0, microsecond=0).astimezone(UTC)
    today_submitted = (
        db.scalar(
            select(func.count(Submission.id)).where(
                Submission.status != "draft",
                Submission.submitted_at.is_not(None),
                Submission.submitted_at >= start_of_day,
            )
        )
        or 0
    )

    return AdminStats(
        pending_review=counts.get("pending_review", 0),
        today_submitted=today_submitted,
        approved=counts.get("approved", 0),
        rejected=counts.get("rejected", 0),
    )


@router.get("/submissions", response_model=AdminSubmissionListResponse)
def list_admin_submissions(
    status_filter: str | None = Query(default=None, alias="status"),
    uploader_id: int | None = Query(default=None),
    date_from: date | None = Query(default=None),
    date_to: date | None = Query(default=None),
    keyword: str | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> AdminSubmissionListResponse:
    base_stmt = _build_admin_filter_stmt(status_filter, uploader_id, date_from, date_to, keyword)
    total = db.scalar(select(func.count()).select_from(base_stmt.subquery())) or 0
    rows = db.scalars(
        base_stmt.options(
            selectinload(Submission.uploader),
            selectinload(Submission.images),
            selectinload(Submission.records),
        )
        .order_by(Submission.submitted_at.desc(), Submission.id.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()

    low_conf = settings.OCR_LOW_CONFIDENCE_THRESHOLD
    items = [
        AdminSubmissionListItem(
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
            uploader_id=sub.uploader_id,
            uploader_name=sub.uploader.display_name if sub.uploader else "",
            uploader_username=sub.uploader.username if sub.uploader else "",
            low_confidence_count=sum(
                1 for r in sub.records if r.confidence is not None and r.confidence < low_conf
            ),
        )
        for sub in rows
    ]
    return AdminSubmissionListResponse(items=items, total=total, page=page, page_size=page_size)


@router.get("/submissions/{submission_id}", response_model=SubmissionDetail)
def get_admin_submission_detail(
    submission_id: int,
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    sub = db.scalar(
        select(Submission)
        .options(
            selectinload(Submission.uploader),
            selectinload(Submission.reviewer),
            selectinload(Submission.images),
            selectinload(Submission.records),
        )
        .where(Submission.id == submission_id)
    )
    if sub is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="提交单不存在")
    return serialize_submission_detail(sub)


@router.post("/submissions/{submission_id}/review", response_model=SubmissionDetail)
def review_submission(
    submission_id: int,
    payload: ReviewRequest,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    sub = db.scalar(
        select(Submission)
        .options(
            selectinload(Submission.uploader),
            selectinload(Submission.reviewer),
            selectinload(Submission.images),
            selectinload(Submission.records),
        )
        .where(Submission.id == submission_id)
    )
    if sub is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="提交单不存在")
    if sub.status != "pending_review":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="当前状态不可执行复验操作")

    comment = (payload.review_comment or "").strip()
    if payload.action == "reject" and not comment:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="退回修改必须填写退回原因")

    now = utc_now()
    sub.status = "approved" if payload.action == "approve" else "rejected"
    sub.reviewer_id = admin.id
    sub.review_comment = comment or None
    sub.reviewed_at = now
    sub.updated_at = now
    db.commit()

    sub = db.scalar(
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
    assert sub is not None
    return serialize_submission_detail(sub)


@router.get("/submissions/{submission_id}/export")
def export_single_submission(
    submission_id: int,
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> StreamingResponse:
    sub = db.scalar(
        select(Submission)
        .options(
            selectinload(Submission.uploader),
            selectinload(Submission.reviewer),
            selectinload(Submission.images),
            selectinload(Submission.records),
        )
        .where(Submission.id == submission_id)
    )
    if sub is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="提交单不存在")
    return _build_csv_response([sub], f"{sub.submission_no}.csv")


@router.get("/export")
def export_filtered_submissions(
    status_filter: str | None = Query(default=None, alias="status"),
    uploader_id: int | None = Query(default=None),
    date_from: date | None = Query(default=None),
    date_to: date | None = Query(default=None),
    keyword: str | None = Query(default=None),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> StreamingResponse:
    base_stmt = _build_admin_filter_stmt(status_filter, uploader_id, date_from, date_to, keyword)
    subs = db.scalars(
        base_stmt.options(
            selectinload(Submission.uploader),
            selectinload(Submission.reviewer),
            selectinload(Submission.images),
            selectinload(Submission.records),
        ).order_by(Submission.submitted_at.desc(), Submission.id.desc())
    ).all()
    today_str = datetime.now().strftime("%Y%m%d_%H%M")
    return _build_csv_response(list(subs), f"worklog_export_{today_str}.csv")


@router.get("/users", response_model=list[UserOut])
def list_users(
    role: str | None = Query(default=None),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> list[UserOut]:
    stmt = select(User)
    if role in ("finance", "admin"):
        stmt = stmt.where(User.role == role)
    users = db.scalars(stmt.order_by(User.role.asc(), User.id.asc())).all()
    return [UserOut.model_validate(u) for u in users]


@router.post("/users", response_model=UserOut, status_code=status.HTTP_201_CREATED)
def create_user(
    payload: UserCreate,
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> UserOut:
    username = payload.username.strip()
    existing = db.scalar(select(User).where(User.username == username))
    if existing is not None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="该登录账号已存在")
    user = User(
        username=username,
        display_name=payload.display_name.strip(),
        password_hash=hash_password(payload.password),
        role=payload.role,
        is_active=True,
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return UserOut.model_validate(user)


@router.patch("/users/{user_id}", response_model=UserOut)
def update_user(
    user_id: int,
    payload: UserUpdate,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> UserOut:
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")
    if user.id == admin.id and payload.is_active is False:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能停用当前登录的管理员账号")

    if payload.display_name is not None:
        user.display_name = payload.display_name.strip()
    if payload.is_active is not None:
        user.is_active = payload.is_active
    if payload.password is not None:
        user.password_hash = hash_password(payload.password)

    db.commit()
    db.refresh(user)
    return UserOut.model_validate(user)
