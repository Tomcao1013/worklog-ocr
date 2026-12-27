import pytest
from test_admin_settings_api import _auth, _login
from test_admin_settings_api import api_env as api_env  # noqa: PLC0414

from app.core.config import settings
from app.services.settings_service import SettingsService


@pytest.mark.parametrize("key, first, second", [
    ("ocr.model", "gpt-4o-mini", "new-model"),
    ("ocr.timeout_seconds", 23, 42),
    ("backup.interval_days", 1, 365),
])
def test_rollback_recreate_rejects_stale_versions(api_env, key, first, second):
    client, Session = api_env
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"

    def item(settings):
        return next(i for i in settings["items"] if i["key"] == key)

    def read():
        response = client.get(url, headers=headers)
        assert response.status_code == 200, response.text
        return item(response.json())

    def put(value, version):
        return client.put(url, headers=headers, json={"items": [
            {"key": key, "value": value, "version": version},
        ]})

    initial = read()
    assert initial["version"] == 0
    saved = put(first, initial["version"])
    assert saved.status_code == 200, saved.text
    stale = item(saved.json())
    assert stale["source"] == "db" and stale["version"] == 1

    preview = client.get(url + "/rollback-preview", headers=headers)
    assert preview.status_code == 200 and preview.json()["available"]
    rollback = client.post(url + "/rollback", headers=headers,
                           json={"audit_log_id": preview.json()["audit_log_id"]})
    assert rollback.status_code == 200, rollback.text
    inherited = item(rollback.json()["settings"])
    assert inherited["source"] == initial["source"] != "db"
    assert inherited["value"] == initial["value"]
    assert inherited["version"] > stale["version"]

    SettingsService.invalidate_cache()
    with Session() as db:
        engine = db.get_bind()
    engine.dispose()
    assert read() == inherited
    assert put(first, initial["version"]).status_code == 409
    recreated = put(second, inherited["version"])
    assert recreated.status_code == 200, recreated.text
    current = item(recreated.json())
    assert current["version"] > inherited["version"]
    assert current["source"] == "db" and current["value"] == second
    assert put(first, stale["version"]).status_code == 409
    assert read() == current


def test_api_key_clear_recreate_rejects_stale_window_at_same_url(api_env, monkeypatch):
    client, Session = api_env
    monkeypatch.setattr(settings, "OCR_API_KEY", "fixture-env-key")
    headers = _auth(_login(client, "admin", "admin123"))
    url = "/api/admin/settings"

    def snapshot(response):
        assert response.status_code == 200, response.text
        return {i["key"]: i for i in response.json()["items"]}

    initial = snapshot(client.get(url, headers=headers))
    target = initial["ocr.api_base_url"]

    def put(key, value):
        items = [{"key": "ocr.api_key", "version": key["version"], "value": value, "clear": value is None}]
        if value is not None:
            items.append({k: target[k] for k in ("key", "version", "value")})
        return client.put(url, headers=headers, json={"items": items})

    stale = snapshot(put(initial["ocr.api_key"], "fixture-first-key"))["ocr.api_key"]
    inherited = snapshot(put(stale, None))["ocr.api_key"]
    assert inherited["version"] > stale["version"]
    assert inherited["source"] == "env" and inherited["value"] == initial["ocr.api_key"]["value"]
    with Session() as db:
        assert SettingsService.get_effective(db).ocr_api_key == "fixture-env-key"
    current = snapshot(put(inherited, "fixture-new-key"))
    assert current["ocr.api_key"]["version"] > inherited["version"]
    assert current["ocr.api_base_url"] == target
    assert put(stale, "fixture-stale-key").status_code == 409
    assert put(stale, None).status_code == 409
    SettingsService.invalidate_cache()
    with Session() as db:
        assert SettingsService.get_effective(db).ocr_api_key == "fixture-new-key"
