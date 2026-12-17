import base64
import json
import mimetypes
import re
from pathlib import Path

import httpx

from app.core.config import settings
from app.services.ocr.base import OCRProvider, OCRRecord

VISION_PROMPT = """你是一个严谨的财务单据 OCR 提取助手。请从图片中识别出所有工作人员的当天工作量明细。
请严格返回合法的 JSON 对象，不要包含额外解释，格式如下：
{
  "records": [
    {
      "staff_name": "姓名",
      "staff_code": "员工编号",
      "workload": 120.0,
      "unit": "件",
      "confidence": 0.95,
      "note": null
    }
  ]
}
要求：
1. workload 必须是数字（float/int）。
2. 如果无法确定某行字迹，请尽量给出识别结果并降低 confidence（0~1 之间）。
3. 如果单据没有单位列，unit 填 null。
"""


def _extract_json_payload(content: str) -> dict:
    cleaned = content.strip()
    fence_match = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", cleaned, re.IGNORECASE)
    if fence_match:
        cleaned = fence_match.group(1).strip()
    return json.loads(cleaned)


class VisionAPIOCRProvider(OCRProvider):
    name = "vision_api"

    async def extract(self, image_path: Path) -> tuple[list[OCRRecord], dict]:
        if not settings.OCR_API_KEY:
            raise RuntimeError("未配置 OCR_API_KEY，无法调用 vision_api 识别引擎")

        mime_type, _ = mimetypes.guess_type(str(image_path))
        if mime_type not in {"image/jpeg", "image/png", "image/webp"}:
            mime_type = "image/jpeg"

        b64 = base64.b64encode(image_path.read_bytes()).decode("ascii")
        data_url = f"data:{mime_type};base64,{b64}"

        url = f"{settings.OCR_API_BASE_URL.rstrip('/')}/chat/completions"
        headers = {
            "Authorization": f"Bearer {settings.OCR_API_KEY}",
            "Content-Type": "application/json",
        }
        body = {
            "model": settings.OCR_MODEL,
            "temperature": 0,
            "response_format": {"type": "json_object"},
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": VISION_PROMPT},
                        {"type": "image_url", "image_url": {"url": data_url}},
                    ],
                }
            ],
        }

        async with httpx.AsyncClient(timeout=settings.OCR_TIMEOUT_SECONDS) as client:
            resp = await client.post(url, headers=headers, json=body)
            resp.raise_for_status()
            raw_response = resp.json()

        content = raw_response["choices"][0]["message"]["content"]
        parsed = _extract_json_payload(content)
        raw_records = parsed.get("records", [])
        if not isinstance(raw_records, list):
            raise TypeError("Vision API 返回的 records 字段不是数组")

        records = [OCRRecord(**item) for item in raw_records]
        return records, {"provider": self.name, "model": settings.OCR_MODEL, "raw": raw_response}
