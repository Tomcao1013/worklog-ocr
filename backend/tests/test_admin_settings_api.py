import asyncio
import json
from datetime import date
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, select

from app.api import admin_settings as admin_settings_api
from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import AppSetting, AuditLog, Submission, User, WorkRecord
from app.services.audit import log_audit, sanitize_audit_summary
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
    sanitize_urls_in_text,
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
    assert len(data["items"]) == len(SETTING_SPECS) == 21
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
                {"key": "ocr.api_base_url", "value": config_module.settings.OCR_API_BASE_URL, "version": 0},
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
    assert updated_items["ocr.api_base_url"]["version"] == 0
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


def test_backup_interval_strict_integer_and_audit(api_env, monkeypatch):
    client, Session = api_env
    monkeypatch.setattr(config_module.settings, "BACKUP_INTERVAL_DAYS", 14)
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"
    key = "backup.interval_days"
    item = next(i for i in client.get(url, headers=headers).json()["items"] if i["key"] == key)
    assert item["group"] == "backup" and item["value_type"] == "int"
    assert item["constraints"] == {"min": 1, "max": 365}
    assert item["source"] == "env" and item["value"] == SettingsService.get_effective().backup_interval_days == 14

    def put(value, version):
        return client.put(url, headers=headers, json={"items": [{"key": key, "value": value, "version": version}]})

    for invalid in (0, 366, -1, 7.5, 7.0, True, False, "7", None):
        assert put(invalid, 0).status_code == 400
    for version, days in enumerate((1, 365)):
        response = put(days, version)
        assert response.status_code == 200, response.text
        assert client.get("/api/system/backup-status", headers=headers).json()["backup_interval_days"] == days
    with Session() as db:
        logs = db.scalars(select(AuditLog).where(AuditLog.action == "settings.update").order_by(AuditLog.id))
        assert [json.loads(log.diff_json)[key] for log in logs] == [
            {"from": 14, "from_source": "env", "to": 1},
            {"from": 1, "from_source": "db", "to": 365},
        ]


def test_ocr_url_credentials_and_legacy_rollback(api_env):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"
    key = "ocr.api_base_url"
    for unsafe in ("https://user:pass@api.example.com/v1", "https://api.example.com/v1?api_key=abc",
                   "https://api.example.com/v1#secret", "https://api.example.com/v1/password=remaining-secret",
                   "https://api.example.com/v1/api%5Fkey%3Dremaining-secret",
                   'https://api.example.com/v1/接口密钥 ＝ "remaining-secret"',
                   'https://api.example.com/v1/%E5%AF%86%E7%A0%81%EF%BC%9Aremaining-secret'):
        response = client.put(url, headers=headers, json={"items": [{"key": key, "value": unsafe}]})
        assert response.status_code == 400 and "API Key" in response.text
        assert client.post(url + "/test-connection", headers=headers, json={"api_base_url": unsafe}).status_code == 400

    clean = "https://api.example.com/v1"
    legacy = "https://user:secretpass@api.example.com/v1?token=leak123#private"
    assert client.put(url, headers=headers, json={"items": [{"key": key, "value": clean}]}).is_success
    with Session() as db:
        db.get(AppSetting, key).value_json = json.dumps(legacy)
        db.commit()
    preview = client.get(url + "/rollback-preview", headers=headers)
    assert preview.json()["changes"][0]["current_value"] == clean
    assert all(secret not in preview.text for secret in ("secretpass", "leak123", "private"))
    with Session() as db:
        entry = db.get(AuditLog, preview.json()["audit_log_id"])
        entry.diff_json = json.dumps({key: {"from": legacy, "from_source": "db"}})
        db.commit()
    blocked = client.get(url + "/rollback-preview", headers=headers)
    assert blocked.json()["available"] is False and blocked.json()["changes"] == []
    assert blocked.json()["skipped_secret_keys"] == [key]
    assert all(secret not in blocked.text for secret in ("secretpass", "leak123", "private"))
    assert client.post(url + "/rollback", headers=headers,
                       json={"audit_log_id": preview.json()["audit_log_id"]}).status_code == 400


def test_legacy_url_redacted_on_audit_write_and_read(api_env, monkeypatch):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    key = "ocr.api_base_url"
    legacy = "https://user:pa'ss@api.example.com/v1?token=secret"
    clean = "https://api.example.com/v1"
    monkeypatch.setattr(config_module.settings, "OCR_API_BASE_URL", legacy.replace("api.", "env."))
    with Session() as db:
        db.add(AppSetting(key=key, value_json=json.dumps(legacy)))
        db.commit()
    public = client.get("/api/admin/settings", headers=headers)
    assert public.is_success
    assert "pa'ss" not in public.text and "token=secret" not in public.text
    item = next(i for i in public.json()["items"] if i["key"] == key)
    assert item["value"] == clean
    assert item["fallback_value"] == "https://env.example.com/v1"
    response = client.put("/api/admin/settings", headers=headers, json={"items": [{"key": key, "value": clean}]})
    assert response.is_success, response.text
    preview = client.get("/api/admin/settings/rollback-preview", headers=headers).json()
    assert preview["available"] is False and preview["changes"] == []
    with Session() as db:
        entry = db.scalar(select(AuditLog).where(AuditLog.action == "settings.update").order_by(AuditLog.id.desc()))
        diff = json.loads(entry.diff_json)[key]
        assert diff["from"] == diff["to"] == clean
        assert "pa'ss" not in entry.diff_json and "token=secret" not in entry.diff_json
        entry.diff_json = json.dumps({"nested": [{"url": legacy}]})
        entry.summary = f"old: '{legacy}#hidden'."
        db.commit()
    logs = client.get("/api/admin/audit-logs?action=settings.update", headers=headers)
    item = logs.json()["items"][0]
    assert item["summary"] == f"old: '{clean}'."
    assert item["diff"] == {"nested": [{"url": clean}]}
    assert "pa'ss" not in logs.text and "token=secret" not in logs.text


@pytest.mark.parametrize("separator", ["，", ",", ";", " ", "。", ", "])
def test_adjacent_urls_redacted_independently(separator):
    prefix = "https://first.example/v1" + separator
    text = prefix + "https://user:pass@second.example/v1"
    assert sanitize_urls_in_text(text) == sanitize_audit_summary(text) == prefix + "https://second.example/v1"
    url = "https://user:pa'ss@example.com/v1?token=secret"
    assert sanitize_urls_in_text(f"for url '{url}'") == "for url 'https://example.com/v1'"


@pytest.mark.parametrize("path", [
    'password="first part"', '"password" = "first part"', "口令 ： 'first part'", "密钥%3D first",
])
def test_url_credential_path_masks_entire_ambiguous_tail(path):
    text = f"审核：https://example.invalid/v1/{path} remaining-secret"
    assert sanitize_urls_in_text(text) == sanitize_audit_summary(text) == "审核：[REDACTED]"


@pytest.mark.parametrize("url", [
    'https://user:"remaining-secret"@example.invalid/v1',
    'https://password="remaining-secret"@example.invalid/v1',
    'https://example.invalid/v1?password="remaining-secret"',
    'https://example.invalid/v1?x=1&"api_key" = "remaining-secret"',
    'https://example.invalid/v1#口令\n："remaining-secret"',
    'https://example.invalid/v1#api%255Fkey%253D\nremaining-secret',
    'https://example.invalid/v1?\npassword%3D"remaining-secret"',
    'https://example.invalid/v1?password= https://remaining-secret.invalid',
    'https%3A%2F%2Fuser%3Aremaining-secret%40example.invalid%2Fv1',
    'https://example.invalid/v1?x="ok"&password%3Dremaining-secret',
    'https://example.invalid/v1?api+key="remaining-secret"',
    'https://example.invalid/v1#pass\nword="remaining-secret"',
    'https://example.invalid/v1/Bearer remaining-secret',
])
def test_url_credential_boundaries_shared_by_diagnostics_and_audit(url):
    text = f"审核：{url}"
    assert sanitize_urls_in_text(text) == sanitize_audit_summary(text) == "审核：[REDACTED]"


def test_mock_connection_redacts_legacy_model(api_env):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    with Session() as db:
        db.add(AppSetting(key="ocr.model", value_json=json.dumps("password=example-credential")))
        db.commit()
    result = client.post("/api/admin/settings/test-connection", headers=headers, json={"provider": "mock"})
    assert result.is_success and result.json()["ok"]
    assert result.json()["model"] == "password=[REDACTED]"
    assert "example-credential" not in result.text


def test_legacy_model_redacted_after_audit_enrichment(api_env):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    with Session() as db:
        db.add(AppSetting(key="ocr.model", value_json=json.dumps("password=example-secret")))
        db.commit()
    response = client.put("/api/admin/settings", headers=headers,
                          json={"items": [{"key": "ocr.model", "value": "clean-model"}]})
    assert response.is_success, response.text
    with Session() as db:
        entry = db.scalar(select(AuditLog).where(AuditLog.action == "settings.update").order_by(AuditLog.id.desc()))
        assert json.loads(entry.diff_json)["ocr.model"]["from"] == "password=[REDACTED]"
        assert "example-secret" not in entry.diff_json


@pytest.mark.parametrize("before", ["password=historical-secret", "password=[REDACTED]"])
def test_rollback_skips_unsafe_historical_model(api_env, before):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"
    with Session() as db:
        db.add(AppSetting(key="ocr.model", value_json=json.dumps("clean-model")))
        db.add(AuditLog(action="settings.update", resource_type="settings", summary="legacy",
                        diff_json=json.dumps({"ocr.model": {"from": before, "to": "clean-model"}})))
        db.commit()
    preview = client.get(url + "/rollback-preview", headers=headers)
    assert preview.status_code == 200 and "historical-secret" not in preview.text
    plan = preview.json()
    assert plan["available"] is False and plan["blocked_reason"]
    assert plan["changes"] == [] and plan["skipped_secret_keys"] == ["ocr.model"]
    response = client.post(url + "/rollback", headers=headers, json={"audit_log_id": plan["audit_log_id"]})
    assert response.status_code == 400 and "historical-secret" not in response.text
    with Session() as db:
        assert json.loads(db.get(AppSetting, "ocr.model").value_json) == "clean-model"


def test_rollback_preview_sanitizes_current_and_checks_env_target(api_env, monkeypatch):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings/rollback-preview"
    with Session() as db:
        db.add(AppSetting(key="ocr.model", value_json=json.dumps("password=curr-secret")))
        db.add(AuditLog(action="settings.update", resource_type="settings", summary="legacy",
                        diff_json=json.dumps({"ocr.model": {"from": "old-model", "from_source": "env"}})))
        db.commit()
    preview = client.get(url, headers=headers)
    assert preview.is_success and "curr-secret" not in preview.text
    change, = preview.json()["changes"]
    assert change["current_value"] == "password=[REDACTED]"
    assert change["target_clear"] and change["target_value"] == "gpt-4o-mini"
    for fallback in ("password=env-secret", "model-[REDACTED]"):
        monkeypatch.setattr(config_module.settings, "OCR_MODEL", fallback)
        preview = client.get(url, headers=headers)
        assert preview.is_success and fallback not in preview.text
        plan = preview.json()
        assert not plan["available"] and plan["blocked_reason"]
        assert plan["changes"] == [] and plan["skipped_secret_keys"] == ["ocr.model"]


@pytest.mark.parametrize("value", [
    "ApiKey example-credential", "Bearer example-credential", "Basic dXNlcjpwYXNz",
    "CustomScheme cred", "example-credential", 'Digest username="a user", response="example-credential"',
    "Digest username*=UTF-8''alice , response=\"example-credential\"",
    'Digest username = "alice" , response = "example-credential"',
    'AWS4-HMAC-SHA256 Credential=alice, SignedHeaders=host, Signature=example-credential',
])
def test_authorization_redacts_complete_value(value):
    assert sanitize_audit_summary(f"Authorization: {value}") == "Authorization: [REDACTED]"


@pytest.mark.parametrize("text, expected", [
    ('{"Authorization": "Bearer tok"}', '{"Authorization": "[REDACTED]"}'),
    ("Authorization: 'CustomScheme multi word credential'", "Authorization: '[REDACTED]'"),
    ("备注：Authorization: ApiKey cred123，请检查", "备注：Authorization: [REDACTED]，请检查"),
    ("Authorization: Bearer tok\nNextLine", "Authorization: [REDACTED]\nNextLine"),
    ("Authorization: Digest username='alice[ops]', response='unfinished\r\nNextLine",
     "Authorization: [REDACTED]\r\nNextLine"),
    ('{"password":"complete","ok":true}\nNextLine', '{"password":"[REDACTED]","ok":true}\nNextLine'),
    ("password='unfinished secret\nNextLine", "password='[REDACTED]'\nNextLine"),
    ("token=YWJjZA==", "token=[REDACTED]"),
    ('password=private {"apiKey":"hidden"} remaining-secret', 'password=[REDACTED]'),
    ('password=private {"apiKey":"hidden","note":"remaining-secret"}', 'password=[REDACTED]'),
    ('password=private {"apiKey":"unfinished', 'password=[REDACTED]'),
    ('password=private\nremainingsecret', 'password=[REDACTED]'),
    ('password=private，remaining-secret', 'password=[REDACTED]'),
    ('Cookie: private {"apiKey":"hidden"}', 'Cookie: [REDACTED]'),
    ('token=private 密钥sk-test-123456789已失效remaining-secret', 'token=[REDACTED]'),
])
def test_authorization_preserves_value_boundaries(text, expected):
    assert sanitize_audit_summary(text) == expected


@pytest.mark.parametrize("variant", [
    "credential_context", "multiline_json", "ambiguous_suffixes", "truncated_multiline",
    "mixed_multiline", "mixed_nested", "mixed_truncated", "duplicate_key", "nested_duplicate",
    "mixed", "localized", "proxy", "aws", 'username="alice" ', "username*=UTF-8''alice",
    'username="alice[ops]"', 'username="alice}ops，test"', "truncated_digest", "truncated_json",
    "empty_assignment", "empty_assignment_same_line", "quoted_assignment",
    "empty_assignment_double_quote", "empty_assignment_single_quote", "empty_assignment_spaced_pair",
    "authorization_adjacent_key", "quoted_value_before_colon", "cookies_and_padded_tokens",
    "cookie_assignments_and_token_suffixes", "partially_redacted_cookie", "quoted_cookie_names",
    "empty_assignment_padded", "empty_assignment_quoted_equals", "empty_assignment_quoted_colon",
    "empty_assignment_space_after", "empty_assignment_spaced_quoted", "empty_assignment_spaced_unquoted",
])
def test_inline_credentials_on_audit_write_read_and_search(api_env, variant):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    endpoint = "/api/admin/audit-logs"
    text = (r'Review password=example Authorization: ApiKey example-credential，审核：{"password":"abc\"remaining-secret"}，'
            '密钥sk-live-1234567890已失效 {"encryptionKey":"enc-secret-1"} fernetKey=fernet-secret-2 '
            "SECRET_KEY=example-secret APP_CONFIG_ENC_KEY=example-secret OCR_API_KEY=example-secret；pwd='example-secret'")
    clean = ('Review password=[REDACTED] Authorization: [REDACTED]，审核：{"password":"[REDACTED]"}，'
             '密钥[REDACTED]已失效 {"encryptionKey":"[REDACTED]"} fernetKey=[REDACTED] '
             "SECRET_KEY=[REDACTED] APP_CONFIG_ENC_KEY=[REDACTED] OCR_API_KEY=[REDACTED]；pwd='[REDACTED]'")
    if variant == "credential_context":
        text = (r'Review password=private {"apiKey":"abc\"remaining-secret"} {"pwd":"example-secret"} '
                'token=example-credential 密钥sk-live-1234567890已失效')
        clean = ('Review password=[REDACTED] {"apiKey":"[REDACTED]"} {"pwd":"[REDACTED]"} '
                 'token=[REDACTED] 密钥[REDACTED]已失效')
    elif variant == "multiline_json":
        text = ('Review password [{"nested":{"password":\n  "abc]remaining-secret",'
                '"items":[{"api\\u005fkey":{"value":"example-secret"}}]},"ok":true}] 审核完成')
        clean = ('Review password [{"nested":{"password":"[REDACTED]",'
                 '"items":[{"api_key":"[REDACTED]"}]},"ok":true}] 审核完成')
    elif variant == "mixed_multiline":
        text = 'Review password=private {"password":\n  "remaining-secret"}'
        clean = 'Review password=[REDACTED] {"password":"[REDACTED]"}'
    elif variant == "mixed_nested":
        text = 'Review password=private [{"nested":{"api_key":\r\n "example-secret"}}] remaining-secret\nNextLine'
        clean = 'Review password=[REDACTED]\nNextLine'
    elif variant == "mixed_truncated":
        text = 'Review password=private {"password":\n  "remaining-secret"'
        clean = 'Review password=[REDACTED]'
    elif variant == "duplicate_key":
        text = 'Review password {"password":"example-secret","password":"[REDACTED]"}'
        clean = 'Review password {"password":"[REDACTED]"}'
    elif variant == "nested_duplicate":
        text = r'Review password [{"nested":{"api\u005fkey":"example-secret","api_key":"[REDACTED]"},"ok":true}]'
        clean = 'Review password [{"nested":{"api_key":"[REDACTED]"},"ok":true}]'
    elif variant == "ambiguous_suffixes":
        text = 'Review password=abc]remaining-secret\npwd=abc}example-secret\ntoken=abc, more remaining-secret'
        clean = 'Review password=[REDACTED]\npwd=[REDACTED]\ntoken=[REDACTED]'
    elif variant == "truncated_multiline":
        text = 'Review password {"password":\n  "abc remaining-secret'
        clean = 'Review password {"password":\n  "[REDACTED]"'
    elif variant == "localized":
        text = 'Review password＝example-credential，密钥Bearer example-credential；apiKey：example-credential】'
        clean = 'Review password＝[REDACTED]，密钥Bearer [REDACTED]；apiKey：[REDACTED]】'
    elif variant == "partially_redacted_cookie":
        text = "Review password\nCookie: [REDACTED]; sessionid=private-session"
        clean = "Review password\nCookie: [REDACTED]"
    elif variant == "cookies_and_padded_tokens":
        text = ("Review password\nCookie: theme=light; sessionid=private-session\n"
                "Set-Cookie: sessionid=private-session; HttpOnly\ntoken=abcPwd12xy== token=abcPwd12xyA=")
        clean = ("Review password\nCookie: [REDACTED]\nSet-Cookie: [REDACTED]\n"
                 "token=[REDACTED]")
    elif variant == "quoted_cookie_names":
        text = ('Review password\nCookie: "token" = abc; sessionid=private-session\n'
                'Cookie: "token"; sessionid=private-session')
        clean = "Review password\nCookie: [REDACTED]\nCookie: [REDACTED]"
    elif variant == "cookie_assignments_and_token_suffixes":
        text = ("Review password\nCookie: token=abc; sessionid=private-session\n"
                'Cookie: "token"="abc"; sessionid=private-session\n'
                "Cookie: prefs=[dark]; sessionid=private-session\n"
                "Cookie: prefs={a:1}; sessionid=private-session\n"
                "token=abcPwd12xyA=, token=abcPwd12xyA=1 token= abcPwd12xyA=1")
        clean = ("Review password\nCookie: [REDACTED]\nCookie: [REDACTED]\n"
                 "Cookie: [REDACTED]\nCookie: [REDACTED]\n"
                 "token=[REDACTED], token=[REDACTED] token= [REDACTED]")
    elif variant == "proxy":
        text = 'Review password Proxy-Authorization: ApiKey example-credential'
        clean = 'Review password Proxy-Authorization: [REDACTED]'
    elif variant == "aws":
        text = ("Review password Proxy-Authorization: AWS4-HMAC-SHA256 Credential=alice, "
                "SignedHeaders=host;x-amz-date, Signature=example-credential")
        clean = "Review password Proxy-Authorization: [REDACTED]"
    elif variant == "truncated_digest":
        text = 'Review password Authorization: Digest username="alice[ops]", response="example-credential'
        clean = 'Review password Authorization: [REDACTED]'
    elif variant == "truncated_json":
        text = 'Review password {"password":"truncated-secret'
        clean = 'Review password {"password":"[REDACTED]"'
    elif variant == "quoted_assignment":
        text = 'Review password="mySecret=abc remaining-secret"'
        clean = 'Review password="[REDACTED]"'
    elif variant == "authorization_adjacent_key":
        text = 'Review password Authorization: "password":"abc remaining-secret"'
        clean = 'Review password Authorization: [REDACTED]'
    elif variant == "quoted_value_before_colon":
        text = 'Review password="abc remaining-secret": invalid'
        clean = 'Review password=[REDACTED]'
    elif variant == "empty_assignment":
        text = 'OCR_API_KEY=\npassword="abc remaining-secret'
        clean = 'OCR_API_KEY=\npassword="[REDACTED]"'
    elif variant.startswith("empty_assignment_"):
        text = {
            "empty_assignment_padded": 'OCR_API_KEY= password= abcPwd12xyA=1',
            "empty_assignment_quoted_equals": 'OCR_API_KEY= "password" = remaining-secret',
            "empty_assignment_quoted_colon": 'OCR_API_KEY= "password": remaining-secret',
            "empty_assignment_same_line": 'OCR_API_KEY= password="abc remaining-secret',
            "empty_assignment_space_after": 'OCR_API_KEY= password= "abc remaining-secret"',
            "empty_assignment_spaced_quoted": 'OCR_API_KEY= password = "abc remaining-secret"',
            "empty_assignment_spaced_unquoted": 'OCR_API_KEY= password = remaining-secret',
            "empty_assignment_double_quote": 'OCR_API_KEY= "password":"abc remaining-secret"',
            "empty_assignment_single_quote": "OCR_API_KEY= 'password'='abc remaining-secret'",
            "empty_assignment_spaced_pair": 'OCR_API_KEY= "password": "abc remaining-secret"',
        }[variant]
        clean = "OCR_API_KEY= [REDACTED]"
    elif variant.startswith("username"):
        text = f'Review password Authorization: Digest {variant}, response="example-credential"'
        clean = 'Review password Authorization: [REDACTED]'
    with Session() as db:
        entry = log_audit(db, actor_id=None, action="review.comment", resource_type="submission",
                          summary=text, diff={"comments": [text]})
        db.refresh(entry)
        assert entry.summary == clean
        assert json.loads(entry.diff_json) == {"comments": [clean]}
        db.add(AuditLog(action="review.comment", resource_type="submission", summary=text,
                        diff_json=json.dumps({"comments": [text]})))
        db.add(AuditLog(action="review.comment", resource_type="submission",
                        summary="password=secretpass https://u:secretpass@host/v1"))
        db.commit()
        first_id = entry.id
    for param, secret in (("keyword", "example-credential"), ("keyword", "example-secret"), ("keyword", "secretpass"), ("q", "secretpass"),
                          ("keyword", "truncated-secret"), ("keyword", "remaining-secret"), ("keyword", "sk-live-1234567890"),
                          ("keyword", "abcPwd12xyA"), ("keyword", "abcPwd12xy=="), ("keyword", "private-session"),
                          ("keyword", "1234567890"), ("keyword", "enc-secret-1"), ("keyword", "fernet-secret-2")):
        result = client.get(endpoint, headers=headers, params={param: secret}).json()
        assert result["items"] == [] and result["total"] == 0
    for page in (1, 2):
        result = client.get(endpoint, headers=headers, params={
            "keyword": "OCR_API_KEY" if variant.startswith("empty_assignment") else "Review password", "page_size": 1, "page": page, "order": "asc",
        }).json()
        assert result["total"] == 2
        item, = result["items"]
        assert (item["id"] == first_id) == (page == 1)
        assert item["summary"] == clean and item["diff"] == {"comments": [clean]}


@pytest.mark.parametrize("suffix", ["?password=prefix", "#custom=prefix", "/password=prefix"])
@pytest.mark.parametrize("separator", [
    ",", ";", "，", "；", "。", "！", "？", "、", ",；", "%20", "%2509", "%0A，", "%EF%BC%8C",
])
def test_url_suffix_requires_raw_whitespace_before_next_url(suffix, separator):
    text = f"https://example.invalid/v1{suffix}{separator}https://remaining-secret.invalid"
    assert sanitize_urls_in_text(text) == sanitize_audit_summary(text) == "[REDACTED]"


@pytest.mark.parametrize("separator", [" ", ",\t", "，\n"])
def test_complete_url_suffix_allows_independent_url_after_raw_whitespace(separator):
    text = f"https://example.invalid/v1?password=prefix{separator}https://second.invalid"
    expected = f"https://example.invalid/v1{separator}https://second.invalid"
    assert sanitize_urls_in_text(text) == sanitize_audit_summary(text) == expected


_AMBIGUOUS_URLS = [
    f"https://example.invalid/v1{delimiter}{value}"
    for delimiter in ("/", "?", "#")
    for value in (
        'password%5B0%5D="remaining-secret"',
        'custom%255Bname%255D%253D"remaining-secret"',
        'custom[0] = "remaining-secret"',
        'password=prefix-https://remaining-secret.invalid',
        'custom=prefix-https://remaining-secret.invalid',
        'custom="https://remaining-secret.invalid"',
    )
] + [
    'https://example.invalid/v1?"remaining-secret"',
    'https://example.invalid/v1#"remaining-secret"',
    'https://example.invalid/v1https://remaining-secret.invalid',
    'https://example.invalid/v1?custom=part,https://remaining-secret.invalid',
    'https://example.invalid/v1#custom=part;https://remaining-secret.invalid',
    'https://example.invalid/v1?custom=%22part https://remaining-secret.invalid',
    'https://example.invalid/v1?custom= password="masked" remaining-secret',
]


@pytest.mark.parametrize("url", _AMBIGUOUS_URLS)
def test_ambiguous_url_does_not_release_tail(url):
    text = f"审核：{url}"
    assert sanitize_urls_in_text(text) == sanitize_audit_summary(text) == "审核：[REDACTED]"


@pytest.mark.parametrize("text", [
    *_AMBIGUOUS_URLS,
    "密码：remaining-secret",
    "审核意见：登录口令 = remaining-secret",
    "接口密钥＝'remaining-secret'",
    "API秘钥: remaining-secret",
    '审核：{"访问令牌":"remaining-secret","加密密钥":"remaining-secret"}',
    "https://example.invalid/v1/password=remaining-secret",
    'https://example.invalid/v1/password="remaining-secret"',
    'https://example.invalid/v1/password = "first part" remaining-secret',
    "https://example.invalid/v1/密钥： 'first part' remaining-secret",
    'https://example.invalid/v1/口令%EF%BC%9D\t"first part"\nremaining-secret',
    "审核：https://example.invalid/v1/api%5Fkey%3Dremaining-secret/extra",
    'https://example.invalid/v1?password="remaining-secret"',
    '审核：https://example.invalid/v1?x=1&"password"\n= "first part" remaining-secret',
    "https://example.invalid/v1?api%5Fkey%3D'first part'\nremaining-secret",
    'https://example.invalid/v1#password="remaining-secret"',
    'https://example.invalid/v1#%E5%AF%86%E7%A0%81%EF%BC%9A\r\nremaining-secret',
    'https://user:"remaining-secret"@example.invalid/v1',
    'https://user:remaining-secret\nmore@example.invalid/v1',
    'https://password%3Dremaining-secret.invalid/v1',
    'https://example.invalid/v1?redirect=password="remaining-secret"',
    '审核https://example.invalid/v1?password="remaining-secret"',
    'https://example.invalid/v1?password=\nhttps://remaining-secret.invalid',
    '{"password=remaining-secret":true}',
    r'审核 [{"nested":{"pass\u0077ord=remaining-secret":true}}]',
    json.dumps({"body": json.dumps({'{"password":"remaining-secret"}': True})}),
    "password=abc'def {\"password\":\n  \"remaining-secret\"}",
    'password=abc"def {"password":\r\n  "remaining-secret"}',
    'password=abc“def [{"nested":{"api_key":\n  "remaining-secret"}}]',
    '{"pass\\u0077ord":\n  "remaining-secret"',
    '审核 [{"nested":{"api\\u005fkey":\n  "remaining-secret"}}',
    '审核 {"nested":[{"pass\\u0077ord":"remaining-secret","password":"masked"}]}',
    '审核 {"nested":[{"pass\\u0077ord":"remaining-secret' + "\\",
    '审核 ' + json.dumps({"details": ['{"pass\\u0077ord":\n "remaining-secret"']}),
    'password=abc\'def {"pass\\u0077ord":\n  "remaining-secret"\ncontinued',
])
def test_ambiguous_audit_text_fails_closed_on_write_read_and_search(api_env, text):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    diff = {"comments": [{"body": text}]}
    with Session() as db:
        entry = log_audit(db, actor_id=None, action="review.comment", resource_type="submission",
                          summary=text, diff=diff)
        db.refresh(entry)
        for value in (entry.summary, entry.diff_json):
            assert "[REDACTED]" in value and "remaining-secret" not in value
        db.add(AuditLog(action="review.comment", resource_type="submission", summary=text,
                        diff_json=json.dumps(diff)))
        db.commit()

    endpoint = "/api/admin/audit-logs"
    result = client.get(endpoint, headers=headers, params={"action": "review.comment"}).json()
    assert len(result["items"]) == 2
    for item in result["items"]:
        for value in (item["summary"], item["diff"]["comments"][0]["body"]):
            assert "[REDACTED]" in value and "remaining-secret" not in value
    for param in ("keyword", "q"):
        result = client.get(endpoint, headers=headers, params={param: "remaining-secret"}).json()
        assert result["total"] == 0 and result["items"] == []


def test_nested_audit_keys_and_surrogates_on_write_and_legacy_read(api_env):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    text = r'{"note":"\ud800","ok":"\ud83d\ude00","nested":[{"\udfff":"hidden"}]}'
    deep = {"password=remaining-secret": True}
    for _ in range(60):
        deep = {"child": deep}
    diff = {"comments": [json.loads(text), {"password=remaining-secret": True},
                         {"https://host/v1/token=remaining-secret": True}, deep]}
    with Session() as db:
        entry = log_audit(db, actor_id=None, action="review.comment", resource_type="submission",
                          summary=text, diff=diff)
        db.refresh(entry)
        assert "remaining-secret" not in entry.diff_json and "hidden" not in entry.diff_json
        assert json.loads(entry.summary)["note"] == "\ufffd"
        db.add(AuditLog(action="review.comment", resource_type="submission", summary=text,
                        diff_json=json.dumps(diff)))
        db.commit()

    response = client.get("/api/admin/audit-logs?action=review.comment", headers=headers)
    assert response.is_success and "remaining-secret" not in response.text and "hidden" not in response.text
    items = response.json()["items"]
    assert len(items) == 2
    for item in items:
        note = item["diff"]["comments"][0]
        assert note["note"] == "\ufffd" and note["ok"] == "😀"
        assert json.loads(item["summary"])["ok"] == "😀"


def test_review_audit_redacted_before_storage(api_env):
    _, Session = api_env
    url = "https://user:pa'ss@example.com/v1?token=secret"
    with Session() as db:
        entry = log_audit(db, actor_id=None, action="review.comment", resource_type="submission",
                          summary=f"Review: {url}", diff={"comments": [{"comment": url, "Cookie": "sid"}]})
        db.refresh(entry)
        assert entry.summary == "Review: https://example.com/v1"
        assert json.loads(entry.diff_json) == {
            "comments": [{"comment": "https://example.com/v1", "Cookie": "***REDACTED***"}]
        }


def test_legacy_audit_secrets_redacted_on_read(api_env):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "https://u:p'w@host/v1?k=1"
    with Session() as db:
        db.add(AuditLog(action="review.comment", resource_type="submission", summary=url,
                        diff_json=json.dumps({"api_key": "sk-legacy-123", "password": "pw", "comment": url})))
        db.commit()
    response = client.get("/api/admin/audit-logs?action=review.comment", headers=headers)
    item = response.json()["items"][0]
    assert item["summary"] == "https://host/v1"
    assert item["diff"] == {"api_key": "***REDACTED***", "password": "***REDACTED***", "comment": "https://host/v1"}


def test_legacy_url_allows_unrelated_save_and_same_target_repair(api_env):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    endpoint = "/api/admin/settings"
    key = "ocr.api_base_url"
    clean = "https://host/v1"
    assert client.put(endpoint, headers=headers, json={"items": [
        {"key": key, "value": clean, "version": 0}, {"key": "ocr.api_key", "value": "sk-existing"},
    ]}).is_success
    with Session() as db:
        db.get(AppSetting, key).value_json = json.dumps("https://user:pass@host/v1?q=1#hidden")
        db.commit()
    response = client.put(endpoint, headers=headers, json={"items": [{"key": "ocr.timeout_seconds", "value": 45}]})
    assert response.is_success, response.text
    response = client.put(endpoint, headers=headers, json={"items": [{"key": "export.default_format", "value": "csv"}]})
    assert response.is_success, response.text
    items = {i["key"]: i for i in client.get(endpoint, headers=headers).json()["items"]}
    assert items["export.default_format"]["value"] == "csv"
    assert items[key]["needs_url_resave"] is True and items[key]["value"] == clean
    plan = client.get(endpoint + "/rollback-preview", headers=headers).json()
    assert plan["available"]
    rollback = client.post(endpoint + "/rollback", headers=headers, json={"audit_log_id": plan["audit_log_id"]})
    assert rollback.json()["rolled_back_keys"] == ["export.default_format"]
    for target in ("https://other/v1", "https://host/v2"):
        assert client.put(endpoint, headers=headers, json={"items": [{"key": key, "value": target}]}).status_code == 400
    saved = client.put(endpoint, headers=headers, json={"items": [
        {"key": key, "value": clean, "version": items[key]["version"]},
    ]})
    assert saved.is_success, saved.text
    assert next(i for i in saved.json()["items"] if i["key"] == key)["needs_url_resave"] is False
    with Session() as db:
        assert json.loads(db.get(AppSetting, key).value_json) == clean
        assert SettingsService.get_effective(db).ocr_api_key == "sk-existing"


def test_rollback_settings(api_env):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"

    def preview():
        return client.get(url + "/rollback-preview", headers=headers).json()

    def rollback(plan):
        return client.post(url + "/rollback", headers=headers, json={"audit_log_id": plan["audit_log_id"]})

    assert not preview()["available"]
    assert client.put(url, headers=headers, json={"items": [{"key": "ocr.model", "value": "previous"}]}).is_success
    stale = preview()
    secret = "sk-private-rollback-test"
    assert client.put(url, headers=headers, json={"items": [
        {"key": "ocr.model", "clear": True}, {"key": "ocr.timeout_seconds", "value": 23},
        {"key": "ocr.api_key", "value": secret},
        {"key": "ocr.api_base_url", "value": "https://api.openai.com/v1", "version": 0},
    ]}).is_success
    assert rollback(stale).status_code == 409
    plan = preview()
    assert plan["available"] and secret not in json.dumps(plan)
    assert plan["skipped_secret_keys"] == ["ocr.api_key"]
    changes = {c["key"]: c for c in plan["changes"]}
    assert changes["ocr.timeout_seconds"]["target_clear"]
    assert changes["ocr.model"]["target_value"] == "previous"
    response = rollback(plan)
    assert response.is_success and secret not in response.text
    assert set(response.json()["rolled_back_keys"]) == set(changes)
    with Session() as db:
        assert db.get(AppSetting, "ocr.timeout_seconds") is None
        assert SettingsService.get_effective(db).ocr_model == "previous"
        assert SettingsService.get_effective(db).ocr_api_key == secret
    assert rollback(plan).status_code == 409
    assert not preview()["available"]


def test_public_model_and_fallback_redacted_on_get_and_rollback(api_env, monkeypatch):
    client, _ = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"
    monkeypatch.setattr(config_module.settings, "OCR_MODEL", "password=env-secret")
    response = client.get(url, headers=headers)
    assert response.is_success and "env-secret" not in response.text
    model = next(i for i in response.json()["items"] if i["key"] == "ocr.model")
    assert model["value"] == model["fallback_value"] == "password=[REDACTED]"
    assert client.put(url, headers=headers, json={"items": [{"key": "ocr.timeout_seconds", "value": 23}]}).is_success
    plan = client.get(url + "/rollback-preview", headers=headers).json()
    response = client.post(url + "/rollback", headers=headers, json={"audit_log_id": plan["audit_log_id"]})
    assert response.is_success and "env-secret" not in response.text
    model = next(i for i in response.json()["settings"]["items"] if i["key"] == "ocr.model")
    assert model["value"] == model["fallback_value"] == "password=[REDACTED]"


@pytest.mark.parametrize("second_update", [{"value": "changed-model"}, {"clear": True}])
def test_rollback_preserves_explicit_override_equal_to_default(api_env, second_update):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"
    for update in ({"value": "gpt-4o-mini"}, second_update):
        response = client.put(url, headers=headers, json={"items": [{"key": "ocr.model", **update}]})
        assert response.is_success
        if update.get("clear"):
            model = next(i for i in response.json()["items"] if i["key"] == "ocr.model")
            assert model["source"] in ("env", "default") and model["value"] == "gpt-4o-mini"
        plan = client.get(url + "/rollback-preview", headers=headers).json()
        assert plan["available"] and plan["changes"][0]["target_clear"] is (update != second_update)
    restored = client.post(url + "/rollback", headers=headers, json={"audit_log_id": plan["audit_log_id"]})
    assert restored.is_success
    model = next(i for i in restored.json()["settings"]["items"] if i["key"] == "ocr.model")
    assert model["source"] == "db"
    with Session() as db:
        assert json.loads(db.get(AppSetting, "ocr.model").value_json) == "gpt-4o-mini"


def test_rollback_blocks_bound_url(api_env):
    client, _ = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"
    assert client.put(url, headers=headers, json={"items": [
        {"key": "ocr.api_key", "value": "sk-bound-key"},
        {"key": "ocr.api_base_url", "value": "https://example.org/v1", "version": 0},
    ]}).is_success
    plan = client.get(url + "/rollback-preview", headers=headers).json()
    assert not plan["available"] and "API Key" in plan["blocked_reason"]
    assert client.post(url + "/rollback", headers=headers,
                       json={"audit_log_id": plan["audit_log_id"]}).status_code == 400


def test_simulate_thresholds_without_saving(api_env):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    with Session() as db:
        sub = Submission(submission_no="sim", uploader_id=db.scalar(select(User.id)), work_date=date.today())
        sub.records = [WorkRecord(confidence=0.8), WorkRecord(quantity=400),
                       WorkRecord(unit_price=40), WorkRecord()]
        db.add(sub)
        db.commit()
    url = "/api/admin/settings/simulate-impact"
    draft = {"validation.ocr_low_confidence_threshold": 0.8,
             "validation.workload_high_warning_threshold": 300, "reconcile.max_reasonable_price": 30}
    response = client.post(url, headers=headers, json={"draft_values": draft})
    assert response.json() == {"current_hits": 1, "proposed_hits": 2, "delta": 1, "sample_size": 4}
    assert client.post(url, headers=headers, json={"max_reasonable_price": 30}).json()["delta"] == 1
    assert client.post(url, headers=headers, json={"ocr_low_confidence_threshold": 2}).status_code == 422


def test_fallback_and_connection_draft(api_env, monkeypatch, caplog):
    client, _ = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"
    monkeypatch.setattr(config_module.settings, "OCR_API_KEY", "env-secret-value")
    monkeypatch.setattr(config_module.settings, "OCR_MODEL", "env-model")
    saved = client.put(url, headers=headers, json={"items": [
        {"key": "ocr.api_key", "value": "saved-secret-value"},
        {"key": "ocr.api_base_url", "value": config_module.settings.OCR_API_BASE_URL, "version": 0},
        {"key": "ocr.model", "value": "saved-model"},
    ]})
    for response in (saved, client.get(url, headers=headers)):
        items = {i["key"]: i for i in response.json()["items"]}
        assert items["ocr.model"]["fallback_source"] == "env"
        assert items["ocr.model"]["fallback_value"] == "env-model"
        assert items["ocr.model"]["value"] == "saved-model"
        assert "env-secret-value" not in response.text
        assert "saved-secret-value" not in response.text

    calls = []

    class ProbeClient(httpx.Client):
        def post(self, url, *, headers, json):
            calls.append((url, headers["Authorization"], json["model"]))
            return httpx.Response(401, text=headers["Authorization"])

    monkeypatch.setattr(httpx, "Client", ProbeClient)
    draft = {"provider": "vision_api", "api_base_url": "https://example.test/v1",
             "api_key": "draft-secret-value", "model": "draft-model"}
    reset = {**draft, "clear_keys": ["ocr.api_key", "model"]}
    blocked = client.post(url + "/test-connection", headers=headers, json=reset)
    assert blocked.status_code == 400
    for payload in (draft, {**reset, "api_base_url": "https://api.openai.com/v1"}):
        result = client.post(url + "/test-connection", headers=headers, json=payload)
        assert result.status_code == 200, result.text
        assert "secret-value" not in result.text + caplog.text
    assert calls == [
        ("https://example.test/v1/chat/completions", "Bearer draft-secret-value", "draft-model"),
        ("https://api.openai.com/v1/chat/completions", "Bearer env-secret-value", "env-model"),
    ]


def test_new_key_requires_versioned_ocr_target(api_env):
    client, _ = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    key = {"key": "ocr.api_key", "value": "new-secret"}
    for target in ([], [{"key": "ocr.api_base_url", "value": config_module.settings.OCR_API_BASE_URL}]):
        response = client.put("/api/admin/settings", headers=headers, json={"items": [key, *target]})
        assert response.status_code == 400


def test_stale_admin_cannot_bind_new_key_to_changed_ocr_target(api_env):
    client, Session = api_env
    with Session() as db:
        db.scalar(select(User).where(User.username == "finance1")).role = "admin"
        db.commit()
    a = _auth(_login(client, "admin", "admin123"))
    b = _auth(_login(client, "finance1", "finance123"))
    url = "/api/admin/settings"

    def read_target(headers):
        items = client.get(url, headers=headers).json()["items"]
        target = next(i for i in items if i["key"] == "ocr.api_base_url")
        return {k: target[k] for k in ("key", "value", "version")}

    old = read_target(a)
    other = read_target(b)
    assert old == other and old["version"] == 0
    changed = "https://other.test/v1"
    saved = client.put(url, headers=b, json={"items": [{**other, "value": changed}]})
    assert saved.status_code == 200, saved.text
    stale = client.put(url, headers=a, json={"items": [
        {"key": "ocr.api_key", "value": "new-secret", "version": 0}, old,
    ]})
    assert stale.status_code == 409
    assert stale.json()["detail"] == "接口地址已被其他管理员修改，请刷新确认后再提交 API Key"
    with Session() as db:
        assert db.get(AppSetting, "ocr.api_key") is None
        assert json.loads(db.get(AppSetting, "ocr.api_base_url").value_json) == changed


def test_changed_ocr_target_never_reuses_saved_key(api_env, monkeypatch):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"
    original = "https://original.test/v1"
    changed = "https://other.test/v1"
    saved = client.put(url, headers=headers, json={"items": [
        {"key": "ocr.api_base_url", "value": original, "version": 0},
        {"key": "ocr.api_key", "value": "saved-secret-value"},
    ]})
    assert saved.status_code == 200, saved.text
    calls = []

    class ProbeClient(httpx.Client):
        def post(self, url, **kwargs):
            calls.append((url, kwargs["headers"]["Authorization"]))
            return httpx.Response(401)

    monkeypatch.setattr(httpx, "Client", ProbeClient)
    for key in ({}, {"api_key": ""}, {"api_key": "  "}):
        draft = {"provider": "vision_api", "api_base_url": changed, **key}
        items = [{"key": f"ocr.{k}", "value": v} for k, v in draft.items()]
        for response in (
            client.post(url + "/test-connection", headers=headers, json=draft),
            client.put(url, headers=headers, json={"items": items}),
        ):
            assert response.status_code == 400, response.text
            assert response.json()["detail"] == "修改接口地址时必须显式提供对应的新 API Key，禁止将已保存密钥发送至新地址"
    assert calls == []
    with Session() as db:
        effective = SettingsService.get_effective(db)
        assert effective.ocr_api_base_url == original
        assert effective.ocr_api_key == "saved-secret-value"
    same = {"provider": "vision_api", "api_base_url": f" {original}/ "}
    assert client.post(url + "/test-connection", headers=headers, json=same).status_code == 200
    assert calls == [(original + "/chat/completions", "Bearer saved-secret-value")]


@pytest.mark.parametrize("url, expected_key", [
    ("https://legacy.test/v1", ""),
    (" https://api.openai.com/v1/ ", "env-secret-value"),
])
def test_legacy_ocr_url_binds_env_key_to_default(api_env, monkeypatch, url, expected_key):
    _, Session = api_env
    monkeypatch.setattr(config_module.settings, "OCR_API_KEY", "env-secret-value")
    with Session() as db:
        db.add(AppSetting(key="ocr.api_base_url", value_json=json.dumps(url)))
        db.commit()
        SettingsService.invalidate_cache()
        effective = SettingsService.get_effective(db)
        assert effective.ocr_api_base_url == url
        assert effective.ocr_api_key == expected_key


def test_ocr_target_snapshot_and_put_writer_lock(api_env, monkeypatch):
    client, _ = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    monkeypatch.setattr(config_module.settings, "OCR_API_KEY", "env-secret-value")
    reads = []
    writer = None

    @event.listens_for(db_module.engine, "after_cursor_execute")
    def trace(conn, cursor, statement, parameters, context, executemany):
        nonlocal writer
        if statement == "BEGIN IMMEDIATE":
            writer = conn
        if statement.startswith("SELECT") and "FROM app_settings" in statement:
            reads.append(conn is writer and conn.connection.driver_connection.in_transaction)

    url = "/api/admin/settings"
    custom = "https://custom.test/v1"
    probe = client.post(url + "/test-connection", headers=headers, json={"api_base_url": custom})
    assert probe.status_code == 400
    assert reads == [False]
    reads.clear()
    response = client.put(url, headers=headers, json={"items": [
        {"key": "ocr.api_base_url", "value": custom},
    ]})
    assert response.status_code == 400
    assert "环境变量中的 API Key" in response.json()["detail"]
    assert reads == [True]


@pytest.mark.parametrize("clear_saved_key", [False, True])
def test_env_key_never_used_for_custom_target(api_env, monkeypatch, clear_saved_key):
    client, Session = api_env
    monkeypatch.setattr(config_module.settings, "OCR_API_KEY", "env-secret-value")
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"
    custom = "https://custom.test/v1"
    target = {"key": "ocr.api_base_url", "value": custom, "version": 0}
    if clear_saved_key:
        saved = client.put(url, headers=headers, json={"items": [
            target, {"key": "ocr.api_key", "value": "saved-secret-value"},
        ]})
        assert saved.status_code == 200, saved.text
        draft = {"clear_api_key": True}
        item = {"key": "ocr.api_key", "clear": True}
    else:
        draft = {"api_base_url": custom}
        item = target

    def unexpected_probe(**kwargs):
        pytest.fail("禁止向自定义地址发起连接探测")

    monkeypatch.setattr(httpx, "Client", unexpected_probe)
    for response in (
        client.post(url + "/test-connection", headers=headers, json={"provider": "vision_api", **draft}),
        client.put(url, headers=headers, json={"items": [item]}),
    ):
        assert response.status_code == 400, response.text
        assert response.json()["detail"] == "环境变量中的 API Key 仅限用于默认接口地址，自定义接口地址必须显式提供独立的 API Key"
    with Session() as db:
        effective = SettingsService.get_effective(db)
        assert effective.ocr_api_base_url == (custom if clear_saved_key else config_module.settings.OCR_API_BASE_URL)
        assert effective.ocr_api_key == ("saved-secret-value" if clear_saved_key else "env-secret-value")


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
                {"key": "ocr.api_base_url", "value": config_module.settings.OCR_API_BASE_URL, "version": 0},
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
