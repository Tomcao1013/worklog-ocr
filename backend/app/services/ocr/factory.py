from app.core.config import settings
from app.services.ocr.base import OCRProvider
from app.services.ocr.mock import MockOCRProvider
from app.services.ocr.vision_api import VisionAPIOCRProvider


def get_ocr_provider() -> OCRProvider:
    provider_name = (settings.OCR_PROVIDER or "mock").strip().lower()
    if provider_name == "vision_api":
        return VisionAPIOCRProvider()
    return MockOCRProvider()
