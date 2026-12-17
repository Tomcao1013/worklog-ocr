import asyncio
import hashlib
from pathlib import Path

from app.services.ocr.base import OCRProvider, OCRRecord

_TEMPLATES: list[list[dict]] = [
    # Template 0: 6 rows, 1 low-confidence (0.72), 1 intra-image duplicate (E1002), shares E1001 with template 1
    [
        {"staff_name": "陈明", "staff_code": "E1001", "workload": 120.0, "unit": "件", "confidence": 0.98},
        {"staff_name": "林芳", "staff_code": "E1002", "workload": 95.5, "unit": "件", "confidence": 0.95},
        {"staff_name": "王磊", "staff_code": "E1003", "workload": 140.0, "unit": "件", "confidence": 0.72},
        {"staff_name": "赵雪", "staff_code": "E1004", "workload": 88.0, "unit": "件", "confidence": 0.93},
        {"staff_name": "林芳(晚)", "staff_code": "E1002", "workload": 32.0, "unit": "件", "confidence": 0.91},
        {"staff_name": "周涛", "staff_code": "E1005", "workload": 110.0, "unit": "件", "confidence": 0.97},
    ],
    # Template 1: 5 rows, 1 low-confidence (0.68), 1 workload == 0, shares E1001 with template 0
    [
        {"staff_name": "陈明", "staff_code": "E1001", "workload": 45.0, "unit": "件", "confidence": 0.96},
        {"staff_name": "吴婷", "staff_code": "E2001", "workload": 135.0, "unit": "件", "confidence": 0.94},
        {"staff_name": "徐阳", "staff_code": "E2002", "workload": 0.0, "unit": "件", "confidence": 0.92},
        {"staff_name": "孙丽", "staff_code": "E2003", "workload": 76.0, "unit": "件", "confidence": 0.68},
        {"staff_name": "马超", "staff_code": "E2004", "workload": 152.0, "unit": "件", "confidence": 0.99},
    ],
    # Template 2: 7 rows, 1 high workload (620.0), 1 low-confidence (0.78)
    [
        {"staff_name": "朱琳", "staff_code": "E3001", "workload": 108.0, "unit": "件", "confidence": 0.97},
        {"staff_name": "胡伟", "staff_code": "E3002", "workload": 620.0, "unit": "件", "confidence": 0.90},
        {"staff_name": "郭静", "staff_code": "E3003", "workload": 92.0, "unit": "件", "confidence": 0.95},
        {"staff_name": "何勇", "staff_code": "E3004", "workload": 114.0, "unit": "件", "confidence": 0.78},
        {"staff_name": "高敏", "staff_code": "E3005", "workload": 128.0, "unit": "件", "confidence": 0.96},
        {"staff_name": "罗杰", "staff_code": "E3006", "workload": 84.5, "unit": "件", "confidence": 0.94},
        {"staff_name": "郑洁", "staff_code": "E3007", "workload": 101.0, "unit": "件", "confidence": 0.98},
    ],
]


class MockOCRProvider(OCRProvider):
    name = "mock"

    def __init__(self, delay_seconds: float = 0.4) -> None:
        self.delay_seconds = delay_seconds

    async def extract(self, image_path: Path) -> tuple[list[OCRRecord], dict]:
        if self.delay_seconds > 0:
            await asyncio.sleep(self.delay_seconds)

        data = image_path.read_bytes()
        idx = hashlib.sha256(data).digest()[0] % len(_TEMPLATES)
        template = _TEMPLATES[idx]
        records = [OCRRecord(**item) for item in template]
        raw = {
            "provider": self.name,
            "template_index": idx,
            "records": [r.model_dump() for r in records],
        }
        return records, raw
