from abc import ABC, abstractmethod
from pathlib import Path

from pydantic import BaseModel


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
    async def extract(self, image_path: Path) -> tuple[list[OCRRecord], dict]:
        """Extract structured work records and raw response payload from an image."""
