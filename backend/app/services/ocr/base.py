from abc import ABC, abstractmethod
from pathlib import Path

from pydantic import BaseModel

from app.services.ocr.schema import RawSheetExtraction


# Temporary compatibility export until Task 4 updates mock.py, vision_api.py, and __init__.py.
class OCRRecord(BaseModel):
    staff_name: str
    staff_code: str
    workload: float
    unit: str | None = None
    confidence: float | None = None
    note: str | None = None


class OCRProvider(ABC):
    name: str

    @abstractmethod
    async def extract(
        self, image_path: Path, vocab_terms: list[str] | None = None
    ) -> tuple[RawSheetExtraction, dict]:
        """Extract three-tier raw sheet data and raw payload from an upright processed image."""
