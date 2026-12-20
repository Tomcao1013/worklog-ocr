from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy.orm import Session

from app.api import admin, admin_settings, auth, files, finance, master_data
from app.core.config import settings
from app.core.database import Base, SessionLocal, engine, ensure_schema_columns, get_db
from app.core.seed import seed_default_master_data, seed_default_users
from app.services.ocr_recovery import recover_stuck_ocr_images
from app.services.settings_service import SettingsService


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings.validate_secret_key()
    # Ensure upload & DB directories exist, create tables, migrate columns, recover & seed
    _ = settings.resolved_upload_dir
    _ = settings.resolved_database_url
    Base.metadata.create_all(bind=engine)
    ensure_schema_columns(engine)
    db = SessionLocal()
    try:
        recover_stuck_ocr_images(db)
        seed_default_users(db)
        seed_default_master_data(db)
    finally:
        db.close()
    yield


app = FastAPI(
    title="Worklog OCR API",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router, prefix="/api")
app.include_router(finance.router, prefix="/api")
app.include_router(admin.router, prefix="/api")
app.include_router(admin_settings.router, prefix="/api")
app.include_router(master_data.router, prefix="/api")
app.include_router(files.router, prefix="/api")


@app.get("/api/health")
def health_check(db: Session = Depends(get_db)) -> dict[str, str]:
    return {"status": "ok", "ocr_provider": SettingsService.get_effective(db).ocr_provider}
