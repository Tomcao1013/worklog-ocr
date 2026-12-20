import json
from typing import Any

from fastapi import Request
from sqlalchemy.orm import Session

from app.models import AuditLog

_SENSITIVE_KEY_TOKENS = (
    "password",
    "api_key",
    "ocr.api_key",
    "token",
    "secret",
    "encrypted_value",
)


def _is_sensitive_key(key: str) -> bool:
    low = key.lower()
    return any(tok in low for tok in _SENSITIVE_KEY_TOKENS)


def redact_sensitive(data: Any) -> Any:
    if isinstance(data, dict):
        result: dict[str, Any] = {}
        for k, v in data.items():
            ks = str(k)
            if _is_sensitive_key(ks):
                result[ks] = "***REDACTED***"
            else:
                result[ks] = redact_sensitive(v)
        return result
    if isinstance(data, list):
        return [redact_sensitive(item) for item in data]
    if isinstance(data, tuple):
        return [redact_sensitive(item) for item in data]
    return data


def _extract_ip(request: Request | None) -> str | None:
    if request is None:
        return None
    xff = request.headers.get("x-forwarded-for")
    if xff:
        first = xff.split(",")[0].strip()
        if first:
            return first[:64]
    if request.client and request.client.host:
        return str(request.client.host)[:64]
    return None


def log_audit(
    db: Session,
    *,
    actor_id: int | None,
    action: str,
    resource_type: str,
    resource_id: str | int | None = None,
    summary: str = "",
    diff: Any = None,
    request: Request | None = None,
) -> AuditLog:
    diff_json: str | None = None
    if diff is not None:
        safe_diff = redact_sensitive(diff)
        diff_json = json.dumps(safe_diff, ensure_ascii=False, default=str)

    entry = AuditLog(
        actor_id=actor_id,
        action=action,
        resource_type=resource_type,
        resource_id=str(resource_id) if resource_id is not None else None,
        summary=summary[:255],
        diff_json=diff_json,
        ip_address=_extract_ip(request),
    )
    db.add(entry)
    db.flush()
    return entry
