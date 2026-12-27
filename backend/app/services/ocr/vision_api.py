import base64
import json
import mimetypes
import re
from contextlib import suppress
from pathlib import Path
from typing import Any

import httpx

from app.core.config import Settings
from app.services.ocr.base import OCRProvider
from app.services.ocr.prompt_builder import build_extraction_prompt
from app.services.ocr.schema import RawSheetExtraction, parse_raw_sheet_extraction
from app.services.settings_service import (
    EffectiveConfig,
    SettingsService,
    sanitize_urls_in_text,
    validate_ocr_base_url,
)

_fallback_to_json_object_keys: set[tuple[str, str, str]] = set()

_REPAIR_MESSAGE = (
    "上一次输出不是合法 JSON。请仅输出单个合法的 JSON 对象，不要包含解释或多余字符。"
)


def clear_structured_mode_cache() -> None:
    """Clear the process-level json_schema -> json_object fallback cache."""
    _fallback_to_json_object_keys.clear()


def reset_structured_mode_cache() -> None:
    """Reset the process-level json_schema -> json_object fallback cache."""
    clear_structured_mode_cache()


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


def _cfg_attr(config: EffectiveConfig | Settings, lower_name: str, upper_name: str, default: Any) -> Any:
    val = getattr(config, lower_name, None)
    if val is None:
        val = getattr(config, upper_name, default)
    return default if val is None else val


class VisionAPIOCRProvider(OCRProvider):
    name = "vision_api"

    def __init__(self, config: EffectiveConfig | Settings | None = None) -> None:
        resolved = config if config is not None else SettingsService.from_env_only()
        self.config = resolved
        self.api_base_url: str = str(
            _cfg_attr(resolved, "ocr_api_base_url", "OCR_API_BASE_URL", "https://api.openai.com/v1")
        ).strip()
        self.api_key: str = str(_cfg_attr(resolved, "ocr_api_key", "OCR_API_KEY", ""))
        self.model: str = str(_cfg_attr(resolved, "ocr_model", "OCR_MODEL", "gpt-4o-mini")).strip()
        self.timeout_seconds: int = int(
            _cfg_attr(resolved, "ocr_timeout_seconds", "OCR_TIMEOUT_SECONDS", 60)
        )
        self.structured_mode: str = str(
            _cfg_attr(resolved, "ocr_structured_mode", "OCR_STRUCTURED_MODE", "auto")
        ).strip()
        self.max_retries: int = max(
            0, int(_cfg_attr(resolved, "ocr_max_retries", "OCR_MAX_RETRIES", 1))
        )
        self.last_usage: dict[str, int | None] = {
            "prompt_tokens": None,
            "completion_tokens": None,
        }
        self.last_retry_count: int = 0

    def _record_usage(self, response: Any) -> None:
        usage = response.get("usage") if isinstance(response, dict) else None
        if not isinstance(usage, dict):
            return
        for key in ("prompt_tokens", "completion_tokens"):
            value = usage.get(key)
            if isinstance(value, int):
                self.last_usage[key] = (self.last_usage[key] or 0) + value

    async def extract(
        self, image_path: Path, vocab_terms: list[str] | None = None
    ) -> tuple[RawSheetExtraction, dict]:
        self.last_usage = {"prompt_tokens": None, "completion_tokens": None}
        self.last_retry_count = 0

        try:
            validate_ocr_base_url(self.api_base_url)
        except ValueError:
            raise ValueError("OCR 接口地址包含不安全的账号密码或查询参数，请管理员在系统设置中重新保存") from None
        try:
            return await self._extract(image_path, vocab_terms)
        except (httpx.HTTPError, httpx.InvalidURL, httpx.StreamError) as exc:
            # Preserve HTTP status and timeout types for callers.
            message = sanitize_urls_in_text(str(exc))
            if self.api_key:
                message = message.replace(self.api_key, "[REDACTED]")
            exc.args = (message,)
            raise exc from None

    async def _extract(self, image_path: Path, vocab_terms: list[str] | None) -> tuple[RawSheetExtraction, dict]:
        if not self.api_key:
            raise RuntimeError("未配置 OCR API Key")

        configured_mode = (self.structured_mode or "auto").strip().lower()
        if configured_mode not in {"auto", "json_schema", "json_object"}:
            raise ValueError(f"Unsupported OCR_STRUCTURED_MODE: {self.structured_mode}")

        base_url_norm = self.api_base_url.rstrip("/")
        cache_key = (base_url_norm, self.model, configured_mode)

        if configured_mode == "json_object" or (
            configured_mode == "auto" and cache_key in _fallback_to_json_object_keys
        ):
            mode = "json_object"
        else:
            mode = "json_schema"

        mime_type, _ = mimetypes.guess_type(str(image_path))
        if mime_type not in {"image/jpeg", "image/png", "image/webp"}:
            mime_type = "image/jpeg"

        b64 = base64.b64encode(image_path.read_bytes()).decode("ascii")
        data_url = f"data:{mime_type};base64,{b64}"

        url = f"{base_url_norm}/chat/completions"
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        terms = vocab_terms or []
        max_retries = self.max_retries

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

        attempts = 0
        repair_attempts = 0

        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            while True:
                body = {
                    "model": self.model,
                    "temperature": 0,
                    "response_format": _build_response_format(mode),
                    "messages": messages,
                }
                # Count each extra request even if the transport fails before a response.
                self.last_retry_count = attempts
                attempts += 1
                resp = await client.post(url, headers=headers, json=body)

                try:
                    resp.raise_for_status()
                except httpx.HTTPStatusError:
                    # Error responses can include billable usage, even on schema fallback.
                    with suppress(ValueError):
                        self._record_usage(resp.json())
                    if not (
                        configured_mode == "auto"
                        and mode == "json_schema"
                        and _is_schema_unsupported_error(resp)
                    ):
                        raise
                    _fallback_to_json_object_keys.add(cache_key)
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

                raw_response = resp.json()
                self._record_usage(raw_response)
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
                    "model": self.model,
                    "prompt_version": built.prompt_version,
                    "structured_mode_used": mode,
                    "usage": dict(self.last_usage),
                    "retry_count": self.last_retry_count,
                    "raw": raw_response,
                }
