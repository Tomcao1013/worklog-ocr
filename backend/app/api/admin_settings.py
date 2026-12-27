import json
import time
from decimal import Decimal
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import event, select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db
from app.core.deps import require_admin
from app.models import AppSetting, AuditLog, User, WorkRecord
from app.schemas import (
    OCRTestRequest,
    OCRTestResponse,
    SettingsItemOut,
    SettingsUpdateRequest,
)
from app.schemas import SettingsResponse as BaseSettingsResponse
from app.services.audit import log_audit, sanitize_audit_payload, sanitize_audit_summary
from app.services.settings_service import (
    ENV_ONLY_SETTINGS,
    SETTING_SPECS,
    SettingsService,
    mask_secret,
    sanitize_url_for_display,
    validate_ocr_base_url,
)

router = APIRouter(prefix="/admin/settings", tags=["admin-settings"])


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


class PublicSetting(SettingsItemOut):
    fallback_value: Any
    fallback_source: Literal["env", "default"]
    needs_url_resave: bool = False


class SettingsResponse(BaseSettingsResponse):
    items: list[PublicSetting]


def _public_settings(items: list[dict[str, Any]]) -> SettingsResponse:
    for item in items:
        spec = SETTING_SPECS[item["key"]]
        value, source = SettingsService._resolve_value_and_source(spec, None)
        if spec.key == "ocr.api_base_url":
            value = sanitize_url_for_display(value or "")
        if not spec.is_secret and isinstance(value, str):
            value = sanitize_audit_summary(value)
        item["fallback_value"] = mask_secret(value) if spec.is_secret else value
        item["fallback_source"] = source
    return SettingsResponse(items=items, env_only=ENV_ONLY_SETTINGS)


class ThresholdDraft(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    ocr_low_confidence_threshold: float | None = Field(None, ge=0, le=1)
    workload_high_warning_threshold: float | None = Field(None, ge=0.01, le=1_000_000)
    max_reasonable_price: float | None = Field(None, ge=0.01, le=100_000)

    @model_validator(mode="before")
    @classmethod
    def unwrap_settings(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        values = data.get("draft_values", data)
        if not isinstance(values, dict):
            return values
        return {
            k.split(".")[-1] if k in SETTING_SPECS else k: v
            for k, v in values.items()
            if "draft_values" not in data or k.split(".")[-1] in cls.model_fields
        }


@router.post("/simulate-impact")
def simulate_impact(
    body: ThresholdDraft,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
) -> dict[str, int]:
    current = SettingsService.get_effective(db)
    sample = db.execute(
        select(WorkRecord.confidence, WorkRecord.quantity, WorkRecord.unit_price)
        .order_by(WorkRecord.created_at.desc(), WorkRecord.id.desc()).limit(500)
    ).all()
    thresholds = {k: getattr(current, k) for k in ThresholdDraft.model_fields}

    def hits(values: dict[str, float]) -> int:
        low = values["ocr_low_confidence_threshold"]
        high = values["workload_high_warning_threshold"]
        price = Decimal(str(values["max_reasonable_price"]))
        return sum(
            (confidence is not None and confidence < low)
            + (quantity is not None and quantity > high)
            + (unit_price is not None and unit_price > price)
            for confidence, quantity, unit_price in sample
        )

    before = hits(thresholds)
    after = hits(thresholds | body.model_dump(exclude_none=True))
    return {"current_hits": before, "proposed_hits": after, "delta": after - before,
            "sample_size": len(sample)}


@router.get("", response_model=SettingsResponse)
def get_settings(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
) -> SettingsResponse:
    return _public_settings(SettingsService.get_public_items(db))


def _ocr_snapshot(db: Session) -> dict[str, AppSetting]:
    stmt = select(AppSetting).where(AppSetting.key.like("ocr.%")).execution_options(populate_existing=True)
    return {row.key: row for row in db.scalars(stmt)}


def _check_ocr_url(url: str) -> None:
    try:
        validate_ocr_base_url(url)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


def _resolve_ocr_target(
    rows: dict[str, AppSetting], draft: dict[str, Any], clear: set[str]
) -> tuple[str, str]:
    url_spec = SETTING_SPECS["ocr.api_base_url"]
    key_spec = SETTING_SPECS["ocr.api_key"]
    resolve = SettingsService._resolve_value_and_source
    current, url_source = resolve(url_spec, rows.get(url_spec.key))
    default, _ = resolve(url_spec, None)
    target = default if "api_base_url" in clear else draft.get("api_base_url", current)
    target = ("" if target is None else str(target)).strip().rstrip("/")
    _check_ocr_url(target)

    key = str(draft["api_key"]).strip() if draft.get("api_key") is not None else ""
    if key and "api_key" not in clear:
        source = "draft"
    else:
        row = None if "api_key" in clear else rows.get(key_spec.key)
        key, source = resolve(key_spec, row)
        if not key:
            source = "none"

    if source == "env" and target != default.strip().rstrip("/"):
        raise HTTPException(400, "环境变量中的 API Key 仅限用于默认接口地址，自定义接口地址必须显式提供独立的 API Key")
    repairing_url = (
        url_source == "db" and "api_base_url" in draft and "api_base_url" not in clear
        and target != "[REDACTED]" and target == sanitize_url_for_display(current).rstrip("/")
    )
    if source == "db" and target != current.strip().rstrip("/") and not repairing_url:
        raise HTTPException(400, "修改接口地址时必须显式提供对应的新 API Key，禁止将已保存密钥发送至新地址")
    return target, key or ""


@router.put("", response_model=SettingsResponse)
def update_settings(
    body: SettingsUpdateRequest,
    request: Request,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
) -> SettingsResponse:
    updates = {item.key: item for item in body.items}
    if len(updates) != len(body.items):
        raise HTTPException(400, "配置项不能重复")
    if db.get_bind().dialect.name == "sqlite":
        db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    rows = _ocr_snapshot(db)
    key = updates.get("ocr.api_key")
    if key and not key.clear and key.value is not None and str(key.value).strip():
        url = updates.get("ocr.api_base_url")
        if url is None or url.version is None or (not url.clear and url.value is None):
            raise HTTPException(400, "提交 API Key 时必须同时提供接口地址及其版本")
        row = rows.get(url.key)
        version_row = row or rows.get(SettingsService.inherited_version_key(url.key))
        if url.version != (version_row.version if version_row else 0):
            raise HTTPException(409, "接口地址已被其他管理员修改，请刷新确认后再提交 API Key")
        current, _ = SettingsService._resolve_value_and_source(SETTING_SPECS[url.key], row)
        if not url.clear and url.value == current:
            # 地址仅用于版本校验，不写入默认值或递增版本。
            del updates[url.key]
    if "ocr.api_base_url" in updates or "ocr.api_key" in updates:
        _resolve_ocr_target(
            rows,
            {k.removeprefix("ocr."): item.value for k, item in updates.items() if k.startswith("ocr.")},
            {k.removeprefix("ocr.") for k, item in updates.items() if item.clear},
        )
    return _save_settings(db, [item.model_dump() for item in updates.values()], admin, request)


def _save_settings(db, updates, admin, request, *, rollback_id=None) -> SettingsResponse:
    # update_many commits internally and omits the old source and reset values.
    secrets = _runtime_secrets(db, request)
    secrets.extend(str(i["value"]).strip() for i in updates if i["key"] == "ocr.api_key" and i.get("value"))
    before = {}
    source_changes = {}
    for item in updates:
        key = item["key"]
        spec = SETTING_SPECS.get(key)
        if spec and not spec.is_secret:
            value, source = SettingsService._resolve_value_and_source(spec, db.get(AppSetting, key))
            if key == "ocr.api_base_url":
                value = sanitize_url_for_display(value or "")
            if any(s and s in str(v) for s in secrets for v in (value, item.get("value"))):
                raise HTTPException(400, "配置项包含密钥，无法安全保存")
            before[key] = {"from": value, "from_source": source}
            if source != "db" and not item.get("clear"):
                source_changes[key] = {**before[key], "to": value}

    logged = False

    @event.listens_for(db, "before_flush")
    def enrich_audit(session, *_):
        nonlocal logged
        for entry in session.new:
            if isinstance(entry, AuditLog) and entry.action == "settings.update":
                logged = True
                if rollback_id is not None:
                    entry.action = "settings.rollback"
                    entry.summary = "一键回滚配置至上一版本"
                    diff = {"audit_log_id": rollback_id}
                else:
                    diff = source_changes | json.loads(entry.diff_json)
                    for key in diff.keys() & before.keys():
                        diff[key].update(before[key])
                entry.diff_json = json.dumps(sanitize_audit_payload(diff), ensure_ascii=False)
                entry.summary = sanitize_audit_summary(entry.summary)

    @event.listens_for(db, "before_commit")
    def audit_source_only(session):
        if not logged and source_changes:
            log_audit(session, actor_id=admin.id, action="settings.update", resource_type="app_setting",
                      summary="更新系统配置来源", diff=source_changes, request=request)

    try:
        items = SettingsService.update_many(db, updates, actor_id=admin.id, request=request)
    finally:
        event.remove(db, "before_flush", enrich_audit)
        event.remove(db, "before_commit", audit_source_only)
    return _public_settings(items)


class RollbackRequest(BaseModel):
    audit_log_id: int


def _latest_update(db: Session) -> AuditLog | None:
    entry = db.scalar(select(AuditLog).where(
        AuditLog.action.in_(("settings.update", "settings.rollback")),
        AuditLog.diff_json.is_not(None),
    ).order_by(AuditLog.id.desc()).limit(1))
    return entry if entry and entry.action == "settings.update" else None


def _runtime_secrets(db: Session, request: Request) -> list[str]:
    key, _ = SettingsService._resolve_value_and_source(SETTING_SPECS["ocr.api_key"], db.get(AppSetting, "ocr.api_key"))
    return [settings.SECRET_KEY, settings.APP_CONFIG_ENC_KEY, settings.INIT_ADMIN_PASSWORD,
            settings.OCR_API_KEY, key, getattr(getattr(request.app.state, "system", None), "token", None)]


def _rollback_plan(db: Session, entry: AuditLog | None, request: Request) -> dict[str, Any]:
    secrets = _runtime_secrets(db, request)
    changes, skipped = [], []
    reason = None
    diff = json.loads(entry.diff_json) if entry else {}
    for key, change in diff.items():
        spec = SETTING_SPECS.get(key)
        if not spec or spec.is_secret:
            skipped.append(key)
            continue
        if not isinstance(change, dict) or "from" not in change:
            reason = "历史记录缺少原配置值，无法安全回滚"
            continue
        before_val = change["from"]
        row = db.get(AppSetting, key)
        current, _ = SettingsService._resolve_value_and_source(spec, row)
        fallback, fallback_source = SettingsService._resolve_value_and_source(spec, None)
        # Legacy updates recorded only from/to; first writes have version 1.
        clear = (change["from_source"] != "db" if "from_source" in change
                 else bool(row and row.version == 1 and before_val == fallback))
        target = fallback if clear else before_val
        if any(isinstance(value, str) and (
            "[REDACTED]" in value or sanitize_audit_summary(value) != value
            or (key == "ocr.api_base_url" and sanitize_url_for_display(value) != value)
        ) for value in (before_val, target)):
            skipped.append(key)
            continue
        current_source = "db" if row is not None else fallback_source
        target_source = fallback_source if clear else "db"
        if target == current and target_source == current_source:
            continue
        if key == "ocr.api_base_url":
            _check_ocr_url(target or "")
            current = sanitize_url_for_display(current or "")
        if any(s and s in str(v) for s in secrets for v in (current, fallback, before_val)):
            reason = "配置项包含密钥，无法安全回滚"
            continue
        changes.append({"key": key, "label": spec.label, "current_value": sanitize_audit_payload(current),
                        "target_value": target, "target_clear": clear})
    if skipped and not changes and not reason:
        reason = "上一版变更包含已脱敏的敏感内容，无法自动回滚"
    if any(c["key"] in ("ocr.api_base_url", "ocr.api_key") for c in changes):
        try:
            _resolve_ocr_target(
                _ocr_snapshot(db),
                {c["key"].removeprefix("ocr."): c["target_value"] for c in changes},
                {c["key"].removeprefix("ocr.") for c in changes if c["target_clear"]},
            )
        except HTTPException as exc:
            reason = exc.detail
    return {"available": bool(changes) and not reason, "audit_log_id": entry.id if entry else None,
            "created_at": entry.created_at if entry else None,
            "actor_name": entry.actor_name_snapshot if entry else None,
            "changes": changes, "skipped_secret_keys": skipped, "blocked_reason": reason}


@router.get("/rollback-preview")
def rollback_preview(request: Request, db: Session = Depends(get_db), _admin: User = Depends(require_admin)):
    return _rollback_plan(db, _latest_update(db), request)


@router.post("/rollback")
def rollback_settings(body: RollbackRequest, request: Request, db: Session = Depends(get_db),
                      admin: User = Depends(require_admin)):
    if db.get_bind().dialect.name == "sqlite":
        db.connection().exec_driver_sql("BEGIN IMMEDIATE")
    entry = _latest_update(db)
    if not entry or entry.id != body.audit_log_id:
        raise HTTPException(409, "配置已发生新变更，请刷新后再确认回滚")
    plan = _rollback_plan(db, entry, request)
    if not plan["available"]:
        raise HTTPException(400, plan["blocked_reason"] or "没有可回滚的配置项")
    updates = [{"key": c["key"], "value": c["target_value"], "clear": c["target_clear"]}
               for c in plan["changes"]]
    result = _save_settings(db, updates, admin, request, rollback_id=entry.id)
    return {"settings": result, "rolled_back_keys": [u["key"] for u in updates],
            "skipped_secret_keys": plan["skipped_secret_keys"]}


class ConnectionDraft(OCRTestRequest):
    clear_keys: list[str] = Field(default_factory=list)


@router.post("/test-connection", response_model=OCRTestResponse)
@router.post("/ocr/test", response_model=OCRTestResponse)
def test_ocr_connection(
    body: ConnectionDraft,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
) -> OCRTestResponse:
    rows = _ocr_snapshot(db)

    clear = {key.removeprefix("ocr.") for key in body.clear_keys}
    if body.clear_api_key:
        clear.add("api_key")
    if clear - (OCRTestRequest.model_fields.keys() - {"clear_api_key"}):
        raise HTTPException(400, "不支持的清除项")

    def stored(name: str, *, reset: bool = False) -> Any:
        spec = SETTING_SPECS[f"ocr.{name}"]
        return SettingsService._resolve_value_and_source(spec, None if reset else rows.get(spec.key))[0]

    def merged(name: str) -> Any:
        if name in clear:
            return stored(name, reset=True)
        value = getattr(body, name)
        if isinstance(value, str):
            value = value.strip()
        if value is None:
            return stored(name)
        return value

    provider = merged("provider")
    api_base_url, api_key = _resolve_ocr_target(rows, body.model_dump(exclude_none=True), clear)
    model = merged("model")
    structured_mode = merged("structured_mode").lower()
    raw_timeout = merged("timeout_seconds")
    # httpx logs request URLs; never send a key embedded in a URL or echoed field.
    for secret in (api_key, body.api_key, stored("api_key")):
        if secret and any(secret in v for v in (api_base_url, provider, model, structured_mode)):
            raise HTTPException(400, "连接参数包含密钥")
    timeout_seconds = max(1, min(int(raw_timeout), 10))

    safe_model = sanitize_audit_summary(model)

    def response(*, message: str, **fields: Any) -> OCRTestResponse:
        return OCRTestResponse(
            provider=sanitize_audit_summary(provider), model=safe_model,
            message=sanitize_audit_summary(message), **fields,
        )

    if provider == "mock":
        return response(
            ok=True,
            latency_ms=0,
            structured_mode_used="mock",
            json_schema_supported=True,
            message="模拟服务可用",
        )

    if provider != "vision_api":
        return response(
            ok=False,
            latency_ms=0,
            message=f"不支持的识别服务：{provider}",
        )

    if not api_key:
        return response(
            ok=False,
            latency_ms=0,
            message="未配置 OCR API Key",
        )

    if not api_base_url:
        return response(
            ok=False,
            latency_ms=0,
            message="未配置 OCR API Base URL",
        )

    if structured_mode not in ("auto", "json_schema", "json_object"):
        return response(
            ok=False,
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
                    return response(
                        ok=True,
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
                        return response(
                            ok=True,
                            latency_ms=latency_ms,
                            structured_mode_used="json_object",
                            json_schema_supported=False,
                            message="连接成功（已自动回退到 json_object 模式）",
                        )
                    # Provider errors may echo credentials; return only the status.
                    return response(
                        ok=False,
                        latency_ms=latency_ms,
                        structured_mode_used="json_object",
                        json_schema_supported=False,
                        message=f"接口返回 HTTP {retry_resp.status_code}: ***",
                    )

                return response(
                    ok=False,
                    latency_ms=latency_ms,
                    structured_mode_used="json_schema",
                    json_schema_supported=False if resp.status_code in (400, 422) else None,
                    message=f"接口返回 HTTP {resp.status_code}: ***",
                )

            resp = client.post(
                url,
                headers=headers,
                json=_build_payload(_JSON_OBJECT_FORMAT),
            )
            latency_ms = int((time.monotonic() - start) * 1000)
            if resp.status_code == 200:
                return response(
                    ok=True,
                    latency_ms=latency_ms,
                    structured_mode_used="json_object",
                    json_schema_supported=None,
                    message="连接成功（json_object 模式）",
                )
            return response(
                ok=False,
                latency_ms=latency_ms,
                structured_mode_used="json_object",
                json_schema_supported=None,
                message=f"接口返回 HTTP {resp.status_code}: ***",
            )
    except httpx.TimeoutException:
        latency_ms = int((time.monotonic() - start) * 1000)
        return response(
            ok=False,
            latency_ms=latency_ms,
            message=f"连接超时（>{timeout_seconds}s）",
        )
    except (httpx.HTTPError, httpx.InvalidURL):
        latency_ms = int((time.monotonic() - start) * 1000)
        return response(
            ok=False,
            latency_ms=latency_ms,
            message="网络请求失败: ***",
        )
    except (ValueError, OSError):
        latency_ms = int((time.monotonic() - start) * 1000)
        return response(
            ok=False,
            latency_ms=latency_ms,
            message="探测失败: ***",
        )
