import re
import time

import httpx
from fastapi import APIRouter, Depends, Request
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import require_admin
from app.models import User
from app.schemas import (
    OCRTestRequest,
    OCRTestResponse,
    SettingsResponse,
    SettingsUpdateRequest,
)
from app.services.settings_service import ENV_ONLY_SETTINGS, SettingsService

router = APIRouter(prefix="/admin/settings", tags=["admin-settings"])

_BEARER_RE = re.compile(r"Bearer\s+\S+", re.IGNORECASE)

_JSON_SCHEMA_PING_FORMAT = {
    "type": "json_schema",
    "json_schema": {
        "name": "ping",
        "strict": True,
        "schema": {
            "type": "object",
            "properties": {"ok": {"type": "boolean"}},
            "required": ["ok"],
            "additionalProperties": False,
        },
    },
}

_JSON_OBJECT_FORMAT = {"type": "json_object"}

_PROBE_MESSAGES = [
    {"role": "system", "content": "Return JSON only."},
    {"role": "user", "content": 'Respond with {"ok": true} in JSON.'},
]


def _sanitize_message(text: str, api_key: str) -> str:
    cleaned = text or ""
    if api_key:
        cleaned = cleaned.replace(api_key, "***")
    cleaned = _BEARER_RE.sub("Bearer ***", cleaned)
    cleaned = " ".join(cleaned.split())
    if len(cleaned) > 300:
        cleaned = cleaned[:297] + "..."
    return cleaned


def _extract_error_detail(resp: httpx.Response, api_key: str) -> str:
    detail = ""
    try:
        data = resp.json()
        if isinstance(data, dict):
            err = data.get("error")
            if isinstance(err, dict) and err.get("message"):
                detail = str(err["message"])
            elif isinstance(err, str):
                detail = err
            elif data.get("detail"):
                detail = str(data["detail"])
            elif data.get("message"):
                detail = str(data["message"])
    except ValueError:
        detail = ""
    if not detail:
        detail = (resp.text or "").strip()
    return _sanitize_message(detail, api_key) or f"HTTP {resp.status_code}"


@router.get("", response_model=SettingsResponse)
def get_settings(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
) -> SettingsResponse:
    return SettingsResponse(
        items=SettingsService.get_public_items(db),
        env_only=ENV_ONLY_SETTINGS,
    )


@router.put("", response_model=SettingsResponse)
def update_settings(
    body: SettingsUpdateRequest,
    request: Request,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
) -> SettingsResponse:
    items = SettingsService.update_many(
        db,
        [item.model_dump() for item in body.items],
        actor_id=admin.id,
        request=request,
    )
    return SettingsResponse(items=items, env_only=ENV_ONLY_SETTINGS)


@router.post("/ocr/test", response_model=OCRTestResponse)
def test_ocr_connection(
    body: OCRTestRequest,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
) -> OCRTestResponse:
    eff = SettingsService.get_effective(db)

    provider = (
        body.provider.strip()
        if body.provider is not None and body.provider.strip()
        else eff.ocr_provider
    )
    api_base_url = (
        body.api_base_url.strip()
        if body.api_base_url is not None and body.api_base_url.strip()
        else eff.ocr_api_base_url
    )
    if body.clear_api_key:
        api_key = ""
    else:
        api_key = (body.api_key or "").strip() or eff.ocr_api_key
    model = (
        body.model.strip()
        if body.model is not None and body.model.strip()
        else eff.ocr_model
    )
    structured_mode = (
        body.structured_mode.strip().lower()
        if body.structured_mode is not None and body.structured_mode.strip()
        else (eff.ocr_structured_mode or "auto").strip().lower()
    )
    raw_timeout = (
        body.timeout_seconds if body.timeout_seconds is not None else eff.ocr_timeout_seconds
    )
    timeout_seconds = max(1, min(int(raw_timeout), 10))

    if provider == "mock":
        return OCRTestResponse(
            ok=True,
            provider="mock",
            model=model,
            latency_ms=0,
            structured_mode_used="mock",
            json_schema_supported=True,
            message="模拟服务可用",
        )

    if provider != "vision_api":
        return OCRTestResponse(
            ok=False,
            provider=provider,
            model=model,
            latency_ms=0,
            message=f"不支持的识别服务：{provider}",
        )

    if not api_key:
        return OCRTestResponse(
            ok=False,
            provider="vision_api",
            model=model,
            latency_ms=0,
            message="未配置 OCR API Key",
        )

    if not api_base_url:
        return OCRTestResponse(
            ok=False,
            provider="vision_api",
            model=model,
            latency_ms=0,
            message="未配置 OCR API Base URL",
        )

    if structured_mode not in ("auto", "json_schema", "json_object"):
        return OCRTestResponse(
            ok=False,
            provider="vision_api",
            model=model,
            latency_ms=0,
            message=f"不支持的结构化输出模式: {structured_mode}",
        )

    url = f"{api_base_url.rstrip('/')}/chat/completions"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    def _build_payload(response_format: dict) -> dict:
        return {
            "model": model,
            "temperature": 0,
            "max_tokens": 16,
            "response_format": response_format,
            "messages": _PROBE_MESSAGES,
        }

    start = time.monotonic()
    try:
        with httpx.Client(timeout=timeout_seconds) as client:
            if structured_mode in ("auto", "json_schema"):
                resp = client.post(
                    url,
                    headers=headers,
                    json=_build_payload(_JSON_SCHEMA_PING_FORMAT),
                )
                latency_ms = int((time.monotonic() - start) * 1000)

                if resp.status_code == 200:
                    return OCRTestResponse(
                        ok=True,
                        provider="vision_api",
                        model=model,
                        latency_ms=latency_ms,
                        structured_mode_used="json_schema",
                        json_schema_supported=True,
                        message="连接成功，模型支持 json_schema 严格结构化输出",
                    )

                if resp.status_code in (400, 422) and structured_mode == "auto":
                    retry_resp = client.post(
                        url,
                        headers=headers,
                        json=_build_payload(_JSON_OBJECT_FORMAT),
                    )
                    latency_ms = int((time.monotonic() - start) * 1000)
                    if retry_resp.status_code == 200:
                        return OCRTestResponse(
                            ok=True,
                            provider="vision_api",
                            model=model,
                            latency_ms=latency_ms,
                            structured_mode_used="json_object",
                            json_schema_supported=False,
                            message="连接成功（已自动回退到 json_object 模式）",
                        )
                    detail = _extract_error_detail(retry_resp, api_key)
                    return OCRTestResponse(
                        ok=False,
                        provider="vision_api",
                        model=model,
                        latency_ms=latency_ms,
                        structured_mode_used="json_object",
                        json_schema_supported=False,
                        message=f"接口返回 HTTP {retry_resp.status_code}: {detail}",
                    )

                detail = _extract_error_detail(resp, api_key)
                return OCRTestResponse(
                    ok=False,
                    provider="vision_api",
                    model=model,
                    latency_ms=latency_ms,
                    structured_mode_used="json_schema",
                    json_schema_supported=False if resp.status_code in (400, 422) else None,
                    message=f"接口返回 HTTP {resp.status_code}: {detail}",
                )

            resp = client.post(
                url,
                headers=headers,
                json=_build_payload(_JSON_OBJECT_FORMAT),
            )
            latency_ms = int((time.monotonic() - start) * 1000)
            if resp.status_code == 200:
                return OCRTestResponse(
                    ok=True,
                    provider="vision_api",
                    model=model,
                    latency_ms=latency_ms,
                    structured_mode_used="json_object",
                    json_schema_supported=None,
                    message="连接成功（json_object 模式）",
                )
            detail = _extract_error_detail(resp, api_key)
            return OCRTestResponse(
                ok=False,
                provider="vision_api",
                model=model,
                latency_ms=latency_ms,
                structured_mode_used="json_object",
                json_schema_supported=None,
                message=f"接口返回 HTTP {resp.status_code}: {detail}",
            )
    except httpx.TimeoutException:
        latency_ms = int((time.monotonic() - start) * 1000)
        return OCRTestResponse(
            ok=False,
            provider="vision_api",
            model=model,
            latency_ms=latency_ms,
            message=f"连接超时（>{timeout_seconds}s）",
        )
    except httpx.HTTPError as exc:
        latency_ms = int((time.monotonic() - start) * 1000)
        return OCRTestResponse(
            ok=False,
            provider="vision_api",
            model=model,
            latency_ms=latency_ms,
            message=f"网络请求失败: {_sanitize_message(str(exc), api_key)}",
        )
    except (ValueError, OSError) as exc:
        latency_ms = int((time.monotonic() - start) * 1000)
        return OCRTestResponse(
            ok=False,
            provider="vision_api",
            model=model,
            latency_ms=latency_ms,
            message=f"探测失败: {_sanitize_message(str(exc), api_key)}",
        )
