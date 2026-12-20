import asyncio
import json
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.api import admin_settings as admin_settings_api
from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import AuditLog
from app.services.ocr import vision_api
from app.services.ocr.vision_api import (
    VisionAPIOCRProvider,
    clear_structured_mode_cache,
)
from app.services.settings_service import (
    ENV_ONLY_SETTINGS,
    SETTING_SPECS,
    EffectiveConfig,
    SettingsService,
)


@pytest.fixture()
def api_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "admin_settings_test.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(config_module.settings, "DATABASE_URL", f"sqlite:///{db_file}")
    monkeypatch.setattr(config_module.settings, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(config_module.settings, "OCR_PROVIDER", "mock")
    monkeypatch.setattr(config_module.settings, "OCR_API_KEY", "")
    monkeypatch.setattr(config_module.settings, "OCR_API_BASE_URL", "https://api.openai.com/v1")
    monkeypatch.setattr(config_module.settings, "OCR_MODEL", "gpt-4o-mini")
    monkeypatch.setattr(config_module.settings, "OCR_STRUCTURED_MODE", "auto")

    test_engine = db_module._make_engine(f"sqlite:///{db_file}")
    TestSessionLocal = db_module.sessionmaker(
        bind=test_engine, autocommit=False, autoflush=False, expire_on_commit=False
    )

    monkeypatch.setattr(db_module, "engine", test_engine)
    monkeypatch.setattr(db_module, "SessionLocal", TestSessionLocal)

    from app import main as main_module

    monkeypatch.setattr(main_module, "engine", test_engine)
    monkeypatch.setattr(main_module, "SessionLocal", TestSessionLocal)

    db_module.Base.metadata.create_all(bind=test_engine)
    with TestSessionLocal() as db:
        seed_default_users(db)
        seed_default_master_data(db)

    SettingsService.invalidate_cache()

    def override_get_db():
        db = TestSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[db_module.get_db] = override_get_db
    try:
        with TestClient(app) as c:
            yield c, TestSessionLocal
    finally:
        SettingsService.invalidate_cache()
        app.dependency_overrides.clear()
        test_engine.dispose()


def _login(client: TestClient, username: str, password: str) -> str:
    resp = client.post("/api/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    return resp.json()["access_token"]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def test_finance_forbidden_on_admin_settings_endpoints(api_env):
    client, _ = api_env
    finance_token = _login(client, "finance1", "finance123")

    assert client.get("/api/admin/settings", headers=_auth(finance_token)).status_code == 403
    assert (
        client.put(
            "/api/admin/settings",
            json={"items": [{"key": "ocr.timeout_seconds", "value": 45}]},
            headers=_auth(finance_token),
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/admin/settings/ocr/test",
            json={"provider": "mock"},
            headers=_auth(finance_token),
        ).status_code
        == 403
    )


def test_admin_get_and_put_settings_masked_and_audited(api_env):
    client, SessionLocal = api_env
    admin_token = _login(client, "admin", "admin123")

    # Initial GET returns all settings + env_only list
    resp = client.get("/api/admin/settings", headers=_auth(admin_token))
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert len(SETTING_SPECS) == 20
    assert len(data["items"]) == 20
    assert {i["key"] for i in data["items"]} == set(SETTING_SPECS.keys())
    assert len(data["env_only"]) == len(ENV_ONLY_SETTINGS)

    # PUT updates both normal settings and secret API key
    raw_secret = "sk-super-secret-live-key-7890"
    put_resp = client.put(
        "/api/admin/settings",
        json={
            "items": [
                {"key": "ocr.model", "value": "gpt-4.1-mini", "version": 0},
                {"key": "ocr.api_key", "value": raw_secret, "version": 0},
                {"key": "validation.workload_high_warning_threshold", "value": 750.0, "version": 0},
            ]
        },
        headers=_auth(admin_token),
    )
    assert put_resp.status_code == 200, put_resp.text
    assert raw_secret not in put_resp.text

    updated_items = {i["key"]: i for i in put_resp.json()["items"]}
    assert updated_items["ocr.model"]["value"] == "gpt-4.1-mini"
    assert updated_items["ocr.model"]["version"] == 1
    assert updated_items["ocr.api_key"]["value"] == "sk-***7890"
    assert updated_items["ocr.api_key"]["has_value"] is True
    assert updated_items["ocr.api_key"]["source"] == "db"
    assert updated_items["validation.workload_high_warning_threshold"]["value"] == 750.0

    # Subsequent GET also returns masked secret only
    get_resp = client.get("/api/admin/settings", headers=_auth(admin_token))
    assert get_resp.status_code == 200
    assert raw_secret not in get_resp.text
    get_items = {i["key"]: i for i in get_resp.json()["items"]}
    assert get_items["ocr.api_key"]["value"] == "sk-***7890"

    # AuditLog has settings.update entry without plaintext secret
    with SessionLocal() as db:
        audit_rows = db.scalars(
            select(AuditLog).where(AuditLog.action == "settings.update")
        ).all()
        assert len(audit_rows) == 1
        entry = audit_rows[0]
        assert entry.resource_type == "app_setting"
        assert raw_secret not in (entry.diff_json or "")
        assert raw_secret not in (entry.summary or "")
        diff = json.loads(entry.diff_json or "{}")
        assert diff["ocr.api_key"] == "***REDACTED***"
        assert diff["ocr.model"]["to"] == "gpt-4.1-mini"


def test_ocr_test_mock_provider(api_env):
    client, _ = api_env
    admin_token = _login(client, "admin", "admin123")

    resp = client.post(
        "/api/admin/settings/ocr/test",
        json={"provider": "mock"},
        headers=_auth(admin_token),
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["ok"] is True
    assert body["provider"] == "mock"
    assert body["latency_ms"] == 0
    assert body["structured_mode_used"] == "mock"
    assert body["json_schema_supported"] is True


def test_ocr_test_clear_api_key_reports_missing(api_env, monkeypatch):
    client, SessionLocal = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    saved_key = "sk-saved-key"
    saved = client.put(
        "/api/admin/settings",
        json={
            "items": [
                {"key": "ocr.provider", "value": "vision_api"},
                {"key": "ocr.api_key", "value": saved_key},
            ]
        },
        headers=headers,
    )
    assert saved.status_code == 200, saved.text

    def unexpected_client(*args, **kwargs):
        pytest.fail("Connection test must not contact the provider without a key")

    monkeypatch.setattr(admin_settings_api.httpx, "Client", unexpected_client)
    resp = client.post(
        "/api/admin/settings/ocr/test",
        json={"clear_api_key": True},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["ok"] is False
    assert resp.json()["message"] == "未配置 OCR API Key"
    with SessionLocal() as db:
        assert SettingsService.get_effective(db).ocr_api_key == saved_key


def test_ocr_test_vision_api_modes_missing_key_and_sanitization(
    api_env, monkeypatch: pytest.MonkeyPatch
):
    client, _ = api_env
    admin_token = _login(client, "admin", "admin123")

    # 1. Missing API key returns ok=False without calling network
    resp_missing = client.post(
        "/api/admin/settings/ocr/test",
        json={"provider": "vision_api", "api_key": ""},
        headers=_auth(admin_token),
    )
    assert resp_missing.status_code == 200
    body_missing = resp_missing.json()
    assert body_missing["ok"] is False
    assert "API Key" in body_missing["message"]

    def _mock_httpx_client(post_fn):
        class _FakeClient:
            def __init__(self, *args, **kwargs):
                pass

            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc, tb):
                return False

            def post(self, url, headers=None, **kwargs):
                return post_fn(url, headers=headers, **kwargs)

        monkeypatch.setattr(admin_settings_api.httpx, "Client", _FakeClient)

    # 2. json_schema success
    recorded_formats: list[str] = []

    def fake_post_schema_ok(url, headers=None, **kwargs):
        recorded_formats.append(kwargs["json"]["response_format"]["type"])
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": '{"ok": true}'}}]},
            request=httpx.Request("POST", url),
        )

    _mock_httpx_client(fake_post_schema_ok)
    resp_ok = client.post(
        "/api/admin/settings/ocr/test",
        json={
            "provider": "vision_api",
            "api_base_url": "https://api.example.com/v1",
            "api_key": "sk-test-key-11112222",
            "model": "vision-v1",
            "structured_mode": "json_schema",
        },
        headers=_auth(admin_token),
    )
    assert resp_ok.status_code == 200
    body_ok = resp_ok.json()
    assert body_ok["ok"] is True
    assert body_ok["structured_mode_used"] == "json_schema"
    assert body_ok["json_schema_supported"] is True
    assert recorded_formats == ["json_schema"]

    # 3. auto mode falls back from 400 json_schema to json_object
    fallback_formats: list[str] = []

    def fake_post_auto_fallback(url, headers=None, **kwargs):
        rf_type = kwargs["json"]["response_format"]["type"]
        fallback_formats.append(rf_type)
        req = httpx.Request("POST", url)
        if rf_type == "json_schema":
            return httpx.Response(
                400,
                json={"error": {"message": "json_schema is not supported by this model"}},
                request=req,
            )
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": '{"ok": true}'}}]},
            request=req,
        )

    _mock_httpx_client(fake_post_auto_fallback)
    resp_fb = client.post(
        "/api/admin/settings/ocr/test",
        json={
            "provider": "vision_api",
            "api_base_url": "https://api.example.com/v1",
            "api_key": "sk-test-key-33334444",
            "model": "vision-fallback",
            "structured_mode": "auto",
        },
        headers=_auth(admin_token),
    )
    assert resp_fb.status_code == 200
    body_fb = resp_fb.json()
    assert body_fb["ok"] is True
    assert body_fb["structured_mode_used"] == "json_object"
    assert body_fb["json_schema_supported"] is False
    assert fallback_formats == ["json_schema", "json_object"]

    # 4. Sanitized error messages: neither api_key nor Bearer token leaks from HTTP error or exception
    leaked_key = "sk-never-leak-this-secret-987654"

    def fake_post_http_401_leak(url, headers=None, **kwargs):
        return httpx.Response(
            401,
            json={
                "error": {
                    "message": f"Invalid token {leaked_key} in header Bearer {leaked_key}"
                }
            },
            request=httpx.Request("POST", url),
        )

    _mock_httpx_client(fake_post_http_401_leak)
    resp_err = client.post(
        "/api/admin/settings/ocr/test",
        json={
            "provider": "vision_api",
            "api_base_url": "https://api.example.com/v1",
            "api_key": leaked_key,
            "model": "vision-v1",
            "structured_mode": "auto",
        },
        headers=_auth(admin_token),
    )
    assert resp_err.status_code == 200
    body_err = resp_err.json()
    assert body_err["ok"] is False
    assert leaked_key not in body_err["message"]
    assert "***" in body_err["message"]

    def fake_post_network_error(url, headers=None, **kwargs):
        raise httpx.ConnectError(f"Failed connecting with Bearer {leaked_key} ({leaked_key})")

    _mock_httpx_client(fake_post_network_error)
    resp_net = client.post(
        "/api/admin/settings/ocr/test",
        json={
            "provider": "vision_api",
            "api_base_url": "https://api.example.com/v1",
            "api_key": leaked_key,
            "model": "vision-v1",
            "structured_mode": "auto",
        },
        headers=_auth(admin_token),
    )
    assert resp_net.status_code == 200
    body_net = resp_net.json()
    assert body_net["ok"] is False
    assert leaked_key not in body_net["message"]
    assert "***" in body_net["message"]


def test_vision_api_fallback_cache_isolation_and_clear(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    clear_structured_mode_cache()
    img = tmp_path / "sheet.jpg"
    img.write_bytes(b"\xff\xd8\xff\xe0test")

    calls: list[tuple[str, str, str]] = []

    async def fake_post(self, url, headers=None, **kwargs):
        body = kwargs["json"]
        rf_type = body["response_format"]["type"]
        model = body["model"]
        calls.append((url, model, rf_type))
        req = httpx.Request("POST", url)
        # Only (host-a, model-a) rejects json_schema; other tuples support json_schema.
        if url.startswith("https://host-a.example/v1") and model == "model-a" and rf_type == "json_schema":
            return httpx.Response(
                400,
                json={"error": {"message": "response_format json_schema unsupported"}},
                request=req,
            )
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": '{"sheet_no_raw": "No 0018537", "rows": []}'}}]},
            request=req,
        )

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    # Tuple A: (host-a, model-a, auto) -> falls back & gets cached
    cfg_a = EffectiveConfig(
        ocr_provider="vision_api",
        ocr_api_base_url="https://host-a.example/v1",
        ocr_api_key="sk-test-a",
        ocr_model="model-a",
        ocr_structured_mode="auto",
    )
    _, meta_a1 = asyncio.run(VisionAPIOCRProvider(config=cfg_a).extract(img))
    assert meta_a1["structured_mode_used"] == "json_object"
    assert ("https://host-a.example/v1", "model-a", "auto") in vision_api._fallback_to_json_object_keys

    # Second call for Tuple A goes straight to json_object
    calls.clear()
    _, meta_a2 = asyncio.run(VisionAPIOCRProvider(config=cfg_a).extract(img))
    assert meta_a2["structured_mode_used"] == "json_object"
    assert calls == [("https://host-a.example/v1/chat/completions", "model-a", "json_object")]

    # Tuple B: different model on same base_url is isolated -> still tries json_schema
    cfg_b = EffectiveConfig(
        ocr_provider="vision_api",
        ocr_api_base_url="https://host-a.example/v1",
        ocr_api_key="sk-test-a",
        ocr_model="model-b",
        ocr_structured_mode="auto",
    )
    calls.clear()
    _, meta_b = asyncio.run(VisionAPIOCRProvider(config=cfg_b).extract(img))
    assert meta_b["structured_mode_used"] == "json_schema"
    assert calls == [("https://host-a.example/v1/chat/completions", "model-b", "json_schema")]

    # Tuple C: different base_url with same model is isolated -> still tries json_schema
    cfg_c = EffectiveConfig(
        ocr_provider="vision_api",
        ocr_api_base_url="https://host-b.example/v1",
        ocr_api_key="sk-test-b",
        ocr_model="model-a",
        ocr_structured_mode="auto",
    )
    calls.clear()
    _, meta_c = asyncio.run(VisionAPIOCRProvider(config=cfg_c).extract(img))
    assert meta_c["structured_mode_used"] == "json_schema"
    assert calls == [("https://host-b.example/v1/chat/completions", "model-a", "json_schema")]

    # Tuple D: explicit json_schema mode on same (host-a, model-a) is NOT bypassed by auto cache
    cfg_d = EffectiveConfig(
        ocr_provider="vision_api",
        ocr_api_base_url="https://host-a.example/v1",
        ocr_api_key="sk-test-a",
        ocr_model="model-a",
        ocr_structured_mode="json_schema",
    )
    calls.clear()
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(VisionAPIOCRProvider(config=cfg_d).extract(img))
    assert calls == [("https://host-a.example/v1/chat/completions", "model-a", "json_schema")]

    # clear_structured_mode_cache() clears the cache so Tuple A retries json_schema first
    clear_structured_mode_cache()
    assert len(vision_api._fallback_to_json_object_keys) == 0
    calls.clear()
    asyncio.run(VisionAPIOCRProvider(config=cfg_a).extract(img))
    assert calls == [
        ("https://host-a.example/v1/chat/completions", "model-a", "json_schema"),
        ("https://host-a.example/v1/chat/completions", "model-a", "json_object"),
    ]
    clear_structured_mode_cache()
