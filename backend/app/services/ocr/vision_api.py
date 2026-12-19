import base64
import json
import mimetypes
import re
from pathlib import Path

import httpx

from app.core.config import settings
from app.services.ocr.base import OCRProvider
from app.services.ocr.prompt_builder import build_extraction_prompt
from app.services.ocr.schema import RawSheetExtraction, parse_raw_sheet_extraction

_fallback_to_json_object: bool = False

_REPAIR_MESSAGE = (
    "上一次输出不是合法 JSON。请仅输出单个合法的 JSON 对象，不要包含解释或多余字符。"
)


def reset_structured_mode_cache() -> None:
    """Reset the process-level json_schema -> json_object fallback cache."""
    global _fallback_to_json_object
    _fallback_to_json_object = False


def _extract_json_payload(content: str) -> dict:
    cleaned = content.strip()
    fence_match = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", cleaned, re.IGNORECASE)
    if fence_match:
        cleaned = fence_match.group(1).strip()
    parsed = json.loads(cleaned)
    if not isinstance(parsed, dict):
        raise TypeError("Vision API 返回的 JSON 不是对象")
    return parsed


def _build_response_format(mode: str) -> dict:
    if mode == "json_schema":
        return {
            "type": "json_schema",
            "json_schema": {
                "name": "raw_sheet_extraction",
                "strict": True,
                "schema": RawSheetExtraction.model_json_schema(),
            },
        }
    return {"type": "json_object"}


def _is_schema_unsupported_error(resp: httpx.Response) -> bool:
    if resp.status_code not in {400, 422}:
        return False
    body_lower = resp.text.lower()
    return "response_format" in body_lower or "json_schema" in body_lower


class VisionAPIOCRProvider(OCRProvider):
    name = "vision_api"

    async def extract(
        self, image_path: Path, vocab_terms: list[str] | None = None
    ) -> tuple[RawSheetExtraction, dict]:
        global _fallback_to_json_object

        if not settings.OCR_API_KEY:
            raise RuntimeError("未配置 OCR_API_KEY，无法调用 vision_api 识别引擎")

        configured_mode = (settings.OCR_STRUCTURED_MODE or "auto").strip().lower()
        if configured_mode not in {"auto", "json_schema", "json_object"}:
            raise ValueError(f"Unsupported OCR_STRUCTURED_MODE: {settings.OCR_STRUCTURED_MODE}")

        if configured_mode == "json_object" or (
            configured_mode == "auto" and _fallback_to_json_object
        ):
            mode = "json_object"
        else:
            mode = "json_schema"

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
        terms = vocab_terms or []
        max_retries = max(0, int(settings.OCR_MAX_RETRIES))

        built = build_extraction_prompt(terms, include_schema_hint=(mode == "json_object"))
        messages: list[dict] = [
            {"role": "system", "content": built.system_prompt},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": built.user_prompt},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            },
        ]

        fallback_attempted = False
        repair_attempts = 0

        async with httpx.AsyncClient(timeout=settings.OCR_TIMEOUT_SECONDS) as client:
            while True:
                body = {
                    "model": settings.OCR_MODEL,
                    "temperature": 0,
                    "response_format": _build_response_format(mode),
                    "messages": messages,
                }
                resp = await client.post(url, headers=headers, json=body)

                if (
                    configured_mode == "auto"
                    and mode == "json_schema"
                    and not fallback_attempted
                    and _is_schema_unsupported_error(resp)
                ):
                    _fallback_to_json_object = True
                    fallback_attempted = True
                    mode = "json_object"
                    built = build_extraction_prompt(terms, include_schema_hint=True)
                    messages = [
                        {"role": "system", "content": built.system_prompt},
                        {
                            "role": "user",
                            "content": [
                                {"type": "text", "text": built.user_prompt},
                                {"type": "image_url", "image_url": {"url": data_url}},
                            ],
                        },
                    ]
                    continue

                resp.raise_for_status()
                raw_response = resp.json()
                content = raw_response["choices"][0]["message"]["content"]

                try:
                    parsed = _extract_json_payload(content)
                except json.JSONDecodeError:
                    if repair_attempts >= max_retries:
                        raise
                    repair_attempts += 1
                    messages = [
                        *messages,
                        {"role": "assistant", "content": content},
                        {"role": "user", "content": _REPAIR_MESSAGE},
                    ]
                    continue

                extracted = parse_raw_sheet_extraction(parsed)
                return extracted, {
                    "provider": self.name,
                    "model": settings.OCR_MODEL,
                    "prompt_version": built.prompt_version,
                    "structured_mode_used": mode,
                    "raw": raw_response,
                }
