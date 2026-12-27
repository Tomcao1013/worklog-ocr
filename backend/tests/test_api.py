import io
from pathlib import Path

import openpyxl
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.services import ocr_pipeline
from app.services.ocr.mock import MockOCRProvider


def _make_png_bytes(width: int = 1000, height: int = 1400, color=(255, 255, 255)) -> bytes:
    """Create real valid PNG bytes via Pillow."""
    img = Image.new("RGB", (width, height), color=color)
    draw = ImageDraw.Draw(img)
    draw.rectangle([40, 40, 200, 140], fill=(220, 30, 30))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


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

    monkeypatch.setattr(
        ocr_pipeline, "get_ocr_provider", lambda: MockOCRProvider(delay_seconds=0)
    )

    db_module.Base.metadata.create_all(bind=test_engine)
    with TestSessionLocal() as db:
        seed_default_users(db)
        seed_default_master_data(db)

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


def _record_payload(r: dict, idx: int, **overrides) -> dict:
    base = {
        "id": r["id"],
        "image_id": r["image_id"],
        "row_index": idx,
        "section": r["section"],
        "block_index": r["block_index"],
        "emp_label_raw": r["emp_label_raw"],
        "staff_code": r["staff_code"],
        "staff_name": r["staff_name"],
        "workshop": r["workshop"],
        "process_type": r["process_type"],
        "product_spec": r["product_spec"],
        "quantity": r["quantity"],
        "quantity_source": r["quantity_source"],
        "unit": r["unit"],
        "unit_price": r["unit_price"],
        "note": r["note"],
        "is_verified": r["is_verified"],
        "is_altered": r["is_altered"],
        "resolved_flags": r["resolved_flags"],
        "daily_cells": r["daily_cells"],
    }
    base.update(overrides)
    return base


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
    assert client.get("/api/admin/master-data/employees", headers=_auth(f1_token)).status_code == 403

    # Admin cannot call finance endpoints
    assert client.get("/api/finance/submissions", headers=_auth(admin_token)).status_code == 403

    # Finance1 creates submission + uploads real PNG; finance2 cannot access either
    sub = client.post(
        "/api/finance/submissions", json={"work_date": "2026-12-19"}, headers=_auth(f1_token)
    ).json()
    img_bytes = _make_png_bytes()
    up = client.post(
        f"/api/finance/submissions/{sub['id']}/images",
        files=[("files", ("sample_0018537.png", img_bytes, "image/png"))],
        headers=_auth(f1_token),
    )
    assert up.status_code == 200, up.text
    image_id = up.json()["images"][0]["id"]

    assert client.get(f"/api/finance/submissions/{sub['id']}", headers=_auth(f2_token)).status_code == 403
    assert client.get(f"/api/files/images/{image_id}", headers=_auth(f2_token)).status_code == 403
    assert client.get(f"/api/files/images/{image_id}").status_code == 401

    # Owner can fetch proc variant; admin cannot view a finance draft image (SEC-001)
    proc_resp = client.get(f"/api/files/images/{image_id}?variant=proc", headers=_auth(f1_token))
    assert proc_resp.status_code == 200
    assert proc_resp.headers["content-type"].startswith("image/jpeg")
    assert client.get(f"/api/files/images/{image_id}?variant=orig", headers=_auth(admin_token)).status_code == 403

    # Once submitted, admin can fetch orig variant
    detail = client.get(f"/api/finance/submissions/{sub['id']}", headers=_auth(f1_token)).json()
    submitted = client.post(
        f"/api/finance/submissions/{sub['id']}/submit",
        json={"version": detail["version"]},
        headers=_auth(f1_token),
    )
    assert submitted.status_code == 200, submitted.text
    orig_resp = client.get(f"/api/files/images/{image_id}?variant=orig", headers=_auth(admin_token))
    assert orig_resp.status_code == 200
    assert orig_resp.content == img_bytes


def test_full_finance_and_admin_lifecycle_and_exports(client: TestClient):
    admin_token = _login(client, "admin", "admin123")
    f1_token = _login(client, "finance1", "finance123")

    # 1. Create empty draft; cannot submit without image & records
    sub = client.post(
        "/api/finance/submissions",
        json={"work_date": "2026-12-19", "remark": "早班单据"},
        headers=_auth(f1_token),
    ).json()
    sub_id = sub["id"]
    assert sub["submission_no"].startswith("SUB-")

    submit_url = f"/api/finance/submissions/{sub_id}/submit"
    bad_submit = client.post(submit_url, json={"version": sub["version"]}, headers=_auth(f1_token))
    assert bad_submit.status_code == 400
    assert bad_submit.json()["validation"]["can_submit"] is False

    # 2. Upload 2 real PNGs corresponding to sample 0018537 (16 rows) and sample 0018730 (10 rows)
    up = client.post(
        f"/api/finance/submissions/{sub_id}/images",
        files=[
            ("files", ("sample_0018537.png", _make_png_bytes(1000, 1400), "image/png")),
            ("files", ("sample_0018730.png", _make_png_bytes(1000, 1400), "image/png")),
        ],
        headers=_auth(f1_token),
    )
    assert up.status_code == 200, up.text

    detail = client.get(f"/api/finance/submissions/{sub_id}", headers=_auth(f1_token)).json()
    assert len(detail["images"]) == 2
    assert {img["sheet_no"] for img in detail["images"]} == {"0018537", "0018730"}
    assert len(detail["records"]) == 26  # 16 + 10
    assert detail["validation"]["can_submit"] is True
    assert detail["validation"]["warning_count"] >= 2

    # Verify sheet/record flags use 3-tier list format
    img_18730 = next(img for img in detail["images"] if img["sheet_no"] == "0018730")
    assert any(f["code"] == "CROSS_PROCESS_DIFF" for f in img_18730["flags"])
    rec_503 = next(
        r for r in detail["records"] if r["image_id"] == img_18730["id"] and r["staff_code"] == "503"
    )
    rec_503_codes = [f["code"] for f in detail["validation"]["record_issues"].get(str(rec_503["id"]), [])]
    assert "ALTERED_HANDWRITING" in rec_503_codes
    assert rec_503["amount"] is not None
    assert rec_503["process_type"] == "main"

    # 3. Edit first record, break second record (invalid emp_code), add manual row; save draft succeeds
    records_payload = [_record_payload(r, idx) for idx, r in enumerate(detail["records"])]
    orig_first_qty = records_payload[0]["quantity"]
    records_payload[0]["quantity"] = 200.0
    records_payload[0]["is_verified"] = True
    records_payload[1]["staff_code"] = ""  # red error on submit, allowed in draft
    records_payload[1]["emp_label_raw"] = ""

    records_payload.append(
        {
            "id": None,
            "image_id": detail["images"][0]["id"],
            "row_index": len(records_payload),
            "section": "upper_main",
            "block_index": 1,
            "emp_label_raw": "999",
            "staff_code": "999",
            "staff_name": "手工补录",
            "workshop": "毛条车间",
            "process_type": "main",
            "product_spec": "撕片",
            "quantity": 50.0,
            "quantity_source": "manual",
            "unit": "条",
            "unit_price": 2.3,
            "note": "漏扫补录",
            "is_verified": True,
            "is_altered": False,
            "resolved_flags": [],
            "daily_cells": [],
        }
    )

    saved = client.put(
        f"/api/finance/submissions/{sub_id}",
        json={"version": detail["version"], "work_date": "2026-12-19", "remark": "早班单据-已核", "records": records_payload},
        headers=_auth(f1_token),
    )
    assert saved.status_code == 200, saved.text
    saved_data = saved.json()
    assert len(saved_data["records"]) == 27

    rec0 = saved_data["records"][0]
    assert rec0["is_manually_edited"] is True
    assert rec0["ocr_snapshot"]["quantity"] == orig_first_qty
    assert rec0["amount"] == pytest.approx(200.0 * rec0["unit_price"])

    manual_rec = next(r for r in saved_data["records"] if r["staff_code"] == "999")
    assert manual_rec["ocr_snapshot"] is None
    assert manual_rec["is_manually_edited"] is True
    assert manual_rec["amount"] == pytest.approx(115.0)

    # Submit blocked due to empty staff_code
    assert (
        client.post(submit_url, json={"version": saved_data["version"]}, headers=_auth(f1_token)).status_code
        == 400
    )

    # Fix empty staff_code & emp_label_raw & submit
    orig_second_code = detail["records"][1]["staff_code"]
    orig_second_label = detail["records"][1]["emp_label_raw"]
    fixed_records = [
        _record_payload(
            r,
            idx,
            staff_code=orig_second_code if r["id"] == saved_data["records"][1]["id"] else r["staff_code"],
            emp_label_raw=orig_second_label if r["id"] == saved_data["records"][1]["id"] else r["emp_label_raw"],
        )
        for idx, r in enumerate(saved_data["records"])
    ]
    fixed = client.put(
        f"/api/finance/submissions/{sub_id}",
        json={"version": saved_data["version"], "records": fixed_records},
        headers=_auth(f1_token),
    )
    assert fixed.status_code == 200, fixed.text
    submitted = client.post(submit_url, json={"version": fixed.json()["version"]}, headers=_auth(f1_token))
    assert submitted.status_code == 200, submitted.text
    assert submitted.json()["status"] == "pending_review"

    # Cannot edit while pending_review
    assert (
        client.put(
            f"/api/finance/submissions/{sub_id}",
            json={"version": submitted.json()["version"], "records": fixed_records},
            headers=_auth(f1_token),
        ).status_code
        == 400
    )

    # 4. Admin stats & filtered list (also checks sheet_no, product_spec, total_amount, triage_summary)
    stats = client.get("/api/admin/stats", headers=_auth(admin_token)).json()
    assert stats["pending_review"] == 1
    assert stats["today_submitted"] == 1

    admin_list = client.get(
        "/api/admin/submissions",
        params={"status": "pending_review", "keyword": "0018730"},
        headers=_auth(admin_token),
    ).json()
    assert admin_list["total"] == 1
    item0 = admin_list["items"][0]
    assert item0["manually_edited_count"] == 2
    assert item0["sheet_count"] == 2
    assert item0["total_amount"] > 0
    assert item0["triage_summary"]["yellow"] >= 1

    # Admin detail returns full 3-tier payload
    admin_detail = client.get(f"/api/admin/submissions/{sub_id}", headers=_auth(admin_token))
    assert admin_detail.status_code == 200
    assert len(admin_detail.json()["records"]) == 27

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
        json={"action": "reject", "review_comment": "第 1 行数量请再核对"},
        headers=_auth(admin_token),
    )
    assert rejected.status_code == 200
    assert rejected.json()["status"] == "rejected"

    f_list = client.get("/api/finance/submissions", headers=_auth(f1_token)).json()
    assert f_list["status_counts"]["rejected"] == 1

    # Finance resubmits & admin approves
    resub = client.post(submit_url, json={"version": rejected.json()["version"]}, headers=_auth(f1_token))
    assert resub.status_code == 200
    assert resub.json()["status"] == "pending_review"

    approved = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={"action": "approve", "review_comment": "核对无误", "version": resub.json()["version"],
              "risk_acknowledgements": [
                  "ALTERED_HANDWRITING", "CROSS_PROCESS_DIFF", "GRAND_TOTAL_MISMATCH",
                  "LOW_CONFIDENCE", "MANUAL_AMOUNT_DELTA", "ROW_SUM_MISMATCH",
                  "UNKNOWN_EMP_ID", "WORKLOAD_HIGH_WARNING",
              ]},
        headers=_auth(admin_token),
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "approved"

    # 6. Single & batch XLSX export (default) + CSV export
    xlsx_single = client.get(
        f"/api/admin/submissions/{sub_id}/export",
        params={"format": "xlsx", "confirm_mock": True},
        headers=_auth(admin_token),
    )
    assert xlsx_single.status_code == 200
    wb = openpyxl.load_workbook(io.BytesIO(xlsx_single.content))
    assert wb.sheetnames[:4] == [
        "01_工资明细(核对打印版)",
        "02_按员工汇总",
        "03_按品名与单价汇总",
        "04_原始明细(可筛选导入)",
    ]
    ws_detail = wb["01_工资明细(核对打印版)"]
    # 1 header + 27 detail rows + category subtotal rows + 1 grand total row
    assert ws_detail.max_row > 28
    assert ws_detail.cell(ws_detail.max_row, 6).value == "【总计】（共27条）"

    csv_single = client.get(
        f"/api/admin/submissions/{sub_id}/export",
        params={"format": "csv", "confirm_mock": True},
        headers=_auth(admin_token),
    )
    assert csv_single.status_code == 200
    assert csv_single.content.startswith(b"\xef\xbb\xbf")
    text = csv_single.content.decode("utf-8-sig")
    assert "提交单号" in text
    assert "品名/工序" in text
    assert "手工补录" in text
    assert "999" in text

    csv_batch = client.get(
        "/api/admin/export",
        params={"status": "approved", "format": "csv", "confirm_mock": True},
        headers=_auth(admin_token),
    )
    assert csv_batch.status_code == 200
    assert csv_batch.content.startswith(b"\xef\xbb\xbf")
    assert sub["submission_no"] in csv_batch.content.decode("utf-8-sig")


def test_admin_user_management(client: TestClient):
    admin_token = _login(client, "admin", "admin123")

    created = client.post(
        "/api/admin/users",
        json={"username": "finance3", "display_name": "王芳-财务", "password": "password123"},
        headers=_auth(admin_token),
    )
    assert created.status_code == 201, created.text
    uid = created.json()["id"]

    dup = client.post(
        "/api/admin/users",
        json={"username": "finance3", "display_name": "重复", "password": "password123"},
        headers=_auth(admin_token),
    )
    assert dup.status_code == 400

    assert (
        client.patch(
            f"/api/admin/users/{uid}", json={"password": "newpass456"}, headers=_auth(admin_token)
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/auth/login", json={"username": "finance3", "password": "password123"}
        ).status_code
        == 401
    )
    f3_token = _login(client, "finance3", "newpass456")

    assert (
        client.patch(
            f"/api/admin/users/{uid}", json={"is_active": False}, headers=_auth(admin_token)
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/auth/login", json={"username": "finance3", "password": "newpass456"}
        ).status_code
        == 403
    )
    assert client.get("/api/auth/me", headers=_auth(f3_token)).status_code == 401

    me_id = client.get("/api/auth/me", headers=_auth(admin_token)).json()["id"]
    assert (
        client.patch(
            f"/api/admin/users/{me_id}", json={"is_active": False}, headers=_auth(admin_token)
        ).status_code
        == 400
    )
