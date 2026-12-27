import csv
import io
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from urllib.parse import unquote

import openpyxl
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import AuditLog, Submission, SubmissionImage, User, WorkRecord
from app.services.settings_service import SettingsService


@pytest.fixture()
def test_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "test_md_export.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(config_module.settings, "DATABASE_URL", f"sqlite:///{db_file}")
    monkeypatch.setattr(config_module.settings, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(config_module.settings, "OCR_PROVIDER", "vision_api")
    SettingsService.invalidate_cache()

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
            yield client, TestingSession
    finally:
        app.dependency_overrides.clear()
        SettingsService.invalidate_cache()
        test_engine.dispose()


def _login(client: TestClient, username: str, password: str) -> dict[str, str]:
    resp = client.post("/api/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def _make_xlsx_bytes(headers: list[str], rows: list[list[object]]) -> bytes:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(headers)
    for row in rows:
        ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def test_master_data_rbac_and_crud(test_env):
    client, _ = test_env
    admin_h = _login(client, "admin", "admin123")
    finance_h = _login(client, "finance1", "finance123")

    # Finance forbidden on all master data endpoints
    for path in ("employees", "piece-rates", "vocabularies"):
        assert client.get(f"/api/admin/master-data/{path}", headers=finance_h).status_code == 403
        assert (
            client.post(f"/api/admin/master-data/{path}", json={}, headers=finance_h).status_code
            == 403
        )

    # ===== Employees CRUD =====
    r = client.get("/api/admin/master-data/employees?page_size=200", headers=admin_h)
    assert r.status_code == 200
    assert any(e["emp_code"] == "506" for e in r.json()["items"])


    created_emp = client.post(
        "/api/admin/master-data/employees",
        json={"emp_code": "888", "name": "测试员", "workshop": "二车间", "is_active": True},
        headers=admin_h,
    )
    assert created_emp.status_code == 201, created_emp.text
    emp_id = created_emp.json()["id"]

    # Duplicate emp_code -> 409
    dup_emp = client.post(
        "/api/admin/master-data/employees",
        json={"emp_code": "888", "name": "重复员", "workshop": "二车间"},
        headers=admin_h,
    )
    assert dup_emp.status_code == 409

    # Search filter
    searched = client.get(
        "/api/admin/master-data/employees",
        params={"keyword": "测试员", "is_active": True},
        headers=admin_h,
    )
    assert searched.status_code == 200
    assert [e["emp_code"] for e in searched.json()["items"]] == ["888"]

    # Patch employee
    patched = client.patch(
        f"/api/admin/master-data/employees/{emp_id}",
        json={"name": "测试员改", "is_active": False},
        headers=admin_h,
    )
    assert patched.status_code == 200
    assert patched.json()["name"] == "测试员改"
    assert patched.json()["is_active"] is False

    # Filter inactive
    inactive = client.get(
        "/api/admin/master-data/employees",
        params={"is_active": False},
        headers=admin_h,
    )
    assert any(e["emp_code"] == "888" for e in inactive.json()["items"])

    # Hard-delete unreferenced employee
    assert (
        client.delete(
            f"/api/admin/master-data/employees/{emp_id}",
            params={"hard": True},
            headers=admin_h,
        ).status_code
        in (200, 204)
    )
    assert (
        client.delete(
            f"/api/admin/master-data/employees/{emp_id}",
            params={"hard": True},
            headers=admin_h,
        ).status_code
        == 404
    )

    # ===== Piece Rates CRUD =====
    created_rate = client.post(
        "/api/admin/master-data/piece-rates",
        json={
            "product_key": "新款测试品",
            "process_type": "main",
            "unit_price": 3.45,
            "workshop": "毛条车间",
            "remark": "新品工价",
        },
        headers=admin_h,
    )
    assert created_rate.status_code == 201, created_rate.text
    rate_id = created_rate.json()["id"]
    assert created_rate.json()["unit_price"] == pytest.approx(3.45)

    # Duplicate piece rate -> 409
    dup_rate = client.post(
        "/api/admin/master-data/piece-rates",
        json={
            "product_key": "新款测试品",
            "process_type": "main",
            "unit_price": 3.50,
            "workshop": "毛条车间",
        },
        headers=admin_h,
    )
    assert dup_rate.status_code == 409

    # Filter piece rates
    rates = client.get(
        "/api/admin/master-data/piece-rates",
        params={"keyword": "新款", "process_type": "main"},
        headers=admin_h,
    )
    assert rates.status_code == 200
    assert len(rates.json()["items"]) == 1

    # Patch & delete
    patched_rate = client.patch(
        f"/api/admin/master-data/piece-rates/{rate_id}",
        json={"unit_price": 3.60},
        headers=admin_h,
    )
    assert patched_rate.status_code == 200
    assert patched_rate.json()["unit_price"] == pytest.approx(3.60)
    assert (
        client.delete(f"/api/admin/master-data/piece-rates/{rate_id}", headers=admin_h).status_code
        in (200, 204)
    )

    # ===== Vocabularies CRUD =====
    # alias_rule without canonical_value -> 400
    bad_vocab = client.post(
        "/api/admin/master-data/vocabularies",
        json={
            "vocab_type": "alias_rule",
            "category": "product",
            "raw_pattern": "测试原文",
            "canonical_value": "",
        },
        headers=admin_h,
    )
    assert bad_vocab.status_code == 400

    created_vocab = client.post(
        "/api/admin/master-data/vocabularies",
        json={
            "vocab_type": "alias_rule",
            "category": "product",
            "raw_pattern": "测试毛条规格",
            "canonical_value": "标准毛条",
            "priority": 120,
        },
        headers=admin_h,
    )
    assert created_vocab.status_code == 201, created_vocab.text
    vocab_id = created_vocab.json()["id"]

    # Duplicate vocab -> 409
    dup_vocab = client.post(
        "/api/admin/master-data/vocabularies",
        json={
            "vocab_type": "alias_rule",
            "category": "product",
            "raw_pattern": "测试毛条规格",
            "canonical_value": "冲突毛条",
        },
        headers=admin_h,
    )
    assert dup_vocab.status_code == 409

    # Filter vocabularies
    vocabs = client.get(
        "/api/admin/master-data/vocabularies",
        params={"vocab_type": "alias_rule", "category": "product"},
        headers=admin_h,
    )
    assert vocabs.status_code == 200
    assert any(v["raw_pattern"] == "测试毛条规格" for v in vocabs.json()["items"])

    patched_vocab = client.patch(
        f"/api/admin/master-data/vocabularies/{vocab_id}",
        json={"priority": 200},
        headers=admin_h,
    )
    assert patched_vocab.status_code == 200
    assert patched_vocab.json()["priority"] == 200
    assert (
        client.delete(
            f"/api/admin/master-data/vocabularies/{vocab_id}", headers=admin_h
        ).status_code
        in (200, 204)
    )


def test_master_data_csv_and_xlsx_import_upsert(test_env):
    client, _ = test_env
    admin_h = _login(client, "admin", "admin123")

    def import_file(url, *, files, headers):
        preview = client.post(url, params={"dry_run": True}, files=files, headers=headers)
        assert preview.status_code == 200, preview.text
        params = {"preview_token": preview.json()["preview_token"]}
        if preview.json()["errors"]:
            rejected = client.post(url, params=params, files=files, headers=headers)
            assert rejected.status_code == 400, rejected.text
            params["skip_errors"] = True
        return client.post(url, params=params, files=files, headers=headers)

    # 1. Employees UTF-8-SIG CSV import: 1 created, 1 updated (506), 1 error row (blank name)
    emp_csv = (
        "\ufeffemp_code,name,workshop,is_active\n"
        "506,陈更新,毛条车间,true\n"
        "901,赵新工,打包车间,1\n"
        ",缺少工号,毛条车间,true\n"
        "902,,毛条车间,true\n"
    ).encode("utf-8")
    r1 = import_file(
        "/api/admin/master-data/employees/import",
        files={"file": ("employees.csv", emp_csv, "text/csv")},
        headers=admin_h,
    )
    assert r1.status_code == 200, r1.text
    res1 = r1.json()
    assert res1["created"] == 1
    assert res1["updated"] == 1
    assert res1["skipped"] == 2
    assert len(res1["errors"]) == 2

    # Re-import same valid rows -> idempotent (2 updated, 0 created)
    emp_xlsx = _make_xlsx_bytes(
        ["emp_code", "name", "workshop", "is_active"],
        [
            ["506", "陈更新", "毛条车间", True],
            ["901", "赵新工", "打包车间", True],
        ],
    )
    r2 = import_file(
        "/api/admin/master-data/employees/import",
        files={
            "file": (
                "employees.xlsx",
                emp_xlsx,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
        headers=admin_h,
    )
    assert r2.status_code == 200, r2.text
    res2 = r2.json()
    assert res2["created"] == 0
    assert res2["updated"] == 2
    assert res2["skipped"] == 0

    # 2. Piece rates XLSX import (with invalid price row)
    rate_xlsx = _make_xlsx_bytes(
        ["product_key", "process_type", "unit_price", "workshop", "remark"],
        [
            ["导入品A", "main", 2.8, "", "新增"],
            ["撕片", "main", 2.35, "", "更新已有"],
            ["坏数据品", "bad_proc", 1.0, "", ""],
            ["负价品", "main", -2.0, "", ""],
        ],
    )
    r3 = import_file(
        "/api/admin/master-data/piece-rates/import",
        files={
            "file": (
                "rates.xlsx",
                rate_xlsx,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
        headers=admin_h,
    )
    assert r3.status_code == 200, r3.text
    res3 = r3.json()
    assert res3["created"] == 1
    assert res3["updated"] == 1
    assert res3["skipped"] == 2
    assert len(res3["errors"]) == 2

    # 3. Vocabularies CSV import
    vocab_csv = (
        "vocab_type,category,raw_pattern,canonical_value,priority,is_active\n"
        "hint_term,craft,新工艺词,,90,true\n"
        "alias_rule,product,全绒,全绒,110,true\n"
        "alias_rule,product,无规范词,,100,true\n"
    ).encode()
    r4 = import_file(
        "/api/admin/master-data/vocabularies/import",
        files={"file": ("vocabs.csv", vocab_csv, "text/csv")},
        headers=admin_h,
    )
    assert r4.status_code == 200, r4.text
    res4 = r4.json()
    assert res4["created"] == 2
    assert res4["updated"] == 0
    assert res4["skipped"] == 1
    assert len(res4["errors"]) == 1

    # Unsupported extension -> 400
    r_bad = client.post(
        "/api/admin/master-data/employees/import",
        params={"dry_run": True},
        files={"file": ("notes.txt", b"hello", "text/plain")},
        headers=admin_h,
    )
    assert r_bad.status_code == 400


def _filename(response):
    disposition = response.headers["content-disposition"]
    assert "filename*=UTF-8''" in disposition
    return unquote(disposition.split("filename*=UTF-8''")[1])


def test_mock_ocr_record_cannot_detach_or_switch_image(test_env):
    client, Session = test_env
    finance = _login(client, "finance1", "finance123")
    with Session() as db:
        uploader = db.query(User).filter_by(username="finance1").one()
        sub = Submission(submission_no="mock-draft", work_date=date(2026, 8, 1),
                         uploader_id=uploader.id, status="draft")
        db.add(sub)
        db.flush()
        mock, real = [
            SubmissionImage(submission_id=sub.id, orig_file_path=provider, proc_file_path=provider,
                            original_filename=f"{provider}.jpg", ocr_status="completed", ocr_provider=provider)
            for provider in ("mock", "vision_api")
        ]
        db.add_all([mock, real])
        db.flush()
        record = WorkRecord(submission_id=sub.id, image_id=mock.id, row_index=0,
                            section="upper_main", ocr_snapshot_json='{"quantity":42}', quantity=42)
        db.add(record)
        db.commit()
        url = f"/api/finance/submissions/{sub.id}"
        version, record_id, mock_id, real_id = sub.version, record.id, mock.id, real.id

    for image_id in (None, real_id):
        response = client.put(url, headers=finance, json={
            "version": version, "records": [{"id": record_id, "image_id": image_id}],
        })
        assert response.status_code == 400, response.text
        assert response.json()["detail"] == "OCR 识别记录不可变更或解除来源原图关联"
    assert client.get(url, headers=finance).json()["records"][0]["image_id"] == mock_id


BASE_SHEETS = ["01_工资明细(核对打印版)", "02_按员工汇总", "03_按品名与单价汇总", "04_原始明细(可筛选导入)"]
AUDIT_SHEET = "05_异常与修正留痕"


def _assert_receipt(response, rows, purpose, reexport):
    rows = list(rows)
    submissions = {row[0] for row in rows}
    employees = {(row[2] or "").strip() or (row[3] or "").strip() for row in rows}
    total = sum((Decimal(str(row[10] or 0)) for row in rows), Decimal(0))
    expected = {
        "X-Export-Submission-Count": str(len(submissions)),
        "X-Export-Employee-Count": str(len(employees - {""})),
        "X-Export-Total-Amount": f"{total:.2f}",
        "X-Export-Purpose": purpose,
        "X-Export-Reexport": str(reexport),
    }
    assert {key: response.headers[key] for key in expected} == expected
    assert {"Content-Disposition", *expected} <= set(response.headers["Access-Control-Expose-Headers"].split(", "))
    assert f"_{len(submissions)}单." in _filename(response)


@pytest.mark.parametrize("fmt", ["xlsx", "csv"])
def test_filtered_receipt_deduplicates_employees_and_empty_batch(test_env, fmt):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    with Session() as db:
        uid = db.query(User).filter_by(username="finance1").one().id
        for no in ("PAY-A", "PAY-B", "OTHER"):
            db.add(Submission(
                submission_no=no, work_date=date.today(), uploader_id=uid, status="approved",
                records=[WorkRecord(row_index=i, staff_code=code, staff_name=name, quantity=1,
                                    unit_price=Decimal("1.0050"))
                         for i, (code, name) in enumerate([(" 506 ", "陈工"), ("506", "陈"), ("", "李工"), (" ", "")])],
            ))
        db.commit()
    for keyword, count, employees, amount in [("PAY-", 2, 2, "8.08"), ("NONE", 0, 0, "0.00")]:
        response = client.get("/api/admin/export", headers=headers, params={"format": fmt, "keyword": keyword})
        assert response.status_code == 200
        if fmt == "xlsx":
            rows = openpyxl.load_workbook(io.BytesIO(response.content))[BASE_SHEETS[3]].values
        else:
            rows = csv.reader(io.StringIO(response.content.decode("utf-8-sig")))
        assert next(rows)[0] == "提交单号"
        _assert_receipt(response, rows, "formal", 0)
        assert response.headers["X-Export-Submission-Count"] == str(count)
        assert response.headers["X-Export-Employee-Count"] == str(employees)
        assert response.headers["X-Export-Total-Amount"] == amount


@pytest.mark.parametrize("mock_source", [None, "settings", "image"])
def test_export_audit_and_print_layout(test_env, monkeypatch, mock_source):
    client, Session = test_env
    admin = _login(client, "admin", "admin123")
    finance = _login(client, "finance1", "finance123")
    with Session() as db:
        uploader = db.query(User).filter_by(username="finance1").one()
        for day, status in enumerate(("approved", "draft", "pending_review", "rejected"), 1):
            sub = Submission(submission_no=f"000{day}", work_date=date(2026, 8, day),
                             uploader_id=uploader.id, status=status)
            db.add(sub)
            db.flush()
            if status == "draft":
                draft = sub.id
            if day == 1:
                approved = sub.id
                sub.reviewed_at = datetime(2026, 8, 2, 12, 30)
            img = SubmissionImage(submission_id=sub.id, sheet_no="00023", orig_file_path="a",
                                  proc_file_path="b", original_filename="a.jpg", ocr_status="completed",
                                  ocr_provider="mock" if day == 1 and mock_source == "image" else "vision_api")
            db.add(img)
            db.flush()
            db.add(WorkRecord(
                submission_id=sub.id, image_id=img.id, row_index=0, section="upper_main",
                staff_code="001", staff_name="李明", unit="条", quantity=450, unit_price=Decimal("0.0001"),
                note="PRICE_CONFLICT\nUNKNOWN_EMP_ID\nLOW_CONFIDENCE", is_manually_edited=True,
                ocr_snapshot_json='{"quantity":420,"unit_price":0.0001}',
                flags_json='[{"code":"ROW_SUM_MISMATCH","severity":"warning","field":"quantity","message":"日格与纸面不符"}]',
                resolved_flags_json='["ROW_SUM_MISMATCH"]',
            ))
        db.commit()

    if mock_source == "settings":
        assert not client.get("/api/auth/me", headers=finance).json()["is_mock_mode"]
        monkeypatch.setattr(config_module.settings, "OCR_PROVIDER", "mock")
        SettingsService.invalidate_cache()
    if mock_source:
        for url, headers in (
            (f"/api/finance/submissions/{approved}/export", finance),
            (f"/api/admin/submissions/{approved}/export", admin),
            ("/api/admin/export?format=csv", admin),
        ):
            blocked = client.get(url, headers=headers)
            assert blocked.status_code == 409
            assert "X-Export-Purpose" not in blocked.headers
            assert blocked.headers["X-Mock-Export-Confirm-Required"] == "1"
            assert "体验模拟数据" in blocked.json()["detail"]
        assert client.get(f"/api/finance/submissions/{approved}", headers=finance).json()["exported_at"] is None

    confirm = {"confirm_mock": True} if mock_source else {}
    prefix = "[体验模拟-勿用于发薪]_" if mock_source else ""
    single = client.get(f"/api/finance/submissions/{approved}/export", headers=finance, params=confirm)
    assert single.status_code == 200
    assert _filename(single) == prefix + "计件工资_2026-08-01_已审核_1单.xlsx"
    single_wb = openpyxl.load_workbook(io.BytesIO(single.content))
    single_purpose = "mock_demo" if mock_source else "formal"
    batch_purpose = "mock_demo" if mock_source else "non_approved_preview"
    _assert_receipt(single, single_wb[BASE_SHEETS[3]].iter_rows(min_row=3 if mock_source else 2, values_only=True),
                    single_purpose, 0)
    for ws in single_wb:
        column = "D" if ws.title == BASE_SHEETS[3] else "A"
        assert ws.freeze_panes == f"{column}{3 if mock_source else 2}"
        if mock_source:
            assert "勿用于发薪" in ws["A1"].value
    # SEC-001: even an explicit export must not disclose a draft.
    draft_resp = client.get(f"/api/admin/submissions/{draft}/export",
                            params={"include_non_approved": True, "confirm_mock": mock_source == "settings"}, headers=admin)
    assert draft_resp.status_code == 404
    assert client.get(f"/api/admin/submissions/{draft}", headers=admin).status_code == 404
    resp = client.get("/api/admin/export", params={**confirm, "include_non_approved": True}, headers=admin)
    assert resp.status_code == 200
    assert _filename(resp) == prefix + "计件工资_2026-08-01至08-04_含未审_3单.xlsx"
    wb = openpyxl.load_workbook(io.BytesIO(resp.content))
    first = 4 if mock_source else 3
    for ws in wb:
        if mock_source:
            assert "体验模拟" in ws["A1"].value
        risk = ws.cell(first - 2, 1)
        assert risk.value == "包含未审核通过单据，请勿直接作为最终发薪依据"
        assert risk.fill.fgColor.rgb.endswith("FEF3C7")
        assert any(r.min_row == risk.row and r.max_col == ws.max_column for r in ws.merged_cells.ranges)
        column = "D" if ws.title == BASE_SHEETS[3] else "A"
        assert ws.freeze_panes == f"{column}{first}"
        assert ws.print_title_rows.replace("$", "") == f"1:{first - 1}"
        assert ws.page_setup.orientation == "landscape"
        assert str(ws.page_setup.paperSize) == ws.PAPERSIZE_A4
        assert ws.sheet_properties.pageSetUpPr.fitToPage
        assert (ws.page_setup.fitToWidth, ws.page_setup.fitToHeight) == (1, 0)
        assert "&P" in ws.oddFooter.right.text and "&N" in ws.oddFooter.right.text
        datetime.strptime(ws.oddFooter.left.text, "导出时间：%Y-%m-%d %H:%M:%S")
    assert wb.sheetnames == [*BASE_SHEETS, AUDIT_SHEET]
    detail, emp, product, raw, audit = wb.worksheets
    _assert_receipt(resp, raw.iter_rows(min_row=first, values_only=True), batch_purpose, 1)
    assert raw.auto_filter.ref == f"A{first-1}:S{first+2}"
    assert raw.max_row == first + 2
    assert [raw[f"{col}{first}"].number_format for col in "ABCHJK"] == [
        "@", "@", "@", "#,##0.##", "0.00##", "#,##0.00"]
    changes = list(audit.iter_rows(min_row=first, values_only=True))
    assert len(changes) == 6
    assert {row[4] for row in changes} == {"人工修改", "异常已确认"}
    for sheet, day, code, name, kind, comparison, note, submission in changes:
        assert (sheet, day.day, code, name) == ("00023", int(submission), "001", "李明")
        assert comparison == "数量 420→450"
        assert note == ("日格与纸面不符" if kind == "异常已确认" else "已人工修正，请核对原单")
    rows = range(first, first + 6, 2)
    assert {detail[f"Q{i}"].value for i in rows} == {"已审核", "待审核", "已退回"}
    for i in rows:
        assert detail[f"P{i}"].value.date().day == int(detail[f"A{i}"].value)
        if detail[f"Q{i}"].value == "已审核":
            assert isinstance(detail[f"R{i}"].value, datetime)
        assert detail[f"K{i}"].value == 0.05
        for col in "HK":
            assert detail[f"{col}{i+1}"].value == f"=SUBTOTAL(9,{col}{i}:{col}{i})"
    for col in "HK":
        assert detail[f"{col}{first+6}"].value == f"=SUBTOTAL(9,{col}{first}:{col}{first+5})"
    for ws, cols in ((emp, "EF"), (product, "CD")):
        for col in cols:
            assert ws[f"{col}{first+1}"].value == f"=SUM({col}{first}:{col}{first})"
    assert [detail[f"{col}{first}"].number_format for col in "ABCHJK"] == [
        "@", "@", "@", "#,##0.##", "0.00##", "#,##0.00"]
    assert emp[f"A{first}"].value == "001" and emp[f"A{first}"].number_format == "@"
    assert product[f"D{first}"].value == 0.15
    assert detail[f"L{first}"].value == "单价冲突\n工号不在花名册中\n识别把握不足"
    assert detail[f"M{first}"].value == "数量 420→450（日格与纸面不符，已确认）"
    assert all(detail[f"{col}{first}"].alignment.wrap_text for col in "LM")
    assert detail.row_dimensions[first].height >= 45

    for url, headers, batch in (
        (f"/api/finance/submissions/{approved}/export", finance, False),
        ("/api/admin/export", admin, True),
    ):
        response = client.get(url, headers=headers, params={**confirm, "format": "csv", "include_non_approved": batch})
        assert response.status_code == 200
        assert _filename(response).startswith(prefix + "计件工资_")
        csv_rows = list(csv.reader(io.StringIO(response.content.decode("utf-8-sig"))))
        if mock_source:
            assert csv_rows.pop(0) == ["【体验模拟数据，勿用于发薪】"]
        if batch:
            assert csv_rows.pop(0) == ["【包含未审核通过单据，请勿直接作为最终发薪依据】"]
        assert csv_rows[0] == [cell.value for cell in detail[first - 1]]
        _assert_receipt(response, csv_rows[1:], batch_purpose if batch else single_purpose, 1)


def test_export_due_pages_match_csv_and_per_submission_audits(test_env, monkeypatch):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    day = date(2024, 12, 25)
    reviewed = datetime(2024, 12, 25, 10, 0, 0, 123456, tzinfo=UTC)
    earlier = reviewed - timedelta(microseconds=1)

    class FixedDate(date):
        @classmethod
        def today(cls):
            return day

    monkeypatch.setattr("app.api.admin.date", FixedDate)
    with Session() as db:
        uid = db.query(User).filter_by(username="finance1").one().id

        def add(no, status="approved", work_date=day):
            sub = Submission(
                submission_no=no, uploader_id=uid, status=status, work_date=work_date,
                reviewed_at=reviewed if status == "approved" else None,
                submitted_at=earlier - timedelta(days=1),
                records=[WorkRecord(staff_code="506", quantity=1, unit_price=Decimal("2.30"))],
            )
            db.add(sub)
            db.flush()
            return sub

        first = [add(f"FIRST-{i}") for i in range(21)]
        stale = add("STALE", work_date=day - timedelta(days=1))
        valid = add("VALID")
        pending = add("PENDING", "pending_review", day - timedelta(days=1))
        add("DRAFT", "draft")
        expected = {s.submission_no: s.id for s in [*first, stale]}
        for sub, stamp, diff in [
            (stale, earlier, None), (stale, earlier, None),
            (valid, earlier, None), (valid, reviewed, None),
            (first[0], earlier, '{"include_non_approved":true}'),
            (pending, earlier, '{"include_non_approved":true}'),
        ]:
            db.add(AuditLog(action="export", resource_type="submission", resource_id=str(sub.id),
                            created_at=stamp, diff_json=diff))
        db.commit()

    stats = client.get("/api/admin/stats", headers=headers).json()
    assert stats["business_date"] == day.isoformat()
    assert (stats["export_due_count"], stats["reexport_due_count"]) == (22, 1)
    assert (stats["today_unexported"], stats["today_drafts"], stats["today_pending"]) == (21, 1, 0)
    assert stats["pending_review"] == 1
    base = "/api/admin/submissions"
    rows = []
    for page in (1, 2):
        data = client.get(base, headers=headers, params={"export_scope": "due", "page": page}).json()
        assert data["total"] == data["status_counts"]["all"] == data["status_counts"]["approved"] == 22
        rows.extend(data["items"])
    assert len(rows) == 22
    assert {row["submission_no"]: row["id"] for row in rows} == expected
    subset = client.get(base, headers=headers, params={"export_scope": "stale"}).json()
    assert [row["id"] for row in subset["items"]] == [stale.id]
    queue = client.get(f"{base}/next-pending?export_scope=due", headers=headers).json()
    assert queue["remaining_in_queue"] == 0 and queue["remaining_global_pending"] == 1
    neighbors = client.get(f"{base}/{stale.id}/neighbors?export_scope=due", headers=headers).json()
    assert neighbors["prev_id"] is None and neighbors["next_id"] == first[-1].id
    for url in (base, "/api/admin/export", f"{base}/next-pending", f"{base}/{stale.id}/neighbors"):
        conflict = client.get(url, headers=headers, params={"export_scope": "due", "export_stale_only": True})
        assert conflict.status_code == 422 and "不能同时" in conflict.json()["detail"]

    response = client.get("/api/admin/export?export_scope=due&format=csv", headers=headers)
    assert response.status_code == 200, response.text
    csv_rows = list(csv.reader(io.StringIO(response.content.decode("utf-8-sig"))))[1:]
    assert [expected[row[0]] for row in csv_rows] == [row["id"] for row in rows]
    _assert_receipt(response, csv_rows, "formal", 1)
    with Session() as db:
        logs = db.query(AuditLog).filter_by(action="export.submission").all()
        assert len(logs) == 22 and {int(log.resource_id) for log in logs} == set(expected.values())
    stats = client.get("/api/admin/stats", headers=headers).json()
    assert stats["export_due_count"] == stats["reexport_due_count"] == 0


def test_export_flags_without_edits_and_cross_workshop_units(test_env):
    client, Session = test_env
    admin = _login(client, "admin", "admin123")
    with Session() as db:
        uploader = db.query(User).filter_by(username="finance1").one()
        sub = Submission(submission_no="0001", work_date=date(2026, 8, 1),
                         uploader_id=uploader.id, status="approved")
        db.add(sub)
        db.flush()
        img = SubmissionImage(submission_id=sub.id, sheet_no="0012", orig_file_path="a", proc_file_path="b",
                              original_filename="a.jpg", ocr_status="completed", ocr_provider="vision_api",
                              sheet_flags_json='[{"code":"DUPLICATE_SHEET_NO","resolved":true}]')
        db.add(img)
        db.flush()
        for i, (workshop, unit, process) in enumerate([
            ("毛条车间", "条", "main"), ("拣毛车间", "斤", "main"), ("毛条车间", "条", "chemao"),
        ]):
            db.add(WorkRecord(submission_id=sub.id, image_id=img.id, row_index=i, section="upper_main",
                              staff_code="001", staff_name="李明", workshop=workshop, unit=unit,
                              process_type=process, product_spec="全绒", quantity=2, unit_price=3,
                              flags_json='[{"code":"PRICE_CONFLICT"},{"code":"NEW_FLAG"}]' if i == 0 else None))
        db.commit()
    response = client.get("/api/admin/export", headers=admin, params={"format": "xlsx"})
    assert response.status_code == 200
    wb = openpyxl.load_workbook(io.BytesIO(response.content))
    assert wb.sheetnames == [*BASE_SHEETS, AUDIT_SHEET]
    _, emp, product, _, audit = wb.worksheets
    assert emp.max_row == 3 and emp["E2"].value == "—" and emp["F2"].value == 18
    assert all(text in emp["G2"].value for text in ("跨车间：", "毛条车间", "拣毛车间", "多单位未混加"))
    assert {(row[4], row[5], row[2]) for row in list(product.values)[1:-1]} == {
        ("条", "主加工", 2), ("条", "车毛", 2), ("斤", "主加工", 2)}
    assert {(row[4], row[6]) for row in list(audit.values)[1:]} == {
        ("异常已确认", "纸面单号重复"), ("待确认风险", "单价冲突；其他异常，请核对原单")}
    assert not any("_" in str(value) for row in audit.values for value in row)


def test_export_2100_categories_uses_one_subtotal_range(test_env):
    client, Session = test_env
    admin = _login(client, "admin", "admin123")
    with Session() as db:
        uploader = db.query(User).filter_by(username="finance1").one()
        sub = Submission(submission_no="MANY", work_date=date(2026, 8, 1),
                         uploader_id=uploader.id, status="approved")
        db.add(sub)
        db.flush()
        img = SubmissionImage(submission_id=sub.id, orig_file_path="a", proc_file_path="b",
                              original_filename="a.jpg", ocr_status="completed", ocr_provider="vision_api")
        db.add(img)
        db.flush()
        db.add_all(WorkRecord(
            submission_id=sub.id, image_id=img.id, row_index=i, section="upper_main",
            staff_code="001", staff_name="李明", product_spec="全绒", unit="条", quantity=1, unit_price=i + 1,
        ) for i in range(2100))
        db.commit()

    response = client.get("/api/admin/export", headers=admin, params={"format": "xlsx"})
    assert response.status_code == 200
    sheet = openpyxl.load_workbook(io.BytesIO(response.content)).active
    subtotals = [cell.row for cell in sheet["F"] if str(cell.value).startswith("【小计】")]
    assert subtotals == list(range(3, 4202, 2))
    assert sheet.max_row == 4202
    for col in "HK":
        for row in subtotals:
            assert sheet[f"{col}{row}"].value == f"=SUBTOTAL(9,{col}{row-1}:{col}{row-1})"
        formula = sheet[f"{col}4202"].value
        assert formula == f"=SUBTOTAL(9,{col}2:{col}4201)"
        assert len(formula) < 64


def test_export_workbook_no_price_merge_and_formula_escape_and_keyword(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")

    with Session() as db:
        uploader = db.query(User).filter(User.username == "finance1").one()
        reviewer = db.query(User).filter(User.username == "admin").one()

        sub = Submission(
            submission_no="SUB-20261219-001",
            uploader_id=uploader.id,
            reviewer_id=reviewer.id,
            work_date=date(2026, 12, 19),
            remark="导出验证",
            status="approved",
        )
        db.add(sub)
        db.flush()

        img1 = SubmissionImage(
            submission_id=sub.id,
            orig_file_path="2026/12/a_orig.jpg",
            proc_file_path="2026/12/a_proc.jpg",
            original_filename="sheet_a.jpg",
            sort_order=0,
            ocr_status="completed",
            ocr_provider="vision_api",
            sheet_no="0018537",
            normalized_product="撕片",
            price_field_text_raw="52克/2码 净毛34克",
            main_unit_price=Decimal("2.3000"),
            triage_status="yellow",
        )
        img2 = SubmissionImage(
            submission_id=sub.id,
            orig_file_path="2026/12/b_orig.jpg",
            proc_file_path="2026/12/b_proc.jpg",
            original_filename="sheet_b.jpg",
            sort_order=1,
            ocr_status="completed",
            ocr_provider="vision_api",
            sheet_no="0018888",
            normalized_product="撕片",
            price_field_text_raw="52克/2码 调价版",
            main_unit_price=Decimal("2.5000"),
            triage_status="green",
        )
        db.add_all([img1, img2])
        db.flush()

        # Same employee (506) across 2 sheets, same product "撕片" with DIFFERENT unit prices (2.30 vs 2.50)!
        # Plus formula-injection payloads in note/staff_name starting with =, +, -, @
        recs = [
            WorkRecord(
                submission_id=sub.id,
                image_id=img1.id,
                row_index=0,
                section="upper_main",
                emp_label_raw="506",
                staff_code="506",
                staff_name="=CMD('calc')",
                workshop="毛条车间",
                process_type="main",
                product_spec="撕片",
                quantity=100.0,
                quantity_source="row_total",
                unit="条",
                unit_price=Decimal("2.3000"),
                amount=Decimal("230.00"),
                note="+SUM(A1:A2)",
                is_manually_edited=True,
                is_verified=True,
            ),
            WorkRecord(
                submission_id=sub.id,
                image_id=img2.id,
                row_index=1,
                section="upper_main",
                emp_label_raw="506",
                staff_code="506",
                staff_name="=CMD('calc')",
                workshop="毛条车间",
                process_type="main",
                product_spec="撕片",
                quantity=40.0,
                quantity_source="row_total",
                unit="条",
                unit_price=Decimal("2.5000"),
                amount=Decimal("100.00"),
                note="-1+1",
                is_verified=True,
            ),
            WorkRecord(
                submission_id=sub.id,
                image_id=img1.id,
                row_index=2,
                section="bottom_process",
                emp_label_raw="516车",
                staff_code="516",
                staff_name="李车",
                workshop="毛条车间",
                process_type="chemao",
                product_spec="车毛",
                quantity=100.0,
                quantity_source="row_total",
                unit="条",
                unit_price=Decimal("0.5700"),
                amount=Decimal("57.00"),
                note="@HYPERLINK('http://evil')",
                is_verified=True,
            ),
        ]
        db.add_all(recs)
        db.commit()
        sub_id = sub.id

    # Admin keyword search matches SubmissionImage.sheet_no and WorkRecord.product_spec
    by_sheet = client.get(
        "/api/admin/submissions", params={"keyword": "0018888"}, headers=admin_h
    )
    assert by_sheet.status_code == 200
    assert by_sheet.json()["total"] == 1

    by_spec = client.get(
        "/api/admin/submissions", params={"keyword": "撕片"}, headers=admin_h
    )
    assert by_spec.status_code == 200
    assert by_spec.json()["total"] == 1

    # Single XLSX export (default format=xlsx)
    xlsx_resp = client.get(f"/api/admin/submissions/{sub_id}/export", headers=admin_h)
    assert xlsx_resp.status_code == 200
    assert (
        "spreadsheetml.sheet" in xlsx_resp.headers["content-type"]
    )
    wb = openpyxl.load_workbook(io.BytesIO(xlsx_resp.content))
    assert wb.sheetnames == [*BASE_SHEETS, AUDIT_SHEET]
    ws1, ws2, ws3, raw, audit = wb.worksheets
    _assert_receipt(xlsx_resp, raw.iter_rows(min_row=2, values_only=True), "formal", 0)
    assert raw.max_row == 4 and raw.freeze_panes == "D2"
    assert raw.auto_filter.ref == "A1:S4"
    assert {"工作日期", "审核状态", "审核时间", "车间", "品名", "工序", "单位", "备注"} <= {c.value for c in raw[1]}
    assert [c.value for c in raw["S"][1:]] == ["主加工", "主加工", "车毛"]
    assert [c.value for c in raw["K"][1:]] == [230, 100, 57]
    assert raw["D2"].value == audit["D2"].value == "'=CMD('calc')"
    assert raw["L2"].value == "'+SUM(A1:A2)"
    assert audit.max_row == 2 and audit["E2"].value == "手工新增"
    assert "无原始识别值 → 数量 100条，单价 2.3" == audit["F2"].value
    assert all(c.data_type != "f" for ws in (raw, audit) for row in ws for c in row)

    # Sheet 1: 工资明细
    headers1 = [c.value for c in ws1[1]]
    assert headers1 == [
        "提交单号",
        "单号",
        "工号",
        "姓名",
        "车间",
        "品名/工序",
        "规格",
        "数量",
        "单位",
        "单价",
        "金额",
        "备注",
        "异常与修正留痕",
        "上传人",
        "审核人",
        "工作日期",
        "审核状态",
        "审核时间",
    ]
    assert ws1["Q2"].value == "已审核"
    assert ws1["R2"].value is None
    assert _filename(xlsx_resp) == "计件工资_2026-12-19_已审核_1单.xlsx"
    # 1 header + 3 detail rows + 3 category subtotal rows + 1 grand total row = 8
    assert ws1.max_row == 8
    # Row 2: detail 1 (撕片 2.30), Row 3: subtotal 1
    # Row 4: detail 2 (撕片 2.50), Row 5: subtotal 2
    # Row 6: detail 3 (车毛 0.57), Row 7: subtotal 3
    # Row 8: grand total
    # Formula injection escaping checked for =, +, -, @
    assert ws1.cell(2, 4).value == "'=CMD('calc')"
    assert ws1.cell(2, 12).value == "'+SUM(A1:A2)"
    assert ws1.cell(4, 12).value == "'-1+1"
    assert ws1.cell(6, 12).value == "'@HYPERLINK('http://evil')"
    assert ws1.cell(2, 11).value == pytest.approx(230.00)
    assert ws1.cell(3, 6).value == "【小计】撕片（1条）"
    assert ws1.cell(3, 8).value == "=SUBTOTAL(9,H2:H2)"
    assert ws1.cell(3, 11).value == "=SUBTOTAL(9,K2:K2)"
    assert ws1.cell(5, 6).value == "【小计】撕片（1条）"
    assert ws1.cell(7, 6).value == "【小计】车毛（1条）"
    assert ws1.cell(8, 6).value == "【总计】（共3条）"
    assert ws1.cell(8, 8).value == "=SUBTOTAL(9,H2:H7)"
    assert ws1.cell(8, 9).value == "条"
    assert ws1.cell(8, 11).value == "=SUBTOTAL(9,K2:K7)"

    # Sheet 2: 按员工汇总 (2 employees + 1 total row)
    assert [c.value for c in ws2[1]] == ["工号", "姓名", "车间", "单据数", "总数量", "总金额", "说明"]
    emp_rows = {ws2.cell(r, 1).value: [ws2.cell(r, c).value for c in range(1, 7)] for r in range(2, ws2.max_row)}
    assert emp_rows["506"][3] == 2  # 2 distinct sheets
    assert emp_rows["506"][4] == pytest.approx(140.0)
    assert emp_rows["506"][5] == pytest.approx(330.00)
    assert emp_rows["516"][3] == 1
    assert emp_rows["516"][5] == pytest.approx(57.00)
    assert ws2.cell(ws2.max_row, 1).value == "【总计】"
    assert ws2.cell(ws2.max_row, 4).value is None
    assert ws2.cell(ws2.max_row, 5).value == "=SUM(E2:E3)"
    assert ws2.cell(ws2.max_row, 6).value == "=SUM(F2:F3)"

    # Sheet 3: 按品名与单价汇总 — different unit prices MUST NOT be merged!
    assert [c.value for c in ws3[1]] == ["品名/工序", "单价", "总数量", "总金额", "单位", "工序"]
    pp_rows = [
        (ws3.cell(r, 1).value, ws3.cell(r, 2).value, ws3.cell(r, 3).value, ws3.cell(r, 4).value)
        for r in range(2, ws3.max_row)
    ]
    assert len(pp_rows) == 3
    assert ("撕片", 2.3, 100, 230) in pp_rows
    assert ("撕片", 2.5, 40, 100) in pp_rows
    assert ("车毛", 0.57, 100, 57) in pp_rows
    assert ws3.cell(ws3.max_row, 1).value == "【总计】"
    assert ws3.cell(ws3.max_row, 3).value == "=SUM(C2:C4)"
    assert ws3.cell(ws3.max_row, 4).value == "=SUM(D2:D4)"

    # Batch XLSX export
    batch_xlsx = client.get(
        "/api/admin/export", params={"status": "approved", "format": "xlsx"}, headers=admin_h
    )
    assert batch_xlsx.status_code == 200
    wb_batch = openpyxl.load_workbook(io.BytesIO(batch_xlsx.content))
    assert wb_batch.sheetnames == wb.sheetnames
    assert wb_batch.active.max_row == 8

    # Single CSV export with UTF-8 BOM + detail headers + formula escaping
    csv_resp = client.get(
        f"/api/admin/submissions/{sub_id}/export",
        params={"format": "csv"},
        headers=admin_h,
    )
    assert csv_resp.status_code == 200
    assert csv_resp.content.startswith(b"\xef\xbb\xbf")
    parsed_csv = list(csv.reader(io.StringIO(csv_resp.content.decode("utf-8-sig"))))
    _assert_receipt(csv_resp, parsed_csv[1:], "formal", 1)
    assert parsed_csv[0] == headers1
    assert len(parsed_csv) == 4
    assert parsed_csv[1][3] == "'=CMD('calc')"
    assert parsed_csv[1][11] == "'+SUM(A1:A2)"

    # Batch CSV export
    batch_csv = client.get(
        "/api/admin/export", params={"status": "approved", "format": "csv"}, headers=admin_h
    )
    assert batch_csv.status_code == 200
    assert batch_csv.content.startswith(b"\xef\xbb\xbf")
    assert "SUB-20261219-001" in batch_csv.content.decode("utf-8-sig")


def test_export_category_subtotals_clustering_prices_and_mixed_units(test_env):
    """Verify multi-image clustering, price/unit separation, subtotal & grand total formulas, and flat CSV."""
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")

    with Session() as db:
        uploader = db.query(User).filter(User.username == "finance1").one()
        reviewer = db.query(User).filter(User.username == "admin").one()

        sub = Submission(
            submission_no="SUB-20261219-002",
            uploader_id=uploader.id,
            reviewer_id=reviewer.id,
            work_date=date(2026, 12, 19),
            remark="分类小计验证",
            status="approved",
        )
        db.add(sub)
        db.flush()

        img1 = SubmissionImage(
            submission_id=sub.id,
            orig_file_path="2026/12/c_orig.jpg",
            proc_file_path="2026/12/c_proc.jpg",
            original_filename="sheet_c.jpg",
            sort_order=0,
            ocr_status="completed",
            ocr_provider="vision_api",
            sheet_no="0019001",
            normalized_product="全绒",
            price_field_text_raw="40克",
            main_unit_price=Decimal("2.0000"),
            triage_status="green",
        )
        img2 = SubmissionImage(
            submission_id=sub.id,
            orig_file_path="2026/12/d_orig.jpg",
            proc_file_path="2026/12/d_proc.jpg",
            original_filename="sheet_d.jpg",
            sort_order=1,
            ocr_status="completed",
            ocr_provider="vision_api",
            sheet_no="0019002",
            normalized_product="全绒",
            price_field_text_raw="40克",
            main_unit_price=Decimal("2.0000"),
            triage_status="green",
        )
        db.add_all([img1, img2])
        db.flush()

        # Interleaved across images:
        # 0: 全绒 / 40克 / 2.00 / 条 (img1)
        # 1: 车毛 / 40克 / 0.50 / 条 (img1)
        # 2: 全绒 / 40克 / 2.00 / 条 (img2) -> clusters with row 0!
        # 3: 全绒 / 40克 / 2.20 / 条 (img2) -> different price, separate subtotal!
        # 4: 全绒 / 40克 / 2.00 / 斤 (img2) -> different unit, separate subtotal!
        recs = [
            WorkRecord(
                submission_id=sub.id,
                image_id=img1.id,
                row_index=0,
                section="upper_main",
                emp_label_raw="101",
                staff_code="101",
                staff_name="张三",
                workshop="毛条车间",
                process_type="main",
                product_spec="全绒",
                quantity=10.0,
                quantity_source="row_total",
                unit="条",
                unit_price=Decimal("2.0000"),
                amount=Decimal("20.00"),
                is_verified=True,
            ),
            WorkRecord(
                submission_id=sub.id,
                image_id=img1.id,
                row_index=1,
                section="bottom_process",
                emp_label_raw="102",
                staff_code="102",
                staff_name="李四",
                workshop="毛条车间",
                process_type="chemao",
                product_spec="车毛",
                quantity=20.0,
                quantity_source="row_total",
                unit="条",
                unit_price=Decimal("0.5000"),
                amount=Decimal("10.00"),
                is_verified=True,
            ),
            WorkRecord(
                submission_id=sub.id,
                image_id=img2.id,
                row_index=2,
                section="upper_main",
                emp_label_raw="103",
                staff_code="103",
                staff_name="王五",
                workshop="毛条车间",
                process_type="main",
                product_spec="全绒",
                quantity=15.0,
                quantity_source="row_total",
                unit="条",
                unit_price=Decimal("2.0000"),
                amount=Decimal("30.00"),
                is_verified=True,
            ),
            WorkRecord(
                submission_id=sub.id,
                image_id=img2.id,
                row_index=3,
                section="upper_main",
                emp_label_raw="104",
                staff_code="104",
                staff_name="赵六",
                workshop="毛条车间",
                process_type="main",
                product_spec="全绒",
                quantity=5.0,
                quantity_source="row_total",
                unit="条",
                unit_price=Decimal("2.2000"),
                amount=Decimal("11.00"),
                is_verified=True,
            ),
            WorkRecord(
                submission_id=sub.id,
                image_id=img2.id,
                row_index=4,
                section="upper_main",
                emp_label_raw="105",
                staff_code="105",
                staff_name="孙七",
                workshop="毛条车间",
                process_type="main",
                product_spec="全绒",
                quantity=8.0,
                quantity_source="row_total",
                unit="斤",
                unit_price=Decimal("2.0000"),
                amount=Decimal("16.00"),
                is_verified=True,
            ),
        ]
        db.add_all(recs)
        db.commit()
        sub_id = sub.id

    xlsx_resp = client.get(f"/api/admin/submissions/{sub_id}/export", headers=admin_h)
    assert xlsx_resp.status_code == 200
    wb = openpyxl.load_workbook(io.BytesIO(xlsx_resp.content))
    assert wb.sheetnames == BASE_SHEETS
    ws1, _, ws3, raw = wb.worksheets
    assert raw.max_row == 6 and raw.auto_filter.ref == "A1:S6"
    assert [cell.value for cell in raw["C"][1:]] == ["101", "102", "103", "104", "105"]
    assert not any("【小计】" in str(v) or "【总计】" in str(v) for row in raw.values for v in row)

    # 1 header + 5 detail rows + 4 category subtotals + 1 grand total = 11
    assert ws1.max_row == 11

    # Group 1: 全绒 / 40克 / 2.00 / 条 -> rows 2, 3 (clustered from img1 & img2), subtotal at row 4
    assert ws1.cell(2, 3).value == "101"
    assert ws1.cell(3, 3).value == "103"
    assert ws1.cell(4, 6).value == "【小计】全绒（2条）"
    assert ws1.cell(4, 7).value == "40克"
    assert ws1.cell(4, 8).value == "=SUBTOTAL(9,H2:H3)"
    assert ws1.cell(4, 9).value == "条"
    assert ws1.cell(4, 10).value == pytest.approx(2.0)
    assert ws1.cell(4, 11).value == "=SUBTOTAL(9,K2:K3)"
    assert ws1.cell(4, 6).font.bold is True

    # Group 2: 车毛 / 40克 / 0.50 / 条 -> row 5, subtotal at row 6
    assert ws1.cell(5, 3).value == "102"
    assert ws1.cell(6, 6).value == "【小计】车毛（1条）"
    assert ws1.cell(6, 8).value == "=SUBTOTAL(9,H5:H5)"
    assert ws1.cell(6, 11).value == "=SUBTOTAL(9,K5:K5)"

    # Group 3: 全绒 / 40克 / 2.20 / 条 -> row 7, subtotal at row 8
    assert ws1.cell(7, 3).value == "104"
    assert ws1.cell(8, 6).value == "【小计】全绒（1条）"
    assert ws1.cell(8, 10).value == pytest.approx(2.2)
    assert ws1.cell(8, 11).value == "=SUBTOTAL(9,K7:K7)"

    # Group 4: 全绒 / 40克 / 2.00 / 斤 -> row 9, subtotal at row 10
    assert ws1.cell(9, 3).value == "105"
    assert ws1.cell(10, 6).value == "【小计】全绒（1条）"
    assert ws1.cell(10, 9).value == "斤"
    assert ws1.cell(10, 11).value == "=SUBTOTAL(9,K9:K9)"

    # Grand total at row 11: mixed units ("条" & "斤") -> unit cell blank
    assert ws1.cell(11, 6).value == "【总计】（共5条）"
    assert ws1.cell(11, 8).value == "—"
    assert {(unit, qty, amount) for name, price, qty, amount, unit, process in ws3.values
            if name == "全绒" and price == 2} == {("条", 25, 50), ("斤", 8, 16)}
    assert ws3["C6"].value == "—"
    assert ws3["D6"].value == "=SUM(D2:D5)"
    assert ws1.cell(11, 9).value in (None, "")
    assert ws1.cell(11, 11).value == "=SUBTOTAL(9,K2:K10)"
    assert ws1.cell(11, 6).font.bold is True

    # CSV export remains flat: 1 header + 5 detail rows, no subtotal/total rows
    csv_resp = client.get(
        f"/api/admin/submissions/{sub_id}/export",
        params={"format": "csv"},
        headers=admin_h,
    )
    assert csv_resp.status_code == 200
    parsed_csv = list(csv.reader(io.StringIO(csv_resp.content.decode("utf-8-sig"))))
    assert len(parsed_csv) == 6
    assert all("【小计】" not in row[5] and "【总计】" not in row[5] for row in parsed_csv[1:])
