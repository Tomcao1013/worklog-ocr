import json
from collections import Counter
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from math import ceil
from typing import Literal

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    HTTPException,
    Query,
    Request,
    status,
)
from fastapi.responses import StreamingResponse
from sqlalchemy import String, asc, cast, desc, func, or_, select
from sqlalchemy.orm import Session, selectinload

from app.api.auth import advance_user_guide_progress
from app.core.database import get_db
from app.core.deps import require_admin
from app.core.security import hash_password
from app.models import (
    AuditLog,
    OcrCall,
    Submission,
    SubmissionImage,
    SubmissionReviewEvent,
    User,
    WorkRecord,
    utc_now,
)
from app.schemas import (
    AdminStats,
    AdminSubmissionListItem,
    AdminSubmissionListResponse,
    AuditLogListResponse,
    AuditLogOut,
    MetricsOverviewOut,
    MetricsQualityOut,
    OcrErrorCount,
    OcrModelUsage,
    OcrUsageOut,
    ReopenRequest,
    ReviewerThroughput,
    ReviewRequest,
    StatusCounts,
    SubmissionDetail,
    SubmissionNeighbors,
    ThroughputOut,
    UploaderThroughput,
    UserCreate,
    UserOut,
    UserUpdate,
)
from app.services.audit import log_audit, sanitize_audit_payload, sanitize_audit_summary
from app.services.exporter import build_csv_response, build_xlsx_response, is_reexport
from app.services.ocr_pipeline import run_image_ocr_pipeline
from app.services.ocr_recovery import reset_image_for_reprocess
from app.services.reconcile.arithmetic_checks import compute_amount
from app.services.reconcile.employee_matcher import (
    is_valid_staff_code,
    match_employee,
    parse_emp_label,
)
from app.services.reconcile.price_arbiter import lookup_piece_rate
from app.services.reconcile.sheet_parser import combine_and_normalize_spec
from app.services.serializers import (
    EXPORT_DUE,
    REEXPORT_DUE,
    compute_today_business_summary,
    load_exported_at_map,
    ocr_original_amounts,
    serialize_submission_detail,
    submission_export_stats_subquery,
    with_export_stats,
)
from app.services.settings_service import EffectiveConfig, SettingsService
from app.services.validation import (
    compute_overall_triage_summary,
    evaluate_submission_with_db,
    load_master_data_context,
    parse_json_dict,
    parse_json_list,
)

router = APIRouter(prefix="/admin", tags=["admin"])

_ADMIN_SORT_COLUMNS = {
    "created_at": Submission.created_at,
    "submitted_at": Submission.submitted_at,
    "work_date": Submission.work_date,
    "reviewed_at": Submission.reviewed_at,
    "updated_at": Submission.updated_at,
}


def _ensure_utc(dt: datetime) -> datetime:
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=UTC)


def _apply_admin_sort(stmt, sort: str, order: str):
    col = _ADMIN_SORT_COLUMNS.get(sort, Submission.submitted_at)
    if order == "asc":
        return stmt.order_by(col.asc(), Submission.id.asc())
    return stmt.order_by(col.desc(), Submission.id.desc())


def _sum_submission_amount(records: list[WorkRecord]) -> float:
    total = sum(
        (Decimal(str(r.amount)) for r in records if r.amount is not None),
        Decimal(0),
    )
    return float(total)


def _submission_detail_options():
    return (
        selectinload(Submission.uploader),
        selectinload(Submission.reviewer),
        selectinload(Submission.images),
        selectinload(Submission.records).selectinload(WorkRecord.daily_cells),
        selectinload(Submission.review_events).selectinload(SubmissionReviewEvent.actor),
    )


AdminDateField = Literal["work_date", "submitted_at"]


AdminSort = Literal["created_at", "submitted_at", "work_date", "reviewed_at", "updated_at"]
AdminOrder = Literal["asc", "desc"]


def _admin_query(
    uploader_id: int | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    keyword: str | None = None,
    q: str | None = None,
    date_field: AdminDateField = "work_date",
    triage: Literal["green", "yellow", "red"] | None = None,
    has_ocr_failed: bool | None = None,
    has_failed_images: bool | None = None,
    low_confidence_only: bool | None = None,
    export_stale_only: bool = False,
    export_scope: Literal["due", "stale"] | None = None,
    sort: AdminSort = "submitted_at",
    order: AdminOrder = "desc",
    sort_by: AdminSort | None = None,
    sort_dir: AdminOrder | None = None,
    db: Session = Depends(get_db),
):
    keyword = keyword or q
    if has_ocr_failed is None:
        has_ocr_failed = has_failed_images
    stmt = select(Submission).where(Submission.status != "draft")
    if export_stale_only and export_scope is not None:
        raise HTTPException(422, "导出筛选 export_scope 与 export_stale_only 不能同时使用")
    if export_stale_only:
        stmt = stmt.where(Submission.export_stale.is_(True))
    if export_scope is not None:
        stmt = with_export_stats(stmt).where(EXPORT_DUE if export_scope == "due" else REEXPORT_DUE)
    if uploader_id is not None:
        stmt = stmt.where(Submission.uploader_id == uploader_id)
    if date_field == "submitted_at":
        if date_from is not None:
            stmt = stmt.where(Submission.submitted_at >= _local_day_start_utc(date_from))
        if date_to is not None and date_to < date.max:
            stmt = stmt.where(Submission.submitted_at < _local_day_start_utc(date_to + timedelta(days=1)))
    else:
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
            or_(
                WorkRecord.staff_name.ilike(kw),
                WorkRecord.staff_code.ilike(kw),
                WorkRecord.product_spec.ilike(kw),
            )
        )
        image_match = select(SubmissionImage.submission_id).where(
            SubmissionImage.sheet_no.ilike(kw)
        )
        stmt = stmt.where(
            or_(
                Submission.submission_no.ilike(kw),
                Submission.remark.ilike(kw),
                Submission.uploader_id.in_(uploader_match),
                Submission.id.in_(record_match),
                Submission.id.in_(image_match),
            )
        )
    if triage is not None:
        triage_match = select(SubmissionImage.submission_id).where(
            SubmissionImage.triage_status == triage
        )
        stmt = stmt.where(Submission.id.in_(triage_match))
    if has_ocr_failed is not None:
        failed_match = select(SubmissionImage.submission_id).where(
            SubmissionImage.ocr_status == "failed"
        )
        if has_ocr_failed:
            stmt = stmt.where(Submission.id.in_(failed_match))
        else:
            stmt = stmt.where(~Submission.id.in_(failed_match))
    if low_confidence_only is not None:
        low_conf_threshold = SettingsService.get_effective(db).ocr_low_confidence_threshold
        low_conf_match = select(WorkRecord.submission_id).where(
            WorkRecord.confidence.is_not(None),
            WorkRecord.confidence < low_conf_threshold,
        )
        if low_confidence_only:
            stmt = stmt.where(Submission.id.in_(low_conf_match))
        else:
            stmt = stmt.where(~Submission.id.in_(low_conf_match))
    return _apply_admin_sort(stmt, sort_by or sort, sort_dir or order)


def _with_status(stmt, status_filter: str | None):
    if status_filter and status_filter != "all":
        return stmt.where(Submission.status == status_filter)
    return stmt


def _local_day_start_utc(day: date | None = None) -> datetime:
    return datetime.combine(day or date.today(), time.min).astimezone(UTC)


def _oldest_pending_hours(db: Session, now: datetime) -> float | None:
    oldest = db.scalar(
        select(func.min(func.coalesce(Submission.submitted_at, Submission.created_at))).where(
            Submission.status == "pending_review"
        )
    )
    if oldest is None:
        return None
    return round(max(0.0, (now - _ensure_utc(oldest)).total_seconds() / 3600), 1)


def _ocr_failed_images(db: Session) -> int:
    return db.scalar(
        select(func.count(SubmissionImage.id)).where(SubmissionImage.ocr_status == "failed")
    ) or 0


def _submission_status_counts(db: Session) -> dict[str, int]:
    rows = db.execute(
        select(Submission.status, func.count(Submission.id))
        .where(Submission.status != "draft")
        .group_by(Submission.status)
    ).all()
    return {st: cnt for st, cnt in rows}


@router.get("/stats", response_model=AdminStats)
def get_admin_stats(
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> AdminStats:
    counts = _submission_status_counts(db)
    business_date = date.today()
    totals = select(
        func.count().filter(
            Submission.status != "draft",
            Submission.submitted_at >= _local_day_start_utc(business_date),
            Submission.submitted_at < _local_day_start_utc(business_date + timedelta(days=1)),
        ).label("today_submitted"),
        func.count().filter(EXPORT_DUE).label("export_due_count"),
        func.count().filter(REEXPORT_DUE).label("reexport_due_count"),
    )

    return AdminStats(
        pending_review=counts.get("pending_review", 0),
        business_date=business_date,
        **db.execute(with_export_stats(totals)).mappings().one(),
        **compute_today_business_summary(db, business_date),
        approved=counts.get("approved", 0),
        rejected=counts.get("rejected", 0),
        oldest_pending_hours=_oldest_pending_hours(db, utc_now()),
        ocr_failed_images=_ocr_failed_images(db),
    )


@router.get("/submissions", response_model=AdminSubmissionListResponse)
def list_admin_submissions(
    status_filter: str | None = Query(default=None, alias="status"),
    query=Depends(_admin_query),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> AdminSubmissionListResponse:
    eff = SettingsService.get_effective(db)
    low_conf = eff.ocr_low_confidence_threshold

    base_stmt = _with_status(query, status_filter)
    rows = db.scalars(
        base_stmt.options(
            selectinload(Submission.uploader),
            selectinload(Submission.reviewer),
            selectinload(Submission.images),
            selectinload(Submission.records),
        )
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()

    count_base_subq = query.order_by(None).subquery()
    count_rows = db.execute(
        select(count_base_subq.c.status, func.count(count_base_subq.c.id)).group_by(
            count_base_subq.c.status
        )
    ).all()
    counts_map = {st: cnt for st, cnt in count_rows}
    status_counts = StatusCounts(
        all=sum(counts_map.values()),
        draft=counts_map.get("draft", 0),
        pending_review=counts_map.get("pending_review", 0),
        approved=counts_map.get("approved", 0),
        rejected=counts_map.get("rejected", 0),
    )

    exported_at = load_exported_at_map(db, [sub.id for sub in rows])
    items = [
        AdminSubmissionListItem(
            id=sub.id,
            submission_no=sub.submission_no,
            work_date=sub.work_date,
            remark=sub.remark or "",
            status=sub.status,  # type: ignore[arg-type]
            version=sub.version,
            reviewer_name=sub.reviewer.display_name if sub.reviewer else None,
            review_comment=sub.review_comment,
            submitted_at=sub.submitted_at,
            reviewed_at=sub.reviewed_at,
            exported_at=exported_at.get(sub.id),
            export_stale=sub.export_stale,
            created_at=sub.created_at,
            updated_at=sub.updated_at,
            image_count=len(sub.images),
            record_count=len(sub.records),
            manually_edited_count=sum(1 for r in sub.records if r.is_manually_edited),
            verified_count=sum(1 for r in sub.records if r.is_verified),
            total_amount=_sum_submission_amount(list(sub.records)),
            sheet_count=sum(1 for img in sub.images if img.sheet_no),
            triage_summary=compute_overall_triage_summary(list(sub.images)),
            uploader_id=sub.uploader_id,
            uploader_name=sub.uploader.display_name if sub.uploader else "",
            uploader_username=sub.uploader.username if sub.uploader else "",
            low_confidence_count=sum(
                1 for r in sub.records if r.confidence is not None and r.confidence < low_conf
            ),
        )
        for sub in rows
    ]
    return AdminSubmissionListResponse(
        items=items,
        total=(
            counts_map.get(status_filter, 0)
            if status_filter and status_filter != "all"
            else status_counts.all
        ),
        page=page,
        page_size=page_size,
        status_counts=status_counts,
    )


class PendingQueue(SubmissionNeighbors):
    submission_id: int | None = None


class ReviewResult(SubmissionDetail):
    next_in_queue_id: int | None
    remaining_in_queue: int
    remaining_global_pending: int


def _pending_queue(db: Session, query, submission_id: int | None) -> PendingQueue:
    pending = select(Submission.id).where(Submission.status == "pending_review")
    if submission_id is not None:
        pending = pending.where(Submission.id != submission_id)
    queue = query.with_only_columns(Submission.id).where(Submission.id.in_(pending))
    first = db.execute(queue.add_columns(func.count().over()).limit(1)).first()
    next_id, remaining = first or (None, 0)
    return PendingQueue(
        submission_id=next_id,
        next_pending_id=next_id,
        remaining_pending_count=remaining,
        next_in_queue_id=next_id,
        remaining_in_queue=remaining,
        remaining_global_pending=db.scalar(select(func.count()).select_from(pending.subquery())),
    )


@router.get("/submissions/next-pending")
def next_pending(
    submission_id: int | None = None,
    status_filter: str | None = Query(default=None, alias="status"),
    query=Depends(_admin_query),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> PendingQueue:
    return _pending_queue(db, _with_status(query, status_filter), submission_id)


@router.get("/submissions/{submission_id}/neighbors", response_model=SubmissionNeighbors)
def get_submission_neighbors(
    submission_id: int,
    status_filter: str | None = Query(default=None, alias="status"),
    query=Depends(_admin_query),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> SubmissionNeighbors:
    base_stmt = _with_status(query, status_filter)
    ordered_ids = list(db.scalars(base_stmt.with_only_columns(Submission.id)))
    prev_id: int | None = None
    next_id: int | None = None
    try:
        idx = ordered_ids.index(submission_id)
        if idx > 0:
            prev_id = ordered_ids[idx - 1]
        if idx + 1 < len(ordered_ids):
            next_id = ordered_ids[idx + 1]
    except ValueError:
        pass

    result = _pending_queue(db, base_stmt, submission_id)
    result.prev_id = prev_id
    result.next_id = next_id
    return result


@router.get("/submissions/{submission_id}", response_model=SubmissionDetail)
def get_admin_submission_detail(
    submission_id: int,
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    sub = db.scalar(
        select(Submission)
        .options(*_submission_detail_options())
        .where(Submission.id == submission_id, Submission.status != "draft")
    )
    if sub is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="提交单不存在")
    return serialize_submission_detail(db, sub)


def _reserve_sqlite_writer(db: Session) -> None:
    # SQLite ignores FOR UPDATE. Serialize exports with review changes.
    if db.get_bind().dialect.name == "sqlite":
        conn = db.connection()
        if not conn.connection.driver_connection.in_transaction:
            conn.exec_driver_sql("BEGIN IMMEDIATE")


def _lock_submission(db: Session, submission_id: int) -> Submission:
    _reserve_sqlite_writer(db)
    sub = db.scalar(
        select(Submission)
        .where(Submission.id == submission_id)
        .options(*_submission_detail_options())
        .execution_options(populate_existing=True)
        .with_for_update()
    )
    if sub is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="提交单不存在")
    return sub


def _lock_admin_submission(db: Session, submission_id: int) -> Submission:
    sub = _lock_submission(db, submission_id)
    if sub.status == "draft":
        raise HTTPException(404, "提交单不存在")
    return sub


def _freeze_approval(db: Session, sub: Submission, acknowledged: set[str]) -> tuple[dict, list[str]]:
    if any(img.ocr_status in ("pending", "processing", "failed") for img in sub.images):
        raise HTTPException(400, "仍有图片正在识别或识别失败，暂不能审核通过")
    config = SettingsService.get_effective(db)
    validation, metadata = evaluate_submission_with_db(db, sub, config=config)
    if validation["error_count"] != 0:
        raise HTTPException(400, f"存在 {validation['error_count']} 条阻断错误，暂不能审核通过")

    required_risks: set[str] = {
        flag["code"]
        for scope in ("record_issues", "sheet_issues")
        for flags in validation[scope].values()
        for flag in flags
        if flag["severity"] == "warning" and not flag.get("resolved")
    }
    original = sum(ocr_original_amounts(sub).values(), Decimal("0.00"))
    current = sum((compute_amount(rec.quantity, rec.unit_price) or 0 for rec in sub.records), Decimal("0.00"))
    if current != original:
        required_risks.add("MANUAL_AMOUNT_DELTA")
    missing = required_risks - acknowledged
    if missing:
        raise HTTPException(
            400, "存在未签收的审核风险项，请核对并确认风险签收后再通过：" + "、".join(sorted(missing))
        )

    master = load_master_data_context(db, exclude_submission_id=sub.id)
    products = {}
    for img in sub.images:
        meta = metadata[img.id]
        img.sheet_flags_json = json.dumps(meta["flags"], ensure_ascii=False)
        img.triage_status = meta["triage_status"]
        # Approved detail reads thresholds here; preserve the original OCR provider/config.
        snapshot = parse_json_dict(img.config_snapshot_json) or {}
        snapshot["validation.ocr_low_confidence_threshold"] = config.ocr_low_confidence_threshold
        snapshot["validation.workload_high_warning_threshold"] = config.workload_high_warning_threshold
        img.config_snapshot_json = json.dumps(snapshot, ensure_ascii=False)
        product = (img.normalized_product or "").strip()
        if not product:
            _, product, _ = combine_and_normalize_spec(
                img.product_name_raw, img.price_field_text_raw,
                parse_json_list(img.extra_spec_json), master.alias_rules,
            )
        products[img.id] = product

    rates = {}
    for rec in sub.records:
        flags = validation["record_issues"].get(str(rec.id), [])
        rec.flags_json = json.dumps(flags, ensure_ascii=False)
        product = products.get(rec.image_id, (rec.product_spec or "").strip())
        process, workshop = rec.process_type, rec.workshop
        code = (rec.staff_code or "").strip()
        if not is_valid_staff_code(code):
            code, process, _ = parse_emp_label(code or rec.emp_label_raw, rec.section)
        if rec.image_id is not None and not workshop.strip():
            _, workshop, _ = match_employee(code, master.employees_by_code)
        rate = lookup_piece_rate(product, process, workshop, master.piece_rates)
        rates[str(rec.id)] = rate.model_dump(mode="json") if rate else None
    return {"validation": validation, "matched_rates": rates}, sorted(required_risks)


@router.post("/submissions/{submission_id}/review", response_model=ReviewResult)
def review_submission(
    submission_id: int,
    payload: ReviewRequest,
    request: Request,
    status_filter: str | None = Query(default=None, alias="status"),
    query=Depends(_admin_query),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> ReviewResult:
    sub = _lock_admin_submission(db, submission_id)
    if payload.action == "approve" and payload.version is None:
        raise HTTPException(400, "审核通过必须提供当前单据版本号，请刷新后重试")
    if payload.version is not None and payload.version != sub.version:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="该提交单已被修改，请刷新后重试"
        )
    if sub.status != "pending_review":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="当前状态不可执行复验操作")

    comment = (payload.review_comment or "").strip()
    if payload.action == "reject" and not comment:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="退回修改必须填写退回原因")

    valid_image_ids = {img.id for img in sub.images}
    valid_record_ids = {rec.id for rec in sub.records}
    for ann in payload.annotations:
        if ann.image_id is not None and ann.image_id not in valid_image_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"批注引用的图片 {ann.image_id} 不属于该提交单",
            )
        if ann.record_id is not None and ann.record_id not in valid_record_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"批注引用的记录 {ann.record_id} 不属于该提交单",
            )

    snapshot = None
    if payload.action == "approve":
        snapshot, risks = _freeze_approval(db, sub, set(payload.risk_acknowledgements or []))

    old_status = sub.status
    new_status = "approved" if payload.action == "approve" else "rejected"
    now = utc_now()
    sub.status = new_status
    sub.reviewer_id = admin.id
    sub.review_comment = comment or None
    sub.reviewed_at = now
    sub.updated_at = now
    sub.version += 1

    db.add(
        SubmissionReviewEvent(
            submission_id=sub.id,
            action=payload.action,
            from_status=old_status,
            to_status=new_status,
            actor_id=admin.id,
            comment=comment or None,
            annotations_json=(
                json.dumps([a.model_dump() for a in payload.annotations], ensure_ascii=False)
                if payload.annotations
                else None
            ),
        )
    )
    db.flush()
    db.expire(sub, ["reviewer"])
    detail = serialize_submission_detail(db, sub)
    diff = {"from": old_status, "to": new_status, "comment": comment, "version": sub.version}
    if snapshot is not None:
        snapshot["images"] = [
            {
                "id": img.id,
                "image_rev": img.image_rev,
                "ocr_generation": img.ocr_generation,
                "ocr_status": img.ocr_status,
                "ocr_evidence": img.ocr_evidence,
                "triage_status": img.triage_status,
            }
            for img in detail.images
        ]
        snapshot["records"] = [
            rec.model_dump(include={
                "id", "image_id", "ocr_snapshot", "ocr_evidence", "quantity", "unit_price", "amount"
            })
            for rec in detail.records
        ]
        diff["snapshot"] = snapshot
        diff["risk_acknowledgements"] = risks
    log_audit(
        db,
        actor_id=admin.id,
        action=f"submission.{payload.action}",
        resource_type="submission",
        resource_id=sub.id,
        summary=f"管理员{'通过' if payload.action == 'approve' else '退回'}提交单 {sub.submission_no}",
        diff=diff,
        request=request,
    )
    queue = _pending_queue(db, _with_status(query, status_filter), sub.id)
    result = ReviewResult(
        **detail.model_dump(),
        next_in_queue_id=queue.next_in_queue_id,
        remaining_in_queue=queue.remaining_in_queue,
        remaining_global_pending=queue.remaining_global_pending,
    )
    advance_user_guide_progress(db, admin.id, "admin", "completed")
    db.commit()
    return result


@router.post("/submissions/{submission_id}/reopen", response_model=SubmissionDetail)
def reopen_submission(
    submission_id: int,
    payload: ReopenRequest,
    request: Request,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    sub = _lock_admin_submission(db, submission_id)
    if payload.version is not None and payload.version != sub.version:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="该提交单已被修改，请刷新后重试"
        )
    if sub.status not in ("approved", "rejected"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="仅已通过或已退回的提交单可撤销复核",
        )

    old_status = sub.status
    reason = payload.reason.strip()
    now = utc_now()
    exports = submission_export_stats_subquery([sub.id])
    if db.scalar(select(exports.c.last_formal_at)) is not None:
        sub.export_stale = True
    sub.status = "pending_review"
    sub.reviewer_id = None
    sub.reviewed_at = None
    sub.review_comment = None
    sub.updated_at = now
    sub.version += 1

    db.add(
        SubmissionReviewEvent(
            submission_id=sub.id,
            action="reopen",
            from_status=old_status,
            to_status="pending_review",
            actor_id=admin.id,
            comment=reason,
        )
    )
    log_audit(
        db,
        actor_id=admin.id,
        action="submission.reopen",
        resource_type="submission",
        resource_id=sub.id,
        summary=f"管理员撤销复核提交单 {sub.submission_no}",
        diff={"from": old_status, "to": "pending_review", "reason": reason},
        request=request,
    )
    db.commit()

    sub = db.scalar(
        select(Submission)
        .options(*_submission_detail_options())
        .where(Submission.id == submission_id)
        .execution_options(populate_existing=True)
    )
    assert sub is not None
    return serialize_submission_detail(db, sub)


@router.post(
    "/submissions/{submission_id}/images/{image_id}/reprocess",
    response_model=SubmissionDetail,
)
def admin_reprocess_submission_image(
    submission_id: int,
    image_id: int,
    background_tasks: BackgroundTasks,
    request: Request,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> SubmissionDetail:
    sub = _lock_admin_submission(db, submission_id)
    if sub.status == "approved":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="已通过的提交单不可重新识别图片"
        )
    target = next((img for img in sub.images if img.id == image_id), None)
    if target is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="图片不存在")

    if db.scalar(select(WorkRecord.id).where(WorkRecord.image_id == target.id).limit(1)) is not None:
        raise HTTPException(400, "该原图已存在财务明细记录，管理员不可覆盖重识，请退回由财务人员处理")
    if target.ocr_status not in ("failed", "pending"):
        raise HTTPException(400, "仅可重试识别失败或待识别的空图")

    new_gen = (target.ocr_generation or 1) + 1
    target.ocr_generation = new_gen
    reset_image_for_reprocess(target)
    target.ocr_raw_json = None
    sub.version += 1
    sub.updated_at = utc_now()
    log_audit(
        db,
        actor_id=admin.id,
        action="ocr.reprocess",
        resource_type="submission_image",
        resource_id=target.id,
        summary=f"管理员重新识别提交单 {sub.submission_no} 图片 {target.original_filename}",
        diff={"submission_id": sub.id, "image_id": target.id},
        request=request,
    )
    db.commit()
    background_tasks.add_task(run_image_ocr_pipeline, target.id, expected_generation=new_gen)

    sub = db.scalar(
        select(Submission)
        .options(*_submission_detail_options())
        .where(Submission.id == submission_id)
        .execution_options(populate_existing=True)
    )
    assert sub is not None
    return serialize_submission_detail(db, sub)


@router.get("/submissions/{submission_id}/export")
def export_single_submission(
    submission_id: int,
    request: Request,
    confirm_mock: bool = Query(default=False),
    export_format: Literal["xlsx", "csv"] | None = Query(default=None, alias="format"),
    include_non_approved: bool = Query(default=False),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> StreamingResponse:
    sub = _lock_admin_submission(db, submission_id)
    if sub.status != "approved" and not include_non_approved:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="该单据尚未通过审核，如需强制导出请勾选包含未通过单据",
        )

    eff = SettingsService.get_effective(db)
    fmt = export_format or eff.export_default_format
    if fmt not in ("xlsx", "csv"):
        fmt = "xlsx"

    build = build_csv_response if fmt == "csv" else build_xlsx_response
    response = build(
        [sub], is_mock_mode=eff.ocr_provider == "mock", confirm_mock=confirm_mock, reexport=is_reexport(db, [sub]),
    )
    if sub.status == "approved":
        sub.export_stale = False
    log_audit(
        db,
        actor_id=admin.id,
        action="export.submission",
        resource_type="submission",
        resource_id=sub.id,
        summary=f"导出提交单 {sub.submission_no} ({fmt})",
        diff={"format": fmt, "include_non_approved": include_non_approved, "submission_status": sub.status},
        request=request,
    )
    db.commit()
    return response


@router.get("/export")
def export_filtered_submissions(
    request: Request,
    confirm_mock: bool = Query(default=False),
    status_filter: str | None = Query(default=None, alias="status"),
    query=Depends(_admin_query),
    has_ocr_failed: bool | None = Query(default=None),
    low_confidence_only: bool | None = Query(default=None),
    export_format: Literal["xlsx", "csv"] | None = Query(default=None, alias="format"),
    include_non_approved: bool = Query(default=False),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> StreamingResponse:
    if not include_non_approved:
        if status_filter in ("draft", "pending_review", "rejected"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="导出未通过单据需显式确认 include_non_approved=true",
            )
        effective_status = "approved"
    else:
        effective_status = status_filter

    eff = SettingsService.get_effective(db)
    fmt = export_format or eff.export_default_format
    if fmt not in ("xlsx", "csv"):
        fmt = "xlsx"

    _reserve_sqlite_writer(db)
    base_stmt = _with_status(query, effective_status).with_for_update()
    subs = list(db.scalars(base_stmt.options(*_submission_detail_options())))

    build = build_csv_response if fmt == "csv" else build_xlsx_response
    response = build(
        subs, is_mock_mode=eff.ocr_provider == "mock", confirm_mock=confirm_mock, reexport=is_reexport(db, subs),
    )

    # Keep each submission's export time queryable, including a single audit for an empty batch.
    batch_summary = f"批量导出 {len(subs)} 条提交单 ({fmt})"
    batch_diff = {
        "format": fmt,
        "count": len(subs),
        "include_non_approved": include_non_approved,
    }
    if has_ocr_failed is not None:
        batch_diff["has_ocr_failed"] = has_ocr_failed
    if low_confidence_only is not None:
        batch_diff["low_confidence_only"] = low_confidence_only
    for sub in subs or [None]:
        if sub and sub.status == "approved":
            sub.export_stale = False
        log_audit(
            db,
            actor_id=admin.id,
            action="export.submission",
            resource_type="submission",
            resource_id=sub.id if sub else None,
            summary=f"{batch_summary} · {sub.submission_no}" if sub else batch_summary,
            diff={**batch_diff, "submission_status": sub.status} if sub else batch_diff,
            request=request,
        )
    db.commit()
    return response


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
    request: Request,
    admin: User = Depends(require_admin),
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
    db.flush()
    log_audit(
        db,
        actor_id=admin.id,
        action="user.create",
        resource_type="user",
        resource_id=user.id,
        summary=f"创建用户 {user.username} ({user.role})",
        diff={
            "username": user.username,
            "display_name": user.display_name,
            "role": user.role,
        },
        request=request,
    )
    db.commit()
    db.refresh(user)
    return UserOut.model_validate(user)


@router.patch("/users/{user_id}", response_model=UserOut)
def update_user(
    user_id: int,
    payload: UserUpdate,
    request: Request,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> UserOut:
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")
    if user.id == admin.id and payload.password is not None:
        raise HTTPException(400, "不可直接重置本人密码，请使用「修改我的密码」验证原密码后修改")
    if user.id == admin.id and payload.is_active is False:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能停用当前登录的管理员账号")
    if user.id == admin.id and payload.role is not None and payload.role != "admin":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不能降级自己的管理员角色")

    would_deactivate = payload.is_active is False and user.is_active
    would_demote = payload.role is not None and payload.role != "admin" and user.role == "admin"
    if user.role == "admin" and user.is_active and (would_deactivate or would_demote):
        active_admin_count = (
            db.scalar(
                select(func.count(User.id)).where(User.role == "admin", User.is_active.is_(True))
            )
            or 0
        )
        if active_admin_count <= 1:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="系统至少需要保留一名启用中的管理员",
            )

    changes: dict[str, object] = {}
    bump_token = False

    if payload.display_name is not None:
        new_name = payload.display_name.strip()
        if new_name != user.display_name:
            changes["display_name"] = {"from": user.display_name, "to": new_name}
            user.display_name = new_name
    if payload.role is not None and payload.role != user.role:
        changes["role"] = {"from": user.role, "to": payload.role}
        user.role = payload.role
        bump_token = True
    if payload.is_active is not None:
        if payload.is_active != user.is_active:
            changes["is_active"] = {"from": user.is_active, "to": payload.is_active}
            user.is_active = payload.is_active
        if payload.is_active is False:
            bump_token = True
    if payload.password is not None:
        user.password_hash = hash_password(payload.password)
        changes["password_reset"] = True
        bump_token = True

    if bump_token:
        user.token_version += 1

    log_audit(
        db,
        actor_id=admin.id,
        action="user.update",
        resource_type="user",
        resource_id=user.id,
        summary=f"更新用户 {user.username}",
        diff={**changes, "changed_fields": list(changes)},
        request=request,
    )
    db.commit()
    db.refresh(user)
    return UserOut.model_validate(user)


@router.get("/audit-logs", response_model=AuditLogListResponse)
def list_audit_logs(
    action: str | None = Query(default=None),
    actor_id: int | None = Query(default=None),
    resource_type: str | None = Query(default=None),
    resource_id: str | None = Query(default=None),
    q: str | None = Query(default=None),
    keyword: str | None = Query(default=None),
    order: AdminOrder = "desc",
    date_from: date | None = Query(default=None),
    date_to: date | None = Query(default=None),
    tz_offset_minutes: int = Query(default=0, ge=-840, le=840),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> AuditLogListResponse:
    stmt = select(AuditLog)
    if action and action.strip():
        stmt = stmt.where(AuditLog.action == action.strip())
    if actor_id is not None:
        stmt = stmt.where(AuditLog.actor_id == actor_id)
    if resource_type and resource_type.strip():
        stmt = stmt.where(AuditLog.resource_type == resource_type.strip())
    if resource_id and resource_id.strip():
        stmt = stmt.where(AuditLog.resource_id == resource_id.strip())
    offset = timedelta(minutes=tz_offset_minutes)
    if date_from is not None:
        start = datetime.combine(date_from, time.min, tzinfo=UTC) - offset
        stmt = stmt.where(AuditLog.created_at >= start)
    if date_to is not None:
        end = datetime.combine(date_to + timedelta(days=1), time.min, tzinfo=UTC) - offset
        stmt = stmt.where(AuditLog.created_at < end)

    direction = asc if order == "asc" else desc
    ordered = stmt.order_by(direction(AuditLog.created_at), direction(AuditLog.id))
    skip = (page - 1) * page_size
    term = ((keyword or "").strip() or (q or "").strip()).casefold()
    if term:
        submission_ids = select(cast(Submission.id, String)).where(
            Submission.submission_no.icontains(term, autoescape=True)
        )
        candidates = ordered.outerjoin(AuditLog.actor).with_only_columns(
            AuditLog.id, AuditLog.summary, AuditLog.action, AuditLog.resource_id, AuditLog.resource_type,
            func.coalesce(func.nullif(AuditLog.actor_name_snapshot, ""), User.display_name),
            (AuditLog.resource_type == "submission") & AuditLog.resource_id.in_(submission_ids),
        )
        # Legacy summaries must be sanitized before counting or paging matches.
        total = 0
        page_ids = []
        for row_id, summary, action_name, rid, kind, actor, submission_match in db.execute(
            candidates.execution_options(yield_per=500)
        ):
            fields = (action_name, rid, kind, actor, sanitize_audit_summary(summary))
            if submission_match or any(term in field.casefold() for field in fields if field):
                if skip <= total < skip + page_size:
                    page_ids.append(row_id)
                total += 1
        ordered = ordered.where(AuditLog.id.in_(page_ids))
    else:
        total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
        ordered = ordered.offset(skip).limit(page_size)
    rows = db.scalars(ordered.options(selectinload(AuditLog.actor))).all()

    items: list[AuditLogOut] = []
    for row in rows:
        actor_name = row.actor_name_snapshot or (row.actor.display_name if row.actor else None)
        parsed_diff = None
        if row.diff_json:
            try:
                parsed_diff = json.loads(row.diff_json)
            except (ValueError, TypeError):
                parsed_diff = None
        items.append(
            AuditLogOut(
                id=row.id,
                actor_id=row.actor_id,
                actor_name=actor_name,
                actor_name_snapshot=actor_name,
                actor_username=row.actor.username if row.actor else None,
                action=row.action,
                resource_type=row.resource_type,
                resource_id=row.resource_id,
                summary=sanitize_audit_summary(row.summary),
                diff=sanitize_audit_payload(parsed_diff),
                ip_address=row.ip_address,
                created_at=row.created_at,
            )
        )
    return AuditLogListResponse(items=items, total=total, page=page, page_size=page_size)


def _ocr_usage(
    db: Session, cutoff: datetime, eff: EffectiveConfig
) -> tuple[OcrUsageOut, float | None]:
    price_in = eff.ocr_price_input_per_mtok
    price_out = eff.ocr_price_output_per_mtok

    def estimate(prompt: int, completion: int) -> float | None:
        if price_in == 0 and price_out == 0:
            return None
        return round((prompt * price_in + completion * price_out) / 1_000_000, 4)

    calls = db.execute(
        select(
            OcrCall.provider,
            OcrCall.model,
            OcrCall.status,
            OcrCall.error_code,
            OcrCall.latency_ms,
            OcrCall.prompt_tokens,
            OcrCall.completion_tokens,
            SubmissionImage.submission_id,
        )
        .outerjoin(SubmissionImage, SubmissionImage.id == OcrCall.image_id)
        .where(OcrCall.created_at >= cutoff)
    )
    models: dict[tuple[str | None, str], OcrModelUsage] = {}
    errors: Counter[str] = Counter()
    submission_ids: set[int] = set()
    latencies: list[int] = []
    failed = missing = 0
    for call in calls:
        if call.submission_id is not None:
            submission_ids.add(call.submission_id)
        latencies.append(call.latency_ms)
        if call.status != "ok":
            failed += 1
            if call.error_code is not None:
                errors[call.error_code] += 1
        if call.prompt_tokens is None and call.completion_tokens is None:
            missing += 1
        key = (call.model, call.provider)
        if key not in models:
            models[key] = OcrModelUsage(
                model=call.model,
                provider=call.provider,
                calls=0,
                prompt_tokens=0,
                completion_tokens=0,
                estimated_cost=None,
            )
        model = models[key]
        model.calls += 1
        model.prompt_tokens += call.prompt_tokens or 0
        model.completion_tokens += call.completion_tokens or 0

    for model in models.values():
        model.estimated_cost = estimate(model.prompt_tokens, model.completion_tokens)
    prompt = sum(m.prompt_tokens for m in models.values())
    completion = sum(m.completion_tokens for m in models.values())
    cost = estimate(prompt, completion)
    latencies.sort()
    count = len(latencies)

    def percentile(q: float) -> int | None:
        return latencies[ceil(q * count) - 1] if count else None

    last_success = db.scalar(select(func.max(OcrCall.created_at)).where(OcrCall.status == "ok"))
    top_errors = sorted(errors.items(), key=lambda pair: (-pair[1], pair[0]))[:3]
    usage = OcrUsageOut(
        calls=count,
        failed_calls=failed,
        prompt_tokens=prompt,
        completion_tokens=completion,
        calls_missing_usage=missing,
        estimated_cost=cost,
        cost_per_submission=(
            cost / len(submission_ids) if cost is not None and submission_ids else None
        ),
        latency_p50_ms=percentile(0.5),
        latency_p95_ms=percentile(0.95),
        top_errors=[OcrErrorCount(error_code=code, count=n) for code, n in top_errors],
        by_model=sorted(models.values(), key=lambda m: (-m.calls, m.provider, m.model or "")),
        last_success_at=_ensure_utc(last_success) if last_success is not None else None,
        price_input_per_mtok=price_in,
        price_output_per_mtok=price_out,
    )
    avg_latency = round(sum(latencies) / count, 1) if count else None
    return usage, avg_latency


def _throughput(db: Session, cutoff: datetime) -> ThroughputOut:
    uploaders = db.execute(
        select(Submission.uploader_id, User.display_name, func.count(Submission.id))
        .join(User, User.id == Submission.uploader_id)
        .where(Submission.submitted_at >= cutoff)
        .group_by(Submission.uploader_id, User.display_name)
        .order_by(func.count(Submission.id).desc(), Submission.uploader_id)
    )
    reviewers = db.execute(
        select(
            SubmissionReviewEvent.actor_id,
            User.display_name,
            func.count().filter(SubmissionReviewEvent.action == "approve"),
            func.count().filter(SubmissionReviewEvent.action == "reject"),
        )
        .join(User, User.id == SubmissionReviewEvent.actor_id)
        .where(
            SubmissionReviewEvent.action.in_(("approve", "reject")),
            SubmissionReviewEvent.created_at >= cutoff,
        )
        .group_by(SubmissionReviewEvent.actor_id, User.display_name)
        .order_by(func.count().desc(), SubmissionReviewEvent.actor_id)
    )
    return ThroughputOut(
        uploaders=[
            UploaderThroughput(user_id=uid, display_name=name, submitted_count=count)
            for uid, name, count in uploaders
        ],
        reviewers=[
            ReviewerThroughput(
                user_id=uid, display_name=name, approved_count=approved, rejected_count=rejected
            )
            for uid, name, approved, rejected in reviewers
        ],
    )


@router.get("/metrics/overview", response_model=MetricsOverviewOut)
def get_metrics_overview(
    metric_range: Literal["1d", "7d", "30d"] = Query(default="7d", alias="range"),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> MetricsOverviewOut:
    now = utc_now()
    cutoff = (
        _local_day_start_utc()
        if metric_range == "1d"
        else now - timedelta(days=7 if metric_range == "7d" else 30)
    )
    eff = SettingsService.get_effective(db)
    counts = _submission_status_counts(db)
    ocr_processing_images_count = (
        db.scalar(
            select(func.count(SubmissionImage.id)).where(
                SubmissionImage.ocr_status.in_(("pending", "processing"))
            )
        )
        or 0
    )

    usage, ocr_avg_latency_ms = _ocr_usage(db, cutoff, eff)
    ocr_success_rate = (
        round((usage.calls - usage.failed_calls) / usage.calls, 4) if usage.calls else None
    )

    reviewed_rows = db.execute(
        select(Submission.submitted_at, Submission.reviewed_at).where(
            Submission.reviewed_at.is_not(None),
            Submission.submitted_at.is_not(None),
            Submission.reviewed_at >= cutoff,
        )
    ).all()
    avg_review_hours: float | None = None
    if reviewed_rows:
        durations = [
            max(0.0, (_ensure_utc(rev_at) - _ensure_utc(sub_at)).total_seconds() / 3600.0)
            for sub_at, rev_at in reviewed_rows
        ]
        avg_review_hours = round(sum(durations) / len(durations), 1)

    total_records = (
        db.scalar(select(func.count(WorkRecord.id)).where(WorkRecord.created_at >= cutoff)) or 0
    )
    low_confidence_rate: float | None = None
    manual_edit_rate: float | None = None
    if total_records > 0:
        low_conf_count = (
            db.scalar(
                select(func.count(WorkRecord.id)).where(
                    WorkRecord.created_at >= cutoff,
                    WorkRecord.confidence.is_not(None),
                    WorkRecord.confidence < eff.ocr_low_confidence_threshold,
                )
            )
            or 0
        )
        manual_edit_count = (
            db.scalar(
                select(func.count(WorkRecord.id)).where(
                    WorkRecord.created_at >= cutoff,
                    WorkRecord.is_manually_edited.is_(True),
                )
            )
            or 0
        )
        low_confidence_rate = round(low_conf_count / total_records, 4)
        manual_edit_rate = round(manual_edit_count / total_records, 4)

    throughput = _throughput(db, cutoff)
    reject_events = sum(r.rejected_count for r in throughput.reviewers)
    review_events_total = reject_events + sum(r.approved_count for r in throughput.reviewers)
    rejection_rate = round(reject_events / review_events_total, 4) if review_events_total else None

    quality = MetricsQualityOut(
        avg_review_hours=avg_review_hours,
        low_confidence_rate=low_confidence_rate,
        manual_edit_rate=manual_edit_rate,
        rejection_rate=rejection_rate,
    )
    return MetricsOverviewOut(
        range=metric_range,
        usage=usage,
        quality=quality,
        throughput=throughput,
        rejected_awaiting_fix_count=counts.get("rejected", 0),
        pending_review_count=counts.get("pending_review", 0),
        oldest_pending_hours=_oldest_pending_hours(db, now),
        ocr_failed_images_count=_ocr_failed_images(db),
        ocr_processing_images_count=ocr_processing_images_count,
        ocr_total_calls=usage.calls,
        ocr_success_rate=ocr_success_rate,
        ocr_avg_latency_ms=ocr_avg_latency_ms,
        **quality.model_dump(),  # Preserve the original top-level fields for older clients.
    )
