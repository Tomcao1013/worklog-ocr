import asyncio
import json
import os
import platform
import re
import secrets
import signal
import socket
import sqlite3
import time
from contextlib import closing, contextmanager
from datetime import date, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from threading import Lock

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import BaseModel
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.api import auth
from app.api.admin import _reserve_sqlite_writer
from app.core.config import settings
from app.core.database import get_db
from app.core.deps import bearer_scheme, get_current_user, require_admin
from app.core.security import verify_password
from app.core.seed import ADMIN_PASSWORD_CHANGED, DEFAULT_USERS
from app.models import (
    AppSetting,
    AuditLog,
    Employee,
    OcrCall,
    PieceRate,
    SpecVocabulary,
    Submission,
    SubmissionImage,
    User,
    WorkRecord,
)
from app.schemas.schemas import BackupStatusOut
from app.services.audit import log_audit, sanitize_audit_payload
from app.services.reconcile.employee_matcher import parse_emp_label
from app.services.reconcile.sheet_parser import combine_and_normalize_spec
from app.services.serializers import compute_today_business_summary
from app.services.settings_service import (
    SETTING_SPECS,
    SettingsService,
    sanitize_url_for_display,
)
from app.services.validation import parse_json_list

router = APIRouter(prefix="/system", tags=["system"])
_NEW_WORK = re.compile(
    r"/api/finance/submissions(?:/[^/]+/images)?/?|.*/(?:reprocess|re-ocr)/?"
)


class Runtime:
    def __init__(self, token: str):
        self.token = token
        self.draining = False
        self._shutting_down: bool = False
        self.in_flight_requests = 0
        self.users: dict[int, tuple[str, str, float]] = {}
        self._state_lock = Lock()

    def _active_users_unlocked(self, caller_id: int | None):
        now = time.monotonic()
        self.users = {k: v for k, v in self.users.items() if now - v[2] < 600}
        return [
            {
                "display_name": name,
                "role": role,
                "last_seen_seconds_ago": int(now - seen),
            }
            for uid, (name, role, seen) in self.users.items()
            if uid != caller_id
        ]

    def active_users(self, caller_id: int | None):
        with self._state_lock:
            return self._active_users_unlocked(caller_id)


@contextmanager
def runtime(app):
    default_token_path = settings.resolved_upload_dir.parent / "run/shutdown.token"
    path = Path(os.getenv("WORKLOG_SHUTDOWN_TOKEN_PATH", default_token_path))
    path.parent.mkdir(parents=True, exist_ok=True)
    state = Runtime(secrets.token_urlsafe(32))
    # Publish atomically with private permissions, even if a stale file exists.
    with NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as tmp:
        tmp.write(state.token)
    try:
        os.replace(tmp.name, path)
        app.state.system = state
        try:
            yield
        finally:
            del app.state.system
            if path.exists() and path.read_text() == state.token:
                path.unlink()
    finally:
        Path(tmp.name).unlink(missing_ok=True)


async def maintenance(request: Request, call_next):
    state = getattr(request.app.state, "system", None)
    if state is None:
        return await call_next(request)
    path = request.url.path
    business_write = (
        path.startswith("/api/")
        and path.rstrip("/") not in {"/api/system/drain", "/api/system/shutdown"}
        and (
            request.method in {"POST", "PUT", "PATCH", "DELETE"}
            or (request.method == "GET" and path.rstrip("/").endswith(("/export", "/diagnostic-bundle")))
        )
    )
    blocked = False
    if business_write:
        with state._state_lock:
            if state._shutting_down:
                return JSONResponse(
                    status_code=503,
                    content={"detail": "系统正在执行最终停服，请稍后重新启动后再保存"},
                )
            blocked = state.draining and _NEW_WORK.fullmatch(path) is not None
            state.in_flight_requests += 1
    try:
        if blocked:
            return JSONResponse(
                status_code=503,
                content={
                    "detail": "系统正在准备停服维护，暂停新上传和重新识别，您当前正在编辑的内容仍可正常保存"
                },
            )
        return await call_next(request)
    finally:
        with state._state_lock:
            if business_write:
                state.in_flight_requests -= 1
            if hasattr(request.state, "actor"):
                uid, name, role = request.state.actor
                state.users[uid] = (name, role, time.monotonic())


def remember_actor(request: Request, user: User = Depends(get_current_user)):
    request.state.actor = user.id, user.display_name, user.role


def remember_auth_actor(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    db: Session = Depends(get_db),
):
    if request.scope["endpoint"] is not auth.login:
        remember_actor(request, get_current_user(credentials, db))


def _local(request: Request) -> bool:
    return request.client is not None and request.client.host in {
        "127.0.0.1",
        "::1",
        "testclient",
    }


def _authorize(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    db: Session = Depends(get_db),
) -> int | None:
    state = request.app.state.system
    supplied = request.headers.get("X-Shutdown-Token", "")
    if _local(request) and secrets.compare_digest(
        supplied.encode(), state.token.encode()
    ):
        return None
    try:
        user = get_current_user(credentials, db)
    except HTTPException as exc:
        raise HTTPException(403, "无权执行系统操作") from exc
    if user.role != "admin":
        raise HTTPException(403, "无权执行系统操作")
    remember_actor(request, user)
    return user.id


def _active_ocr_count(db: Session) -> int:
    return db.scalar(
        select(func.count())
        .select_from(SubmissionImage)
        .where(SubmissionImage.ocr_status.in_(("pending", "processing")))
    )


def _sample_ids(db: Session) -> tuple[list[int], list[int]]:
    return (
        list(db.scalars(select(Employee.id).where(Employee.is_sample.is_(True)))),
        list(db.scalars(select(PieceRate.id).where(PieceRate.is_sample.is_(True)))),
    )


_DIAGNOSTIC_SETTINGS = {
    "ocr.provider", "ocr.api_base_url", "ocr.model", "ocr.structured_mode", "ocr.timeout_seconds", "ocr.max_retries",
    "validation.ocr_low_confidence_threshold", "validation.workload_high_warning_threshold",
    "reconcile.max_reasonable_price", "reconcile.qty_tolerance", "reconcile.price_tolerance",
    "export.default_format", "upload.max_image_bytes",
}


def _redact_diagnostic(obj, secret_values):
    def redact_runtime(value):
        if isinstance(value, dict):
            return {k: redact_runtime(v) for k, v in value.items()}
        if isinstance(value, list):
            return [redact_runtime(item) for item in value]
        if isinstance(value, str):
            for secret in secret_values:
                if secret:
                    value = value.replace(secret, "[REDACTED]")
        return value

    return redact_runtime(sanitize_audit_payload(obj))


@router.get("/diagnostic-bundle")
def diagnostic_bundle(request: Request, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    state = request.app.state.system
    now = datetime.now().astimezone()
    cfg = SettingsService.get_effective(db)
    items = []
    for item in SettingsService.get_public_items(db):
        key = item["key"]
        if key == "ocr.api_key":
            items.append({"key": key, "value": "[REDACTED]", "has_value": item["has_value"]})
        elif key in _DIAGNOSTIC_SETTINGS and not item["is_secret"]:
            value = item["value"]
            if key == "ocr.api_base_url":
                value = sanitize_url_for_display(value)
            items.append({"key": key, "value": value})
    models = (User, Submission, SubmissionImage, WorkRecord, Employee, PieceRate, SpecVocabulary, OcrCall)
    errors = select(
        OcrCall.id, OcrCall.provider, OcrCall.model, OcrCall.prompt_version, OcrCall.error_code,
        OcrCall.latency_ms, OcrCall.retry_count, OcrCall.created_at,
    ).where(OcrCall.status == "failed").order_by(OcrCall.id.desc()).limit(20)
    actions = select(
        AuditLog.id, AuditLog.action, AuditLog.resource_type, AuditLog.resource_id, AuditLog.created_at,
    ).order_by(AuditLog.id.desc()).limit(20)
    payload = {
        "generated_at": now, "app_version": settings.resolved_app_version,
        "python_version": platform.python_version(), "platform": platform.platform(),
        "app_env": settings.APP_ENV, "is_mock_mode": cfg.ocr_provider == "mock", "draining": state.draining,
        "db_counts": {model.__tablename__: db.scalar(select(func.count()).select_from(model)) for model in models},
        "effective_settings": items,
        "recent_ocr_errors": [dict(row) for row in db.execute(errors).mappings()],
        "recent_audit_actions": [dict(row) for row in db.execute(actions).mappings()],
        "system_status": {"active_ocr_count": _active_ocr_count(db), "in_flight_requests": state.in_flight_requests,
                          "last_backup_at": _last_backup()},
    }
    # The effective config cache may still hold the previous key after rotation.
    stored_key, _ = SettingsService._resolve_value_and_source(
        SETTING_SPECS["ocr.api_key"], db.get(AppSetting, "ocr.api_key")
    )
    values = (settings.SECRET_KEY, settings.APP_CONFIG_ENC_KEY, settings.INIT_ADMIN_PASSWORD,
              settings.OCR_API_KEY, cfg.ocr_api_key, stored_key, state.token)
    response = JSONResponse(
        _redact_diagnostic(jsonable_encoder(payload), sorted(filter(None, values), key=len, reverse=True)),
        headers={"Content-Disposition": f'attachment; filename="worklog-diagnostic-{now:%Y%m%d-%H%M%S}.json"',
                 "Cache-Control": "no-store"},
    )
    log_audit(db, actor_id=admin.id, action="system.diagnostic_export", resource_type="system", request=request)
    db.commit()
    return response


@router.get("/onboarding-status")
def onboarding_status(admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    employees, rates = _sample_ids(db)
    formal = all(
        db.scalar(select(model.id).where(
            model.is_active.is_(True), model.id.not_in(samples)
        ).limit(1)) is not None
        for model, samples in ((Employee, employees), (PieceRate, rates))
    )
    demo_passwords = {name: pw for name, pw, _, role in DEFAULT_USERS if role == "finance"}
    production = settings.requires_production_security and not settings.SEED_DEMO
    finance = any(
        user.username not in demo_passwords
        or not verify_password(demo_passwords[user.username], user.password_hash)
        for user in db.scalars(select(User).where(User.role == "finance", User.is_active))
    )
    initial_admin = db.scalar(select(User).where(User.username == "admin", User.is_active))
    admin_user = initial_admin or admin
    initial_password = settings.INIT_ADMIN_PASSWORD.strip()
    marker = db.get(AppSetting, ADMIN_PASSWORD_CHANGED)
    if verify_password("admin123", admin_user.password_hash) or (
        initial_password and verify_password(initial_password, admin_user.password_hash)
    ):
        changed = False
    elif marker is not None:
        changed = json.loads(marker.value_json) is True
    else:
        changed = not production or db.scalar(select(AuditLog.id).where(
            AuditLog.actor_id == admin_user.id, AuditLog.action == "auth.change_password"
        ).limit(1)) is not None
    cfg = SettingsService.get_effective(db)
    configured = cfg.ocr_provider == "vision_api" and all(
        value.strip() for value in (cfg.ocr_api_key, cfg.ocr_api_base_url, cfg.ocr_model)
    )
    tested = db.scalar(select(SubmissionImage.id).where(
        SubmissionImage.ocr_provider.not_in(("mock", "")), SubmissionImage.ocr_status == "completed"
    ).limit(1)) is not None
    return {
        "initial_password_changed": changed,
        "real_ocr_configured": configured,
        "has_real_ocr_submission": tested,
        "formal_master_data_ready": formal,
        "finance_account_ready": finance,
        "all_completed": changed and configured and tested and formal and finance,
        "has_legacy_sample_data": bool(employees or rates),
        "sample_employee_count": len(employees),
        "sample_piece_rate_count": len(rates),
        "is_mock_mode": cfg.ocr_provider == "mock",
    }


@router.post("/clear-sample-data")
def clear_sample_data(
    request: Request, admin: User = Depends(require_admin), db: Session = Depends(get_db)
):
    _reserve_sqlite_writer(db)
    employees, rates = _sample_ids(db)
    alias_rules = db.scalars(
        select(SpecVocabulary)
        .where(SpecVocabulary.vocab_type == "alias_rule", SpecVocabulary.is_active.is_(True))
        .order_by(SpecVocabulary.priority.desc(), SpecVocabulary.id.asc())
    ).all()
    referenced_emp_codes = set()
    referenced_rate_pairs = set()
    records = select(
        WorkRecord.staff_code, WorkRecord.emp_label_raw, WorkRecord.section,
        WorkRecord.process_type, WorkRecord.product_spec, SubmissionImage.normalized_product,
        SubmissionImage.product_name_raw, SubmissionImage.price_field_text_raw, SubmissionImage.extra_spec_json,
    ).outerjoin(SubmissionImage, WorkRecord.image_id == SubmissionImage.id)
    for row in db.execute(records):
        effective_processes = {row.process_type}
        referenced_emp_codes.add(row.staff_code.strip())
        for label in (row.staff_code, row.emp_label_raw):
            if label:
                code, process, flags = parse_emp_label(label, row.section)
                if not flags:
                    referenced_emp_codes.add(code)
                    effective_processes.add(process)

        spec = row.product_spec.strip()
        products = {spec, (row.normalized_product or "").strip()}
        if spec:
            _, norm_spec, _ = combine_and_normalize_spec(spec, None, [], alias_rules)
            products.add(norm_spec)
        if row.product_name_raw or row.price_field_text_raw or row.extra_spec_json:
            _, header, _ = combine_and_normalize_spec(
                row.product_name_raw, row.price_field_text_raw, parse_json_list(row.extra_spec_json), alias_rules
            )
            products.add(header)
        referenced_rate_pairs.update(
            (product, process) for product in products if product for process in effective_processes
        )
    deleted_employees = db.execute(delete(Employee).where(
        Employee.id.in_(employees), Employee.emp_code.not_in(referenced_emp_codes)
    )).rowcount
    deletable = [
        rate.id for rate in db.scalars(select(PieceRate).where(PieceRate.id.in_(rates)))
        if (rate.product_key, rate.process_type) not in referenced_rate_pairs
    ]
    deleted_rates = db.execute(delete(PieceRate).where(PieceRate.id.in_(deletable))).rowcount
    result = {
        "deleted_employees": deleted_employees,
        "deleted_piece_rates": deleted_rates,
        "skipped_referenced": (len(employees) - deleted_employees) + (len(rates) - deleted_rates),
    }
    log_audit(db, actor_id=admin.id, action="system.clear_sample_data", resource_type="system",
              summary="清理历史示例数据", diff=result, request=request)
    db.commit()
    return result


def _backup_dir() -> Path:
    # 发布版的 storage 在版本目录之外，与 uploads 共用根目录。
    return settings.resolved_upload_dir.parent / "backups"


def _last_backup() -> datetime | None:
    folder = _backup_dir()
    if not folder.is_dir():
        return None
    latest = None
    for path in folder.iterdir():
        if re.fullmatch(r"worklog-(?:hot-)?\d{8}-\d{6}\.db", path.name):
            database = path
        elif re.fullmatch(r"full-\d{8}-\d{6}", path.name):
            database = path / "storage/data/worklog.db"
        else:
            continue
        try:
            if database.is_file():
                stamp = datetime.fromtimestamp(database.stat().st_mtime)
                if latest is None or stamp > latest:
                    latest = stamp
        except FileNotFoundError:
            continue  # 部署工具可能正在轮换旧备份。
    return latest


@router.get("/backup-status", response_model=BackupStatusOut)
def backup_status(_admin: User = Depends(require_admin), db: Session = Depends(get_db)) -> BackupStatusOut:
    last_backup = _last_backup()
    interval = SettingsService.get_effective(db).backup_interval_days
    days = max(0, (date.today() - last_backup.date()).days) if last_backup else None
    return BackupStatusOut(
        last_backup_at=last_backup,
        days_since_last_backup=days,
        backup_interval_days=interval,
        due=days is None or days >= interval,
    )


@router.post("/hot-backup")
def hot_backup(
    request: Request, admin: User = Depends(require_admin), db: Session = Depends(get_db)
):
    source = db.connection().connection.driver_connection
    if not isinstance(source, sqlite3.Connection):
        raise HTTPException(400, "仅支持 SQLite 热备")
    try:
        folder = _backup_dir()
        folder.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=folder) as tmp:
            stage = Path(tmp) / "backup.db"
            stage.touch(mode=0o600)
            with closing(sqlite3.connect(stage)) as target:
                source.backup(target, pages=256)
                if target.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise HTTPException(500, "SQLite 热备完整性校验失败")
            info = stage.stat()
            created = datetime.fromtimestamp(info.st_mtime)
            filename = created.strftime("worklog-hot-%Y%m%d-%H%M%S.db")
            # 原子发布，避免同一秒的并发请求覆盖已有备份。
            os.link(stage, folder / filename)
    except FileExistsError as exc:
        raise HTTPException(409, "本秒已有热备，请稍后重试") from exc
    except (OSError, sqlite3.Error) as exc:
        raise HTTPException(500, "SQLite 热备失败，请检查磁盘空间和目录权限") from exc
    log_audit(db, actor_id=admin.id, action="system.hot_backup", resource_type="system",
              summary=f"SQLite 在线热备：{filename}", request=request)
    db.commit()
    return {"filename": filename, "size_bytes": info.st_size, "created_at": created,
            "backup_dir": str(folder)}


@router.get("/access-card", dependencies=[Depends(require_admin)])
def access_card(request: Request, db: Session = Depends(get_db)):
    hostname = socket.gethostname()
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("8.8.8.8", 80))
            address = sock.getsockname()[0]
    except OSError:
        try:
            address = socket.gethostbyname(hostname)
        except OSError:
            address = hostname
    port = request.scope["server"][1]
    scheme = request.url.scheme
    lan = f"{scheme}://{address}:{port}"
    host = f"{scheme}://{hostname}:{port}"
    provider = SettingsService.get_effective(db).ocr_provider
    mode = "模拟识别，请勿用于正式计薪" if provider == "mock" else "真实识别"
    return {
        "lan_url": lan, "hostname_url": host, "local_url": f"{scheme}://127.0.0.1:{port}",
        "ocr_provider": provider, "is_mock_mode": provider == "mock",
        "copy_text": f"工单识别系统（{mode}）\n请连接公司局域网，用浏览器打开 {lan}"
                     f"\n备用地址：{host}\n请使用个人财务账号登录。",
    }


@router.get("/shutdown-check")
def shutdown_check(
    request: Request,
    caller_id: int | None = Depends(_authorize),
    db: Session = Depends(get_db),
):
    state = request.app.state.system
    # 在查询 OCR 前取快照，避免请求在查询后落库并退出计数而被漏掉。
    with state._state_lock:
        draining = state.draining
        in_flight = state.in_flight_requests
    active = _active_ocr_count(db)
    today = date.today()
    summary = compute_today_business_summary(db, today)
    provider = SettingsService.get_effective(db).ocr_provider
    users = state.active_users(caller_id)
    last_backup = _last_backup()
    return {
        "last_backup_at": last_backup,
        "days_since_last_backup": max(0, (today - last_backup.date()).days) if last_backup else None,
        "is_localhost_request": _local(request),
        "active_ocr_count": active,
        "in_flight_requests": in_flight,
        "active_users_count": len(users),
        "active_users": users,
        "draining": draining,
        **summary,
        "can_shutdown_safely": active == 0 and in_flight == 0 and not users,
        "ocr_provider": provider,
        "is_mock_mode": provider == "mock",
        "version": settings.resolved_app_version,
    }


class Drain(BaseModel):
    enabled: bool = True


@router.post("/drain", dependencies=[Depends(_authorize)])
def drain(request: Request, body: Drain | None = None):
    if not _local(request):
        raise HTTPException(403, "仅允许在部署电脑本机暂停或恢复上传")
    state = request.app.state.system
    with state._state_lock:
        state.draining = state._shutting_down or body is None or body.enabled
        return {"draining": state.draining}


async def _trigger_shutdown():
    await asyncio.sleep(0.2)
    signal.raise_signal(signal.SIGINT)


@router.post("/shutdown")
def shutdown(
    request: Request,
    tasks: BackgroundTasks,
    force: bool = False,
    caller_id: int | None = Depends(_authorize),
    db: Session = Depends(get_db),
):
    if not _local(request):
        raise HTTPException(403, "仅允许本机停服")
    state = request.app.state.system
    with state._state_lock:
        if not force and (state.in_flight_requests > 0 or _active_ocr_count(db) > 0):
            raise HTTPException(409, "仍有在途写请求或识别任务未完成，暂无法停服")
        if not force and caller_id is not None and state._active_users_unlocked(caller_id):
            raise HTTPException(409, "仍有同事在线，请待对方退出后再停服")
        state._shutting_down = True
        state.draining = True
    tasks.add_task(_trigger_shutdown)
    return {"status": "shutting_down"}
