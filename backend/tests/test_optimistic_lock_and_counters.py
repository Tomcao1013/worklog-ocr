import io
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.api.finance import _generate_submission_no
from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.services import ocr_pipeline
from app.services.ocr.mock import MockOCRProvider
from app.services.settings_service import SettingsService


def _make_png_bytes(width: int = 1000, height: int = 1400) -> bytes:
    img = Image.new("RGB", (width, height), color=(255, 255, 255))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture()
def test_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    SettingsService.invalidate_cache()
    db_file = tmp_path / "test_opt_lock.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(config_module.settings, "DATABASE_URL", f"sqlite:///{db_file}")
    monkeypatch.setattr(config_module.settings, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(config_module.settings, "OCR_PROVIDER", "mock")

    test_engine = db_module._make_engine(f"sqlite:///{db_file}")
    TestingSession = db_module.sessionmaker(
        bind=test_engine, autocommit=False, autoflush=False, expire_on_commit=False
    )

    monkeypatch.setattr(db_module, "engine", test_engine)
    monkeypatch.setattr(db_module, "SessionLocal", TestingSession)

    from app import main as main_module

    monkeypatch.setattr(main_module, "engine", test_engine)
    monkeypatch.setattr(main_module, "SessionLocal", TestingSession)
    monkeypatch.setattr(
        ocr_pipeline, "get_ocr_provider", lambda: MockOCRProvider(delay_seconds=0)
    )

    db_module.Base.metadata.create_all(bind=test_engine)
    with TestingSession() as db:
        seed_default_users(db)
        seed_default_master_data(db)

    def override_get_db():
        db = TestingSession()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[db_module.get_db] = override_get_db
    try:
        with TestClient(app) as client:
            yield client, TestingSession
    finally:
        app.dependency_overrides.clear()
        SettingsService.invalidate_cache()
        test_engine.dispose()


def _login(client: TestClient, username: str, password: str) -> dict[str, str]:
    resp = client.post("/api/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def test_finance_put_increments_version_and_rejects_stale_version(test_env):
    client, _ = test_env
    f1_h = _login(client, "finance1", "finance123")

    sub = client.post(
        "/api/finance/submissions",
        json={"work_date": "2026-12-19", "remark": "v1"},
        headers=f1_h,
    ).json()
    sub_id = sub["id"]
    assert sub["version"] == 1

    # Valid update with current version=1 -> version becomes 2
    r1 = client.put(
        f"/api/finance/submissions/{sub_id}",
        json={"remark": "v2", "version": 1, "records": []},
        headers=f1_h,
    )
    assert r1.status_code == 200, r1.text
    assert r1.json()["version"] == 2

    # Stale update with version=1 -> 409 Conflict
    r_stale = client.put(
        f"/api/finance/submissions/{sub_id}",
        json={"remark": "stale", "version": 1, "records": []},
        headers=f1_h,
    )
    assert r_stale.status_code == 409

    # Update with fresh version=2 -> succeeds and version becomes 3
    r2 = client.put(
        f"/api/finance/submissions/{sub_id}",
        json={"remark": "v3", "version": 2, "records": []},
        headers=f1_h,
    )
    assert r2.status_code == 200
    assert r2.json()["version"] == 3


def test_admin_review_and_reopen_reject_stale_version(test_env):
    client, _ = test_env
    admin_h = _login(client, "admin", "admin123")
    f1_h = _login(client, "finance1", "finance123")

    sub = client.post(
        "/api/finance/submissions",
        json={"work_date": "2026-12-19", "remark": "lock-review"},
        headers=f1_h,
    ).json()
    sub_id = sub["id"]

    up = client.post(
        f"/api/finance/submissions/{sub_id}/images",
        files=[("files", ("sample_0018537.png", _make_png_bytes(), "image/png"))],
        headers=f1_h,
    )
    assert up.status_code == 200, up.text

    # Upload responds before OCR commits; its version cannot overwrite the new rows.
    stale = client.put(
        f"/api/finance/submissions/{sub_id}",
        json={"version": up.json()["version"], "records": [], "deleted_record_ids": []},
        headers=f1_h,
    )
    assert stale.status_code == 409

    detail = client.get(f"/api/finance/submissions/{sub_id}", headers=f1_h).json()
    submitted = client.post(
        f"/api/finance/submissions/{sub_id}/submit", json={"version": detail["version"]}, headers=f1_h
    )
    assert submitted.status_code == 200, submitted.text
    cur_ver = submitted.json()["version"]

    # Stale review version -> 409
    stale_review = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={"action": "approve", "review_comment": "ok", "version": cur_ver - 1},
        headers=admin_h,
    )
    assert stale_review.status_code == 409

    # Correct review version -> 200 and increments version
    ok_review = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={
            "action": "approve",
            "review_comment": "ok",
            "version": cur_ver,
            "risk_acknowledgements": ["ROW_SUM_MISMATCH", "WORKLOAD_HIGH_WARNING"],
        },
        headers=admin_h,
    )
    assert ok_review.status_code == 200, ok_review.text
    approved_ver = ok_review.json()["version"]
    assert approved_ver == cur_ver + 1

    # Stale reopen version -> 409
    stale_reopen = client.post(
        f"/api/admin/submissions/{sub_id}/reopen",
        json={"reason": "recheck", "version": cur_ver},
        headers=admin_h,
    )
    assert stale_reopen.status_code == 409

    # Correct reopen version -> 200 and increments version
    ok_reopen = client.post(
        f"/api/admin/submissions/{sub_id}/reopen",
        json={"reason": "recheck", "version": approved_ver},
        headers=admin_h,
    )
    assert ok_reopen.status_code == 200, ok_reopen.text
    assert ok_reopen.json()["version"] == approved_ver + 1


def test_atomic_submission_counter_generates_sequential_unique_numbers(test_env):
    client, Session = test_env
    f1_h = _login(client, "finance1", "finance123")

    # Direct counter calls produce sequential 0001, 0002, 0003
    generated: list[str] = []
    with Session() as db:
        for _ in range(3):
            generated.append(_generate_submission_no(db))
        db.commit()

    assert len(set(generated)) == 3
    for idx, sub_no in enumerate(generated, start=1):
        assert re.fullmatch(r"SUB-\d{8}-\d{4}", sub_no), sub_no
        assert sub_no.endswith(f"-{idx:04d}")

    # API-created submissions continue the same sequence without collision
    api_nos = []
    for _ in range(3):
        resp = client.post(
            "/api/finance/submissions",
            json={"work_date": "2026-12-19"},
            headers=f1_h,
        )
        assert resp.status_code == 201, resp.text
        api_nos.append(resp.json()["submission_no"])

    assert api_nos[0].endswith("-0004")
    assert api_nos[1].endswith("-0005")
    assert api_nos[2].endswith("-0006")
    assert len(set(generated + api_nos)) == 6
