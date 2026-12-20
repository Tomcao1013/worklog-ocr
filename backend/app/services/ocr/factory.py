from sqlalchemy.orm import Session

from app.core.config import Settings
from app.services.ocr.base import OCRProvider
from app.services.ocr.mock import MockOCRProvider
from app.services.ocr.vision_api import VisionAPIOCRProvider
from app.services.settings_service import EffectiveConfig, SettingsService


def get_ocr_provider(
    config: EffectiveConfig | Settings | None = None,
    db: Session | None = None,
) -> OCRProvider:
    resolved = (
        config
        if config is not None
        else (SettingsService.get_effective(db) if db is not None else SettingsService.from_env_only())
    )
    raw_provider = getattr(resolved, "ocr_provider", None)
    if raw_provider is None:
        raw_provider = getattr(resolved, "OCR_PROVIDER", "mock")
    provider_name = (raw_provider or "").strip().lower()
    if provider_name == "vision_api":
        return VisionAPIOCRProvider(config=resolved)
    if provider_name == "mock":
        return MockOCRProvider()
    raise ValueError(f"Unsupported OCR provider: {raw_provider}")
