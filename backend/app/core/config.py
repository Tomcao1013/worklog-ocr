import os
from pathlib import Path
from typing import Any

from cryptography.fernet import Fernet
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parents[2]
ROOT_DIR = BACKEND_DIR.parent

DEFAULT_SECRET_KEY = "dev-secret-key-change-me-in-production-worklog-ocr-2026"
_PLACEHOLDER_SECRET_KEYS = {
    "",
    DEFAULT_SECRET_KEY,
    "change-me-in-production-use-a-long-random-string",
}


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file_encoding="utf-8",
        extra="ignore",
    )

    def __init__(self, **values: Any) -> None:
        # Later files override earlier ones. Respect explicit _env_file=None in tests.
        files = [ROOT_DIR / ".env", BACKEND_DIR / ".env"]
        if external := os.environ.get("WORKLOG_ENV_FILE"):
            files.append(Path(external))
        values.setdefault("_env_file", files)
        super().__init__(**values)

    APP_ENV: str = "development"
    SECRET_KEY: str = DEFAULT_SECRET_KEY
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 720

    APP_CONFIG_ENC_KEY: str = ""
    CORS_ORIGINS: str = (
        "http://localhost:5173,http://127.0.0.1:5173,"
        "http://localhost:4173,http://127.0.0.1:4173"
    )
    SEED_DEMO: bool = False
    INIT_ADMIN_PASSWORD: str = ""
    TRUST_PROXY_HEADERS: bool = False
    LOGIN_RATE_LIMIT_MAX_ATTEMPTS: int = Field(default=10, gt=0)
    LOGIN_RATE_LIMIT_WINDOW_SECONDS: int = Field(default=300, gt=0)
    LOGIN_RATE_LIMIT_LOCKOUT_SECONDS: int = Field(default=300, gt=0)

    DATABASE_URL: str = "sqlite:///../storage/data/worklog.db"
    UPLOAD_DIR: str = "../storage/uploads"
    FRONTEND_DIST_DIR: str = ""
    EMPLOYEE_DB_PATH: str = "app/data/employee-db.xls"

    OCR_PROVIDER: str = "mock"
    OCR_API_BASE_URL: str = "https://api.openai.com/v1"
    OCR_API_KEY: str = ""
    OCR_MODEL: str = "gpt-4o-mini"
    OCR_TIMEOUT_SECONDS: int = 60
    OCR_IMAGE_MAX_EDGE: int = 2560
    OCR_STRUCTURED_MODE: str = "auto"
    OCR_MAX_RETRIES: int = 1
    OCR_DEFAULT_UNIT: str = "条"
    OCR_PRICE_INPUT_PER_MTOK: float = Field(default=0.0, ge=0, le=10000)
    OCR_PRICE_OUTPUT_PER_MTOK: float = Field(default=0.0, ge=0, le=10000)

    WORKLOAD_HIGH_WARNING_THRESHOLD: float = 500.0
    OCR_LOW_CONFIDENCE_THRESHOLD: float = 0.85
    MAX_REASONABLE_PRICE: float = 50.0
    PRICE_TOLERANCE: float = 0.01
    QTY_TOLERANCE: float = 0.01
    LOW_RES_SHORT_EDGE: int = 900
    AUTO_VERIFY_GREEN: bool = True

    MAX_IMAGE_BYTES: int = 15 * 1024 * 1024
    EXPORT_DEFAULT_FORMAT: str = "xlsx"
    BACKUP_INTERVAL_DAYS: int = Field(default=7, ge=1, le=365)

    @property
    def cors_origins_list(self) -> list[str]:
        return [o.strip() for o in self.CORS_ORIGINS.split(",") if o.strip()]

    @property
    def requires_production_security(self) -> bool:
        return self.APP_ENV.strip().lower() != "development"


    def validate_secret_key(self) -> None:
        key = self.SECRET_KEY.strip()
        if self.requires_production_security and (key in _PLACEHOLDER_SECRET_KEYS or len(key) < 32):
            raise RuntimeError(
                "SECRET_KEY must be a non-default value of at least 32 characters in production"
            )

    def validate_production_security(self) -> None:
        if not self.requires_production_security:
            return
        self.validate_secret_key()
        try:
            Fernet(self.APP_CONFIG_ENC_KEY.strip().encode())
        except ValueError as exc:
            raise RuntimeError(
                "APP_CONFIG_ENC_KEY must be a valid 32-byte url-safe base64 Fernet key"
            ) from exc

    @property
    def resolved_frontend_dist_dir(self) -> Path | None:
        candidates = [ROOT_DIR / "frontend_dist", ROOT_DIR / "frontend" / "dist"]
        if self.FRONTEND_DIST_DIR:
            candidates.insert(0, BACKEND_DIR / self.FRONTEND_DIST_DIR)
        for directory in candidates:
            if (directory / "index.html").is_file():
                return directory.resolve()
        return None

    @property
    def resolved_app_version(self) -> str:
        try:
            return (ROOT_DIR / "VERSION").read_text(encoding="utf-8").strip() or "dev"
        except FileNotFoundError:
            return "dev"

    @property
    def resolved_database_url(self) -> str:
        url = self.DATABASE_URL
        if url.startswith("sqlite:///") and url != "sqlite:///:memory:":
            raw_path = url[len("sqlite:///") :]
            p = Path(raw_path)
            if not p.is_absolute():
                p = (BACKEND_DIR / p).resolve()
            p.parent.mkdir(parents=True, exist_ok=True)
            return f"sqlite:///{p}"
        return url

    @property
    def resolved_upload_dir(self) -> Path:
        p = Path(self.UPLOAD_DIR)
        if not p.is_absolute():
            p = (BACKEND_DIR / p).resolve()
        p.mkdir(parents=True, exist_ok=True)
        return p

    @property
    def resolved_employee_db_path(self) -> Path:
        p = Path(self.EMPLOYEE_DB_PATH)
        if not p.is_absolute():
            p = (BACKEND_DIR / p).resolve()
        return p


settings = Settings()
