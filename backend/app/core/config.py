from pathlib import Path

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
        env_file=(ROOT_DIR / ".env", BACKEND_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_ENV: str = "development"
    SECRET_KEY: str = DEFAULT_SECRET_KEY
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 720

    APP_CONFIG_ENC_KEY: str = ""
    CORS_ORIGINS: str = (
        "http://localhost:5173,http://127.0.0.1:5173,"
        "http://localhost:4173,http://127.0.0.1:4173"
    )
    SEED_DEMO: bool = False

    DATABASE_URL: str = "sqlite:///../storage/data/worklog.db"
    UPLOAD_DIR: str = "../storage/uploads"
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

    @property
    def cors_origins_list(self) -> list[str]:
        return [o.strip() for o in self.CORS_ORIGINS.split(",") if o.strip()]

    def validate_secret_key(self) -> None:
        if (
            self.APP_ENV.strip().lower() != "development"
            and self.SECRET_KEY.strip() in _PLACEHOLDER_SECRET_KEYS
        ):
            raise RuntimeError(
                "SECRET_KEY must be set to a strong non-default value when APP_ENV != 'development'"
            )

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
