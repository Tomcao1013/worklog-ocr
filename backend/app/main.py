from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api import admin, auth, files, finance, master_data
from app.core.config import settings
from app.core.database import Base, SessionLocal, engine
from app.core.seed import seed_default_master_data, seed_default_users


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Ensure upload & DB directories exist, create tables, seed defaults
    _ = settings.resolved_upload_dir
    _ = settings.resolved_database_url
    Base.metadata.create_all(bind=engine)
    db = SessionLocal()
    try:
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
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:4173",
        "http://127.0.0.1:4173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router, prefix="/api")
app.include_router(finance.router, prefix="/api")
app.include_router(admin.router, prefix="/api")
app.include_router(master_data.router, prefix="/api")
app.include_router(files.router, prefix="/api")


@app.get("/api/health")
def health_check() -> dict[str, str]:
    return {"status": "ok", "ocr_provider": settings.OCR_PROVIDER}
