from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import case, inspect, select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.api import admin, admin_settings, auth, files, finance, master_data, system
from app.core.config import settings
from app.core.database import Base, SessionLocal, engine, ensure_schema_columns, get_db
from app.core.seed import seed_default_master_data, seed_default_users
from app.models import (
    AppSetting,
    Submission,
    SubmissionReviewEvent,
    User,
    UserGuideProgress,
)
from app.services.ocr_recovery import recover_stuck_ocr_images
from app.services.settings_service import SettingsService


def backfill_user_guide_progress(db: Session, *, is_existing_db: bool) -> None:
    # 先原子认领迁移；回填失败时标记随事务一起回滚。
    marker = sqlite_insert(AppSetting).values(key="migration.user_guide_progress_v1", value_json="1")
    if db.scalar(marker.on_conflict_do_nothing().returning(AppSetting.key)) is None or not is_existing_db:
        return

    uploaded = User.id.in_(select(Submission.uploader_id))
    reviewed = User.id.in_(select(Submission.reviewer_id)) | User.id.in_(
        select(SubmissionReviewEvent.actor_id).where(SubmissionReviewEvent.action.in_(("approve", "reject")))
    )
    completed = ((User.role == "finance") & uploaded) | ((User.role == "admin") & reviewed)
    db.execute(sqlite_insert(UserGuideProgress).from_select(
        ["user_id", "role", "step"],
        select(User.id, User.role, case((completed, "completed"), else_="started")),
    ))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings.validate_production_security()
    # Ensure upload & DB directories exist, create tables, migrate columns, recover & seed
    _ = settings.resolved_upload_dir
    _ = settings.resolved_database_url
    is_existing_db = not set(inspect(engine).get_table_names()).isdisjoint(Base.metadata.tables)
    Base.metadata.create_all(bind=engine)
    ensure_schema_columns(engine)
    db = SessionLocal()
    try:
        with db.begin():
            backfill_user_guide_progress(db, is_existing_db=is_existing_db)
        recover_stuck_ocr_images(db)
        seed_default_users(db)
        seed_default_master_data(db, is_existing_db=is_existing_db)
    finally:
        db.close()
    with system.runtime(_app):
        yield


app = FastAPI(
    title="Worklog OCR API",
    version=settings.resolved_app_version,
    lifespan=lifespan,
)

app.middleware("http")(system.maintenance)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router, prefix="/api", dependencies=[Depends(system.remember_auth_actor)])
for router in (finance.router, admin.router, admin_settings.router, master_data.router, files.router):
    app.include_router(router, prefix="/api", dependencies=[Depends(system.remember_actor)])
app.include_router(system.router, prefix="/api")


@app.get("/api/health")
def health_check(request: Request, db: Session = Depends(get_db)) -> dict[str, str | bool]:
    provider = SettingsService.get_effective(db).ocr_provider
    return {
        "status": "ok",
        "draining": bool(getattr(getattr(request.app.state, "system", None), "draining", False)),
        "ocr_provider": provider,
        "is_mock_mode": provider == "mock",
        "version": settings.resolved_app_version,
    }


def mount_frontend_static(app: FastAPI, dist_dir: Path | None) -> None:
    if dist_dir is None:
        return
    root = dist_dir.resolve()
    index = (root / "index.html").resolve()
    if not index.is_relative_to(root) or not index.is_file():
        return

    assets = (root / "assets").resolve()
    if assets.is_relative_to(root) and assets.is_dir():
        app.mount("/assets", StaticFiles(directory=assets), name="assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    def serve_frontend(full_path: str) -> FileResponse:
        if full_path == "api" or full_path.startswith("api/"):
            raise HTTPException(status_code=404)

        # Avoid resolving absolute, UNC or drive-qualified request paths on Windows.
        relative = Path(full_path)
        if not relative.anchor and ".." not in relative.parts and ":" not in full_path:
            try:
                target = (root / relative).resolve()
                if target.is_relative_to(root) and target.is_file():
                    return FileResponse(target)
            except (OSError, RuntimeError, ValueError):
                # Invalid filenames and symlink loops cannot be static files.
                pass
        return FileResponse(index)


mount_frontend_static(app, settings.resolved_frontend_dist_dir)
