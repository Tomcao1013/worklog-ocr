from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parents[2]
ROOT_DIR = BACKEND_DIR.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(ROOT_DIR / ".env", BACKEND_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_ENV: str = "development"
    SECRET_KEY: str = "dev-secret-key-change-me-in-production-worklog-ocr-2026"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 720

    DATABASE_URL: str = "sqlite:///../storage/data/worklog.db"
    UPLOAD_DIR: str = "../storage/uploads"

    OCR_PROVIDER: str = "mock"
    OCR_API_BASE_URL: str = "https://api.openai.com/v1"
    OCR_API_KEY: str = ""
    OCR_MODEL: str = "gpt-4o-mini"
    OCR_TIMEOUT_SECONDS: int = 60
    OCR_IMAGE_MAX_EDGE: int = 2560
    OCR_STRUCTURED_MODE: str = "auto"
    OCR_MAX_RETRIES: int = 1
    OCR_DEFAULT_UNIT: str = "条"

    WORKLOAD_HIGH_WARNING_THRESHOLD: float = 500.0
    OCR_LOW_CONFIDENCE_THRESHOLD: float = 0.85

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


settings = Settings()
