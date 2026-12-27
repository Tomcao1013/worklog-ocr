from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.core import config as config_module
from app.core import database as db_module
from app.core.config import settings
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.services.employee_import import load_employees_from_file
from app.services.reconcile.employee_matcher import is_valid_staff_code, parse_emp_label


@pytest.fixture()
def api_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "test_emp_db.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(config_module.settings, "DATABASE_URL", f"sqlite:///{db_file}")
    monkeypatch.setattr(config_module.settings, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(config_module.settings, "OCR_PROVIDER", "mock")

    test_engine = create_engine(
        f"sqlite:///{db_file}",
        connect_args={"check_same_thread": False},
    )
    TestingSession = sessionmaker(
        bind=test_engine,
        autocommit=False,
        autoflush=False,
        expire_on_commit=False,
    )

    monkeypatch.setattr(db_module, "engine", test_engine)
    monkeypatch.setattr(db_module, "SessionLocal", TestingSession)

    from app import main as main_module

    monkeypatch.setattr(main_module, "engine", test_engine)
    monkeypatch.setattr(main_module, "SessionLocal", TestingSession)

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
            yield client
    finally:
        app.dependency_overrides.clear()
        test_engine.dispose()


def _login(client: TestClient, username: str, password: str) -> dict[str, str]:
    resp = client.post("/api/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def test_load_employees_from_xls_file():
    xls_path = settings.resolved_employee_db_path
    assert xls_path.is_file(), f"Missing employee DB file: {xls_path}"

    rows = load_employees_from_file(xls_path)
    assert len(rows) == 73

    by_code = {r.emp_code: r for r in rows}
    # 1-digit codes
    assert by_code["6"].name == "曹亦民"
    assert by_code["6"].workshop == "生产部"
    assert by_code["7"].name == "曹静"  # internal spaces stripped
    assert by_code["7"].workshop == "财务部"

    # Multi-digit codes & whitespace normalization in name and workshop
    assert by_code["71"].name == "王贺芳"
    assert by_code["71"].workshop == "工艺品车间"
    assert by_code["400"].name == "王水芬"
    assert by_code["400"].workshop == "拣毛车间"
    assert by_code["504"].name == "方琴"
    assert by_code["506"].name == "马玲"
    assert all(" " not in r.name and "\u3000" not in r.name for r in rows)
    assert all(" " not in r.workshop and "\u3000" not in r.workshop for r in rows)


def test_single_digit_employee_code_matcher():
    for code in ("6", "7", "8", "9"):
        assert is_valid_staff_code(code)
        parsed_code, proc, flags = parse_emp_label(code)
        assert parsed_code == code
        assert proc == "main"
        assert flags == []

    parsed_code, proc, flags = parse_emp_label("6车")
    assert parsed_code == "6"
    assert proc == "chemao"
    assert flags == []


def test_admin_import_employees_xls(api_env: TestClient):
    client = api_env
    admin_headers = _login(client, "admin", "admin123")
    xls_path: Path = settings.resolved_employee_db_path
    xls_bytes = xls_path.read_bytes()

    # Dry-run import against already-seeded DB should parse cleanly with 0 errors and 73 updates
    resp = client.post(
        "/api/admin/master-data/employees/import?dry_run=true",
        headers=admin_headers,
        files={
            "file": (
                "employee-db.xls",
                xls_bytes,
                "application/vnd.ms-excel",
            )
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["dry_run"] is True
    assert body["errors"] == []
    assert body["skipped"] == 0
    assert body["created"] + body["updated"] == 73

    # Non-dry-run upsert should actually write/update the roster
    resp_apply = client.post(
        "/api/admin/master-data/employees/import",
        params={"dry_run": "false", "preview_token": body["preview_token"]},
        headers=admin_headers,
        files={
            "file": (
                "employee-db.xls",
                xls_bytes,
                "application/vnd.ms-excel",
            )
        },
    )
    assert resp_apply.status_code == 200, resp_apply.text
    apply_body = resp_apply.json()
    assert apply_body["dry_run"] is False
    assert apply_body["errors"] == []
    assert apply_body["skipped"] == 0
    assert apply_body["created"] + apply_body["updated"] == 73


def test_finance_save_syncs_name_and_workshop_on_staff_code_change(api_env: TestClient):
    client = api_env
    finance_headers = _login(client, "finance1", "finance123")

    # Create a draft submission so manual/OCR records can be saved
    sub_resp = client.post(
        "/api/finance/submissions",
        headers=finance_headers,
        json={"work_date": "2026-12-19", "note": "emp-sync-test"},
    )
    assert sub_resp.status_code in (200, 201), sub_resp.text
    sub_id = sub_resp.json()["id"]

    # Step 1: Add record with staff_code 504 (blank name/workshop -> auto-filled as 方琴 / 毛条车间)
    put1 = client.put(
        f"/api/finance/submissions/{sub_id}",
        headers=finance_headers,
        json={
            "version": sub_resp.json()["version"],
            "work_date": "2026-12-19",
            "records": [
                {
                    "row_index": 0,
                    "staff_code": "504",
                    "staff_name": "",
                    "workshop": "",
                    "product_spec": "撕片",
                    "quantity": 10,
                    "unit": "条",
                    "unit_price": 2.3,
                }
            ],
        },
    )
    assert put1.status_code == 200, put1.text
    rec1 = put1.json()["records"][0]
    assert rec1["staff_code"] == "504"
    assert rec1["staff_name"] == "方琴"
    assert rec1["workshop"] == "毛条车间"

    # Step 2: Change staff_code from 504 -> 400 while payload still carries old staff_name/workshop
    put2 = client.put(
        f"/api/finance/submissions/{sub_id}",
        headers=finance_headers,
        json={
            "version": put1.json()["version"],
            "work_date": "2026-12-19",
            "records": [
                {
                    "id": rec1["id"],
                    "row_index": 0,
                    "staff_code": "400",
                    "staff_name": rec1["staff_name"],
                    "workshop": rec1["workshop"],
                    "product_spec": "撕片",
                    "quantity": 10,
                    "unit": "条",
                    "unit_price": 2.3,
                }
            ],
        },
    )
    assert put2.status_code == 200, put2.text
    rec2 = put2.json()["records"][0]
    assert rec2["staff_code"] == "400"
    assert rec2["staff_name"] == "王水芬"
    assert rec2["workshop"] == "拣毛车间"

    # Step 3: 1-digit employee code 7 -> 曹静 / 财务部
    put3 = client.put(
        f"/api/finance/submissions/{sub_id}",
        headers=finance_headers,
        json={
            "version": put2.json()["version"],
            "work_date": "2026-12-19",
            "records": [
                {
                    "id": rec2["id"],
                    "row_index": 0,
                    "staff_code": "7",
                    "staff_name": rec2["staff_name"],
                    "workshop": rec2["workshop"],
                    "product_spec": "撕片",
                    "quantity": 10,
                    "unit": "条",
                    "unit_price": 2.3,
                }
            ],
        },
    )
    assert put3.status_code == 200, put3.text
    rec3 = put3.json()["records"][0]
    assert rec3["staff_code"] == "7"
    assert rec3["staff_name"] == "曹静"
    assert rec3["workshop"] == "财务部"

    # Step 4: If user explicitly overrides staff_name in the same save while changing staff_code, respect it
    put4 = client.put(
        f"/api/finance/submissions/{sub_id}",
        headers=finance_headers,
        json={
            "version": put3.json()["version"],
            "work_date": "2026-12-19",
            "records": [
                {
                    "id": rec3["id"],
                    "row_index": 0,
                    "staff_code": "6",
                    "staff_name": "手工姓名",
                    "workshop": rec3["workshop"],
                    "product_spec": "撕片",
                    "quantity": 10,
                    "unit": "条",
                    "unit_price": 2.3,
                }
            ],
        },
    )
    assert put4.status_code == 200, put4.text
    rec4 = put4.json()["records"][0]
    assert rec4["staff_code"] == "6"
    assert rec4["staff_name"] == "手工姓名"
    assert rec4["workshop"] == "生产部"


def test_list_employees_sorted_numerically_by_emp_code(api_env: TestClient):
    client = api_env
    admin_headers = _login(client, "admin", "admin123")

    # Add a non-numeric code to verify numeric codes still come first in numeric order
    create_resp = client.post(
        "/api/admin/master-data/employees",
        headers=admin_headers,
        json={"emp_code": "A01", "name": "临时工", "workshop": "机动", "is_active": True},
    )
    assert create_resp.status_code == 201, create_resp.text

    resp = client.get(
        "/api/admin/master-data/employees?page=1&page_size=200",
        headers=admin_headers,
    )
    assert resp.status_code == 200, resp.text
    codes = [item["emp_code"] for item in resp.json()["items"]]
    assert codes[:5] == ["6", "7", "8", "9", "10"]
    assert codes[-2:] == ["762", "A01"]
    numeric_codes = [int(c) for c in codes[:-1]]
    assert numeric_codes == sorted(numeric_codes)

    resp_desc = client.get(
        "/api/admin/master-data/employees?page=1&page_size=200&sort=emp_code&order=desc",
        headers=admin_headers,
    )
    assert resp_desc.status_code == 200, resp_desc.text
    codes_desc = [item["emp_code"] for item in resp_desc.json()["items"]]
    assert codes_desc[0] == "762"
    assert codes_desc[-2:] == ["6", "A01"]
