import csv
import io
from datetime import date
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

import openpyxl
import pytest
from fastapi.testclient import TestClient

from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import (
    Employee,
    PieceRate,
    SpecVocabulary,
    Submission,
    SubmissionImage,
    User,
    WorkRecord,
)
from app.services.settings_service import SettingsService


@pytest.fixture()
def test_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    SettingsService.invalidate_cache()
    db_file = tmp_path / "test_md_upgrade.db"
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


def test_pagination_sorting_and_is_active_filtering(test_env):
    client, _ = test_env
    admin_h = _login(client, "admin", "admin123")

    # Create an inactive employee, piece-rate, and vocabulary
    e_in = client.post(
        "/api/admin/master-data/employees",
        json={"emp_code": "999", "name": "停用员工", "workshop": "二车间", "is_active": False},
        headers=admin_h,
    )
    assert e_in.status_code == 201
    r_in = client.post(
        "/api/admin/master-data/piece-rates",
        json={
            "product_key": "ZZ停用工价",
            "process_type": "main",
            "unit_price": 9.9,
            "is_active": False,
        },
        headers=admin_h,
    )
    assert r_in.status_code == 201
    v_in = client.post(
        "/api/admin/master-data/vocabularies",
        json={
            "vocab_type": "hint_term",
            "category": "product",
            "raw_pattern": "停用词条",
            "priority": 1,
            "is_active": False,
        },
        headers=admin_h,
    )
    assert v_in.status_code == 201

    for resource, filters, expected in [
        ("employees", {"workshop": "二车间"}, "停用员工"),
        ("piece-rates", {"process_type": "main"}, "ZZ停用工价"),
        ("vocabularies", {"vocab_type": "hint_term", "category": "product"}, "停用词条"),
    ]:
        url = f"/api/admin/master-data/{resource}/export"
        params = {"format": "csv", "is_active": False, "q": "停用", **filters}
        exported = client.get(url, params=params, headers=admin_h)
        rows = list(csv.reader(io.StringIO(exported.content.decode("utf-8-sig"))))
        assert len(rows) == 2 and expected in rows[1]
        empty = client.get(url, params={**params, "q": "不存在的词"}, headers=admin_h)
        assert len(empty.text.splitlines()) == 1

    # Employees: pagination, desc sort, is_active filter
    emp_p1 = client.get(
        "/api/admin/master-data/employees",
        params={"page": 1, "page_size": 2, "sort": "emp_code", "order": "desc"},
        headers=admin_h,
    ).json()
    assert emp_p1["page"] == 1
    assert emp_p1["page_size"] == 2
    assert len(emp_p1["items"]) == 2
    assert emp_p1["items"][0]["emp_code"] == "999"
    assert emp_p1["total"] > 2

    emp_inactive = client.get(
        "/api/admin/master-data/employees",
        params={"is_active": False},
        headers=admin_h,
    ).json()
    assert [e["emp_code"] for e in emp_inactive["items"]] == ["999"]

    # Piece rates: pagination, sort by unit_price desc, is_active filter
    rates_desc = client.get(
        "/api/admin/master-data/piece-rates",
        params={"page": 1, "page_size": 2, "sort": "unit_price", "order": "desc"},
        headers=admin_h,
    ).json()
    assert len(rates_desc["items"]) == 2
    assert rates_desc["items"][0]["unit_price"] >= rates_desc["items"][1]["unit_price"]

    rates_inactive = client.get(
        "/api/admin/master-data/piece-rates",
        params={"is_active": False},
        headers=admin_h,
    ).json()
    assert [r["product_key"] for r in rates_inactive["items"]] == ["ZZ停用工价"]

    # Vocabularies: pagination, sort by priority asc, is_active filter
    voc_asc = client.get(
        "/api/admin/master-data/vocabularies",
        params={"page": 1, "page_size": 3, "sort": "priority", "order": "asc"},
        headers=admin_h,
    ).json()
    assert len(voc_asc["items"]) == 3
    assert voc_asc["items"][0]["priority"] <= voc_asc["items"][1]["priority"]

    voc_inactive = client.get(
        "/api/admin/master-data/vocabularies",
        params={"is_active": False},
        headers=admin_h,
    ).json()
    assert [v["raw_pattern"] for v in voc_inactive["items"]] == ["停用词条"]


def test_soft_disable_and_hard_delete_reference_protection(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")

    # Create unreferenced + referenced employees
    e_free = client.post(
        "/api/admin/master-data/employees",
        json={"emp_code": "771", "name": "可删员工"},
        headers=admin_h,
    ).json()
    e_ref = client.post(
        "/api/admin/master-data/employees",
        json={"emp_code": "772", "name": "被引用员工"},
        headers=admin_h,
    ).json()

    # Create unreferenced + referenced piece rates
    r_free = client.post(
        "/api/admin/master-data/piece-rates",
        json={"product_key": "可删工价", "process_type": "main", "unit_price": 2.0},
        headers=admin_h,
    ).json()
    r_ref = client.post(
        "/api/admin/master-data/piece-rates",
        json={"product_key": "引用工价", "process_type": "main", "unit_price": 2.5},
        headers=admin_h,
    ).json()

    # Reference e_ref and r_ref in a WorkRecord
    with Session() as db:
        uploader = db.query(User).filter(User.username == "finance1").one()
        sub = Submission(
            submission_no="SUB-20261219-3001",
            uploader_id=uploader.id,
            work_date=date(2026, 12, 19),
            status="approved",
        )
        db.add(sub)
        db.flush()
        db.add(
            WorkRecord(
                submission_id=sub.id,
                row_index=0,
                staff_code="772",
                staff_name="被引用员工",
                process_type="main",
                product_spec="引用工价",
                quantity=5.0,
                unit_price=Decimal("2.5000"),
                amount=Decimal("12.50"),
            )
        )
        db.commit()

    # Default DELETE soft-disables (is_active=False)
    soft_emp = client.delete(
        f"/api/admin/master-data/employees/{e_ref['id']}", headers=admin_h
    )
    assert soft_emp.status_code == 200
    assert soft_emp.json()["action"] == "disabled"
    with Session() as db:
        assert db.get(Employee, e_ref["id"]).is_active is False

    # hard=true on referenced employee -> 409
    hard_emp_ref = client.delete(
        f"/api/admin/master-data/employees/{e_ref['id']}",
        params={"hard": True},
        headers=admin_h,
    )
    assert hard_emp_ref.status_code == 409

    # hard=true on unreferenced employee -> 200 deleted
    hard_emp_free = client.delete(
        f"/api/admin/master-data/employees/{e_free['id']}",
        params={"hard": True},
        headers=admin_h,
    )
    assert hard_emp_free.status_code == 200
    assert hard_emp_free.json()["action"] == "deleted"

    # Same for piece rates: soft disable works, hard on referenced -> 409, hard on unreferenced -> 200
    assert (
        client.delete(
            f"/api/admin/master-data/piece-rates/{r_ref['id']}", headers=admin_h
        ).json()["action"]
        == "disabled"
    )
    assert (
        client.delete(
            f"/api/admin/master-data/piece-rates/{r_ref['id']}",
            params={"hard": True},
            headers=admin_h,
        ).status_code
        == 409
    )
    assert (
        client.delete(
            f"/api/admin/master-data/piece-rates/{r_free['id']}",
            params={"hard": True},
            headers=admin_h,
        ).json()["action"]
        == "deleted"
    )


def test_vocabulary_invalid_regex_and_duplicate_conflict(test_env):
    client, _ = test_env
    admin_h = _login(client, "admin", "admin123")

    # Invalid regex in alias_rule -> 400
    bad_regex = client.post(
        "/api/admin/master-data/vocabularies",
        json={
            "vocab_type": "alias_rule",
            "category": "product",
            "raw_pattern": "[unclosed_group",
            "canonical_value": "标准品",
        },
        headers=admin_h,
    )
    assert bad_regex.status_code == 400

    # Valid alias_rule -> 201
    ok = client.post(
        "/api/admin/master-data/vocabularies",
        json={
            "vocab_type": "alias_rule",
            "category": "product",
            "raw_pattern": "^测试正则\\d+$",
            "canonical_value": "标准品",
        },
        headers=admin_h,
    )
    assert ok.status_code == 201

    # Duplicate (vocab_type, raw_pattern) -> 409
    dup = client.post(
        "/api/admin/master-data/vocabularies",
        json={
            "vocab_type": "alias_rule",
            "category": "craft",
            "raw_pattern": "^测试正则\\d+$",
            "canonical_value": "另一标准品",
        },
        headers=admin_h,
    )
    assert dup.status_code == 409


def test_import_dry_run_and_preserve_existing_columns(test_env, monkeypatch):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")

    # Seed an employee with workshop="精纺车间" and is_active=False
    created = client.post(
        "/api/admin/master-data/employees",
        json={"emp_code": "810", "name": "原名", "workshop": "精纺车间", "is_active": False},
        headers=admin_h,
    )
    assert created.status_code == 201

    # Dry-run CSV: 1 update (810 with blank workshop/is_active), 1 create (811), 1 error (blank name)
    csv_bytes = (
        "emp_code,name,workshop,is_active\n"
        "810,新名字,,\n"
        "811,全新员工,打包车间,1\n"
        "812,,打包车间,1\n"
    ).encode()

    dry = client.post(
        "/api/admin/master-data/employees/import",
        params={"dry_run": True},
        files={"file": ("emp.csv", csv_bytes, "text/csv")},
        headers=admin_h,
    )
    assert dry.status_code == 200, dry.text
    dry_res = dry.json()
    assert dry_res["dry_run"] is True
    assert dry_res["created"] == 1
    assert dry_res["updated"] == 1
    assert dry_res["skipped"] == 1
    assert len(dry_res["rows"]) == 3
    assert dry_res["rows"][0]["field_diffs"] == [
        {"field": "name", "label": "姓名", "before": "原名", "after": "新名字"}
    ]
    assert dry_res["error_rows"] == [dry_res["rows"][2]]
    token = dry_res["preview_token"]
    url = "/api/admin/master-data/employees/import"
    for data, signature, skip, status in [
        (csv_bytes + b"\n", token, True, 409),
        (csv_bytes, token[:-1] + ("0" if token[-1] != "0" else "1"), True, 409),
        (csv_bytes, token, False, 400),
    ]:
        response = client.post(url, params={"preview_token": signature, "skip_errors": skip},
                               files={"file": ("emp.csv", data)}, headers=admin_h)
        assert response.status_code == status, response.text

    with monkeypatch.context() as patch:
        patch.setattr("app.api.master_data.time", SimpleNamespace(time=lambda: int(token.split('.')[0])))
        expired = client.post(url, params={"preview_token": token}, headers=admin_h,
                              files={"file": ("emp.csv", csv_bytes)})
        assert expired.status_code == 409

    # Verify DB was NOT mutated by dry_run
    with Session() as db:
        e810 = db.query(Employee).filter(Employee.emp_code == "810").one()
        assert e810.name == "原名"
        assert e810.workshop == "精纺车间"
        assert e810.is_active is False
        assert db.query(Employee).filter(Employee.emp_code == "811").first() is None

    # Real import: updates name, preserves existing non-empty workshop & is_active when blank
    real = client.post(
        "/api/admin/master-data/employees/import",
        params={"skip_errors": True},
        data={"preview_token": token},
        files={"file": ("emp.csv", csv_bytes, "text/csv")},
        headers=admin_h,
    )
    assert real.status_code == 200, real.text
    assert real.json()["dry_run"] is False
    assert real.json()["skipped"] == 1
    stale = client.post(url, params={"preview_token": token}, headers=admin_h,
                        files={"file": ("emp.csv", csv_bytes)})
    assert stale.status_code == 409

    with Session() as db:
        e810 = db.query(Employee).filter(Employee.emp_code == "810").one()
        assert e810.name == "新名字"
        assert e810.workshop == "精纺车间"  # preserved!
        assert e810.is_active is False  # preserved!
        assert db.query(Employee).filter(Employee.emp_code == "811").one().name == "全新员工"


@pytest.mark.parametrize("resource,model,csv", [
    ("employees", Employee, "emp_code,name\n99991,预检员工\n"),
    ("piece-rates", PieceRate, "product_key,process_type,unit_price\n预检品,main,2.30\n"),
    ("vocabularies", SpecVocabulary, "vocab_type,raw_pattern\nhint_term,预检词\n"),
])
def test_import_requires_preview_token(test_env, resource, model, csv):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    url = f"/api/admin/master-data/{resource}/import"
    files = {"file": ("data.csv", csv.encode())}
    with Session() as db:
        before = db.query(model).count()
    for params in ({}, {"preview_token": ""}, {"preview_token": "  ", "skip_errors": True}):
        response = client.post(url, headers=headers, files=files, params=params)
        assert response.status_code == 400, response.text
        assert response.json()["detail"] == "正式导入前必须先执行预检并提供 preview_token"
    with Session() as db:
        assert db.query(model).count() == before


@pytest.mark.parametrize("resource,header,row,field,old,new", [
    ("piece-rates", "product_key,process_type,unit_price", "测试价,main,", "unit_price", "2.10", "2.30"),
    ("vocabularies", "vocab_type,raw_pattern,priority", "hint_term,测试词,", "priority", "10", "20"),
])
def test_preview_updates(test_env, resource, header, row, field, old, new):
    client, _ = test_env
    headers = _login(client, "admin", "admin123")
    url = f"/api/admin/master-data/{resource}/import"

    def upload(value, active, **params):
        content = f"{header},is_active\n{row}{value},{active}\n".encode()
        return client.post(url, headers=headers, params=params, files={"file": ("data.csv", content)})

    initial = upload(old, 1, dry_run=True).json()
    assert upload(old, 1, preview_token=initial["preview_token"]).json()["created"] == 1
    preview = upload(new, 0, dry_run=True).json()
    diffs = {d["field"]: (d["before"], d["after"]) for d in preview["rows"][0]["field_diffs"]}
    assert diffs == {field: (old, new), "is_active": ("启用", "停用")}
    assert upload(new, 0, preview_token=preview["preview_token"]).json()["updated"] == 1


def test_rate_impact_counts_distinct_submissions(test_env):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    with Session() as db:
        admin = db.query(User).filter_by(username="admin").one()
        for i, status in enumerate(["draft", "pending_review", "rejected", "approved", "approved"]):
            sub = Submission(submission_no=f"impact-{i}", work_date=date.today(),
                             uploader_id=admin.id, status=status)
            sub.records = [WorkRecord(product_spec="规格A", workshop="乙" if i == 4 else "甲",
                                      process_type="main") for _ in range(2)]
            db.add(sub)
        db.commit()
    response = client.get("/api/admin/master-data/piece-rates/impact", headers=headers,
                          params={"product_key": "规格A", "process_type": "main", "workshop": "甲"})
    assert response.json() == {"affected_pending_count": 3, "approved_frozen_count": 1}


def test_bottom_rate_impact_prefers_image_product(test_env):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    with Session() as db:
        admin = db.query(User).filter_by(username="admin").one()
        for status, product in [("pending_review", "规格A"), ("approved", "")]:
            image = SubmissionImage(normalized_product=product, orig_file_path="a.jpg",
                                    proc_file_path="b.jpg", original_filename="a.jpg")
            sub = Submission(submission_no=f"bottom-{status}", work_date=date.today(),
                             uploader_id=admin.id, status=status, images=[image])
            db.add(sub)
            db.flush()
            db.add(WorkRecord(submission_id=sub.id, image_id=image.id, section="bottom_process",
                              process_type="chemao", product_spec="车毛"))
        db.commit()

    for key, pending, frozen in [("规格A", 1, 0), ("车毛", 0, 1)]:
        response = client.get("/api/admin/master-data/piece-rates/impact", headers=headers,
                              params={"product_key": key, "process_type": "chemao"})
        assert response.json() == {"affected_pending_count": pending, "approved_frozen_count": frozen}


def test_master_data_exports_valid_and_sanitize_formula_injection(test_env):
    client, _ = test_env
    admin_h = _login(client, "admin", "admin123")

    # Insert formula-injection payloads in each master data table
    assert (
        client.post(
            "/api/admin/master-data/employees",
            json={"emp_code": "890", "name": "=SUM(A1)", "workshop": "+CMD"},
            headers=admin_h,
        ).status_code
        == 201
    )
    assert (
        client.post(
            "/api/admin/master-data/piece-rates",
            json={
                "product_key": "=SUM(A1)",
                "process_type": "main",
                "unit_price": 1.5,
                "remark": "@HYPERLINK('x')",
            },
            headers=admin_h,
        ).status_code
        == 201
    )
    assert (
        client.post(
            "/api/admin/master-data/vocabularies",
            json={
                "vocab_type": "hint_term",
                "category": "product",
                "raw_pattern": "=SUM(A1)",
                "priority": 100,
            },
            headers=admin_h,
        ).status_code
        == 201
    )

    # 1. Employees XLSX + CSV
    emp_xlsx = client.get(
        "/api/admin/master-data/employees/export", params={"format": "xlsx"}, headers=admin_h
    )
    assert emp_xlsx.status_code == 200
    wb_e = openpyxl.load_workbook(io.BytesIO(emp_xlsx.content))
    ws_e = wb_e.active
    emp_names = [ws_e.cell(r, 2).value for r in range(2, ws_e.max_row + 1)]
    assert "'=SUM(A1)" in emp_names

    emp_csv = client.get(
        "/api/admin/master-data/employees/export", params={"format": "csv"}, headers=admin_h
    )
    assert emp_csv.status_code == 200
    rows_e = list(csv.reader(io.StringIO(emp_csv.content.decode("utf-8-sig"))))
    assert any(row[1] == "'=SUM(A1)" and row[2] == "'+CMD" for row in rows_e[1:])

    # 2. Piece rates XLSX + CSV
    pr_xlsx = client.get(
        "/api/admin/master-data/piece-rates/export", params={"format": "xlsx"}, headers=admin_h
    )
    assert pr_xlsx.status_code == 200
    wb_p = openpyxl.load_workbook(io.BytesIO(pr_xlsx.content))
    ws_p = wb_p.active
    pr_keys = [ws_p.cell(r, 1).value for r in range(2, ws_p.max_row + 1)]
    assert "'=SUM(A1)" in pr_keys

    pr_csv = client.get(
        "/api/admin/master-data/piece-rates/export", params={"format": "csv"}, headers=admin_h
    )
    assert pr_csv.status_code == 200
    rows_p = list(csv.reader(io.StringIO(pr_csv.content.decode("utf-8-sig"))))
    assert any(row[0] == "'=SUM(A1)" and row[5] == "'@HYPERLINK('x')" for row in rows_p[1:])

    # 3. Vocabularies XLSX + CSV
    voc_xlsx = client.get(
        "/api/admin/master-data/vocabularies/export", params={"format": "xlsx"}, headers=admin_h
    )
    assert voc_xlsx.status_code == 200
    wb_v = openpyxl.load_workbook(io.BytesIO(voc_xlsx.content))
    ws_v = wb_v.active
    voc_patterns = [ws_v.cell(r, 3).value for r in range(2, ws_v.max_row + 1)]
    assert "'=SUM(A1)" in voc_patterns

    voc_csv = client.get(
        "/api/admin/master-data/vocabularies/export", params={"format": "csv"}, headers=admin_h
    )
    assert voc_csv.status_code == 200
    rows_v = list(csv.reader(io.StringIO(voc_csv.content.decode("utf-8-sig"))))
    assert any(row[2] == "'=SUM(A1)" for row in rows_v[1:])
