import hashlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_users
from app.main import app
from app.services.ocr.mock import MockOCRProvider


def _make_png_with_template(target_mod: int) -> bytes:
    """Create minimal valid PNG-like bytes whose sha256[0] % 3 == target_mod."""
    header = b"\x89PNG\r\n\x1a\n"
    for i in range(1000):
        candidate = header + f"test-image-seed-{i}".encode("ascii")
        if hashlib.sha256(candidate).digest()[0] % 3 == target_mod:
            return candidate
    raise RuntimeError("Could not find matching payload")


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "test.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(config_module.settings, "DATABASE_URL", f"sqlite:///{db_file}")
    monkeypatch.setattr(config_module.settings, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(config_module.settings, "OCR_PROVIDER", "mock")

    test_engine = db_module._make_engine(f"sqlite:///{db_file}")
    TestSessionLocal = db_module.sessionmaker(
        bind=test_engine, autocommit=False, autoflush=False, expire_on_commit=False
    )

    monkeypatch.setattr(db_module, "engine", test_engine)
    monkeypatch.setattr(db_module, "SessionLocal", TestSessionLocal)

    from app import main as main_module

    monkeypatch.setattr(main_module, "engine", test_engine)
    monkeypatch.setattr(main_module, "SessionLocal", TestSessionLocal)

    # Speed up mock OCR in tests
    from app.api import finance as finance_api_module

    monkeypatch.setattr(finance_api_module, "get_ocr_provider", lambda: MockOCRProvider(delay_seconds=0))

    db_module.Base.metadata.create_all(bind=test_engine)
    with TestSessionLocal() as db:
        seed_default_users(db)

    def override_get_db():
        db = TestSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[db_module.get_db] = override_get_db
    try:
        with TestClient(app) as c:
            yield c
    finally:
        app.dependency_overrides.clear()
        test_engine.dispose()


def _login(client: TestClient, username: str, password: str) -> str:
    resp = client.post("/api/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    return resp.json()["access_token"]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def test_auth_and_role_isolation(client: TestClient):
    # Invalid password
    resp = client.post("/api/auth/login", json={"username": "admin", "password": "wrong"})
    assert resp.status_code == 401

    admin_token = _login(client, "admin", "admin123")
    f1_token = _login(client, "finance1", "finance123")
    f2_token = _login(client, "finance2", "finance123")

    # /me works
    assert client.get("/api/auth/me", headers=_auth(f1_token)).json()["role"] == "finance"
    assert client.get("/api/auth/me", headers=_auth(admin_token)).json()["role"] == "admin"

    # Finance cannot call admin endpoints
    assert client.get("/api/admin/stats", headers=_auth(f1_token)).status_code == 403
    assert client.get("/api/admin/users", headers=_auth(f1_token)).status_code == 403

    # Admin cannot call finance endpoints
    assert client.get("/api/finance/submissions", headers=_auth(admin_token)).status_code == 403

    # Finance1 creates submission + uploads image; finance2 cannot access either
    sub = client.post("/api/finance/submissions", json={"work_date": "2026-12-17"}, headers=_auth(f1_token)).json()
    img_bytes = _make_png_with_template(0)
    up = client.post(
        f"/api/finance/submissions/{sub['id']}/images",
        files=[("files", ("sheet1.png", img_bytes, "image/png"))],
        headers=_auth(f1_token),
    )
    assert up.status_code == 200, up.text
    image_id = up.json()["images"][0]["id"]

    assert client.get(f"/api/finance/submissions/{sub['id']}", headers=_auth(f2_token)).status_code == 403
    assert client.get(f"/api/files/images/{image_id}", headers=_auth(f2_token)).status_code == 403
    assert client.get(f"/api/files/images/{image_id}").status_code == 401

    # Owner and admin can fetch image
    assert client.get(f"/api/files/images/{image_id}", headers=_auth(f1_token)).status_code == 200
    assert client.get(f"/api/files/images/{image_id}", headers=_auth(admin_token)).status_code == 200


def test_full_finance_and_admin_lifecycle_and_csv(client: TestClient):
    admin_token = _login(client, "admin", "admin123")
    f1_token = _login(client, "finance1", "finance123")

    # 1. Create empty draft; cannot submit without image & records
    sub = client.post(
        "/api/finance/submissions",
        json={"work_date": "2026-12-17", "remark": "早班单据"},
        headers=_auth(f1_token),
    ).json()
    sub_id = sub["id"]
    assert sub["submission_no"].startswith("SUB-")

    bad_submit = client.post(f"/api/finance/submissions/{sub_id}/submit", headers=_auth(f1_token))
    assert bad_submit.status_code == 400
    assert "validation" in bad_submit.json()
    assert bad_submit.json()["validation"]["can_submit"] is False

    # 2. Upload 2 images (template 0 & template 1 -> shares E1001 cross-page duplicate + low conf)
    img0 = _make_png_with_template(0)
    img1 = _make_png_with_template(1)
    up = client.post(
        f"/api/finance/submissions/{sub_id}/images",
        files=[
            ("files", ("page1.png", img0, "image/png")),
            ("files", ("page2.png", img1, "image/png")),
        ],
        headers=_auth(f1_token),
    )
    assert up.status_code == 200, up.text
    detail = up.json()
    assert len(detail["images"]) == 2
    assert len(detail["records"]) == 11  # 6 + 5
    assert detail["validation"]["can_submit"] is True
    assert detail["validation"]["warning_count"] >= 4  # duplicates + low conf + zero workload

    # Verify cross-page duplicate E1001 detected
    e1001_ids = [str(r["id"]) for r in detail["records"] if r["staff_code"] == "E1001"]
    assert len(e1001_ids) == 2
    for rid in e1001_ids:
        codes = [w["code"] for w in detail["validation"]["record_issues"][rid]["warnings"]]
        assert "duplicate_staff_code" in codes

    # 3. Edit first record, break second record (empty name), save draft (should succeed!)
    records_payload = [
        {
            "id": r["id"],
            "image_id": r["image_id"],
            "row_index": idx,
            "staff_name": r["staff_name"],
            "staff_code": r["staff_code"],
            "workload": r["workload"],
            "unit": r["unit"],
            "note": r["note"],
            "is_verified": r["is_verified"],
        }
        for idx, r in enumerate(detail["records"])
    ]
    orig_first_workload = records_payload[0]["workload"]
    records_payload[0]["workload"] = 135.0
    records_payload[0]["is_verified"] = True
    records_payload[1]["staff_name"] = ""  # invalid for submit, allowed in draft

    # Add a manually created row
    records_payload.append(
        {
            "id": None,
            "image_id": detail["images"][0]["id"],
            "row_index": len(records_payload),
            "staff_name": "手工补录",
            "staff_code": "E9999",
            "workload": 50.0,
            "unit": "件",
            "note": "漏扫补录",
            "is_verified": True,
        }
    )

    saved = client.put(
        f"/api/finance/submissions/{sub_id}",
        json={"work_date": "2026-12-17", "remark": "早班单据-已核", "records": records_payload},
        headers=_auth(f1_token),
    )
    assert saved.status_code == 200, saved.text
    saved_data = saved.json()
    assert len(saved_data["records"]) == 12

    # First record marked manually edited, snapshot preserved
    rec0 = saved_data["records"][0]
    assert rec0["is_manually_edited"] is True
    assert rec0["ocr_snapshot"]["workload"] == orig_first_workload

    # Manually added record has null snapshot and is_manually_edited=True
    manual_rec = next(r for r in saved_data["records"] if r["staff_code"] == "E9999")
    assert manual_rec["ocr_snapshot"] is None
    assert manual_rec["is_manually_edited"] is True

    # Submit blocked due to empty staff_name
    assert client.post(f"/api/finance/submissions/{sub_id}/submit", headers=_auth(f1_token)).status_code == 400

    # Fix empty name & submit
    records_payload = [
        {
            "id": r["id"],
            "image_id": r["image_id"],
            "row_index": idx,
            "staff_name": "林芳" if r["id"] == saved_data["records"][1]["id"] else r["staff_name"],
            "staff_code": r["staff_code"],
            "workload": r["workload"],
            "unit": r["unit"],
            "note": r["note"],
            "is_verified": r["is_verified"],
        }
        for idx, r in enumerate(saved_data["records"])
    ]
    client.put(f"/api/finance/submissions/{sub_id}", json={"records": records_payload}, headers=_auth(f1_token))
    submitted = client.post(f"/api/finance/submissions/{sub_id}/submit", headers=_auth(f1_token))
    assert submitted.status_code == 200, submitted.text
    assert submitted.json()["status"] == "pending_review"

    # Cannot edit while pending_review
    assert (
        client.put(f"/api/finance/submissions/{sub_id}", json={"records": records_payload}, headers=_auth(f1_token)).status_code
        == 400
    )

    # 4. Admin stats & filtered list
    stats = client.get("/api/admin/stats", headers=_auth(admin_token)).json()
    assert stats["pending_review"] == 1
    assert stats["today_submitted"] == 1

    admin_list = client.get(
        "/api/admin/submissions", params={"status": "pending_review", "keyword": "手工补录"}, headers=_auth(admin_token)
    ).json()
    assert admin_list["total"] == 1
    assert admin_list["items"][0]["manually_edited_count"] == 2  # rec0 edited + manual_rec added

    # 5. Reject without comment fails, with comment succeeds
    assert (
        client.post(
            f"/api/admin/submissions/{sub_id}/review",
            json={"action": "reject", "review_comment": "   "},
            headers=_auth(admin_token),
        ).status_code
        == 400
    )

    rejected = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={"action": "reject", "review_comment": "第 1 行工作量请再核对"},
        headers=_auth(admin_token),
    )
    assert rejected.status_code == 200
    assert rejected.json()["status"] == "rejected"

    # Finance sees rejected count == 1
    f_list = client.get("/api/finance/submissions", headers=_auth(f1_token)).json()
    assert f_list["status_counts"]["rejected"] == 1

    # Finance resubmits
    resub = client.post(f"/api/finance/submissions/{sub_id}/submit", headers=_auth(f1_token))
    assert resub.status_code == 200
    assert resub.json()["status"] == "pending_review"

    # Admin approves
    approved = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={"action": "approve", "review_comment": "核对无误"},
        headers=_auth(admin_token),
    )
    assert approved.status_code == 200
    assert approved.json()["status"] == "approved"

    # 6. Single & batch CSV export contain UTF-8 BOM and expected rows
    csv_single = client.get(f"/api/admin/submissions/{sub_id}/export", headers=_auth(admin_token))
    assert csv_single.status_code == 200
    assert csv_single.content.startswith(b"\xef\xbb\xbf")
    text = csv_single.content.decode("utf-8-sig")
    assert "提交单号" in text
    assert "手工补录" in text
    assert "E9999" in text

    csv_batch = client.get("/api/admin/export", params={"status": "approved"}, headers=_auth(admin_token))
    assert csv_batch.status_code == 200
    assert csv_batch.content.startswith(b"\xef\xbb\xbf")
    assert sub["submission_no"] in csv_batch.content.decode("utf-8-sig")


def test_admin_user_management(client: TestClient):
    admin_token = _login(client, "admin", "admin123")

    # Create finance3
    created = client.post(
        "/api/admin/users",
        json={"username": "finance3", "display_name": "王芳-财务", "password": "password123"},
        headers=_auth(admin_token),
    )
    assert created.status_code == 201, created.text
    uid = created.json()["id"]

    # Duplicate username rejected
    dup = client.post(
        "/api/admin/users",
        json={"username": "finance3", "display_name": "重复", "password": "password123"},
        headers=_auth(admin_token),
    )
    assert dup.status_code == 400

    # Reset password
    assert (
        client.patch(f"/api/admin/users/{uid}", json={"password": "newpass456"}, headers=_auth(admin_token)).status_code
        == 200
    )
    assert client.post("/api/auth/login", json={"username": "finance3", "password": "password123"}).status_code == 401
    f3_token = _login(client, "finance3", "newpass456")

    # Deactivate user -> login & existing token blocked
    assert (
        client.patch(f"/api/admin/users/{uid}", json={"is_active": False}, headers=_auth(admin_token)).status_code
        == 200
    )
    assert client.post("/api/auth/login", json={"username": "finance3", "password": "newpass456"}).status_code == 403
    assert client.get("/api/auth/me", headers=_auth(f3_token)).status_code == 401

    # Admin cannot deactivate self
    me_id = client.get("/api/auth/me", headers=_auth(admin_token)).json()["id"]
    assert (
        client.patch(f"/api/admin/users/{me_id}", json={"is_active": False}, headers=_auth(admin_token)).status_code
        == 400
    )
