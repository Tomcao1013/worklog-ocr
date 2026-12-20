import csv
import io
from datetime import date
from decimal import Decimal
from pathlib import Path

import openpyxl
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import Submission, SubmissionImage, User, WorkRecord


@pytest.fixture()
def test_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "test_md_export.db"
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
            yield client, TestingSession
    finally:
        app.dependency_overrides.clear()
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

    # 1. Employees UTF-8-SIG CSV import: 1 created, 1 updated (506), 1 error row (blank name)
    emp_csv = (
        "\ufeffemp_code,name,workshop,is_active\n"
        "506,陈更新,毛条车间,true\n"
        "901,赵新工,打包车间,1\n"
        ",缺少工号,毛条车间,true\n"
        "902,,毛条车间,true\n"
    ).encode("utf-8")
    r1 = client.post(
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
    r2 = client.post(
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
    r3 = client.post(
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
    r4 = client.post(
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
        files={"file": ("notes.txt", b"hello", "text/plain")},
        headers=admin_h,
    )
    assert r_bad.status_code == 400


def test_export_three_sheets_no_price_merge_and_formula_escape_and_keyword(test_env):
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
    assert wb.sheetnames == ["工资明细", "按员工汇总", "按品名与单价汇总"]

    # Sheet 1: 工资明细
    ws1 = wb["工资明细"]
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
    ]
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
    assert ws1.cell(3, 8).value == "=SUM(H2:H2)"
    assert ws1.cell(3, 11).value == "=SUM(K2:K2)"
    assert ws1.cell(5, 6).value == "【小计】撕片（1条）"
    assert ws1.cell(7, 6).value == "【小计】车毛（1条）"
    assert ws1.cell(8, 6).value == "【总计】（共3条）"
    assert ws1.cell(8, 8).value == "=SUM(H3,H5,H7)"
    assert ws1.cell(8, 9).value == "条"
    assert ws1.cell(8, 11).value == "=SUM(K3,K5,K7)"

    # Sheet 2: 按员工汇总 (2 employees + 1 total row)
    ws2 = wb["按员工汇总"]
    assert [c.value for c in ws2[1]] == ["工号", "姓名", "车间", "单据数", "总数量", "总金额"]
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
    ws3 = wb["按品名与单价汇总"]
    assert [c.value for c in ws3[1]] == ["品名/工序", "单价", "总数量", "总金额"]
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
    assert wb_batch.sheetnames == ["工资明细", "按员工汇总", "按品名与单价汇总"]
    assert wb_batch["工资明细"].max_row == 8

    # Single CSV export with UTF-8 BOM + 15 headers + formula escaping
    csv_resp = client.get(
        f"/api/admin/submissions/{sub_id}/export",
        params={"format": "csv"},
        headers=admin_h,
    )
    assert csv_resp.status_code == 200
    assert csv_resp.content.startswith(b"\xef\xbb\xbf")
    parsed_csv = list(csv.reader(io.StringIO(csv_resp.content.decode("utf-8-sig"))))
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
    ws1 = wb["工资明细"]

    # 1 header + 5 detail rows + 4 category subtotals + 1 grand total = 11
    assert ws1.max_row == 11

    # Group 1: 全绒 / 40克 / 2.00 / 条 -> rows 2, 3 (clustered from img1 & img2), subtotal at row 4
    assert ws1.cell(2, 3).value == "101"
    assert ws1.cell(3, 3).value == "103"
    assert ws1.cell(4, 6).value == "【小计】全绒（2条）"
    assert ws1.cell(4, 7).value == "40克"
    assert ws1.cell(4, 8).value == "=SUM(H2:H3)"
    assert ws1.cell(4, 9).value == "条"
    assert ws1.cell(4, 10).value == pytest.approx(2.0)
    assert ws1.cell(4, 11).value == "=SUM(K2:K3)"
    assert ws1.cell(4, 6).font.bold is True

    # Group 2: 车毛 / 40克 / 0.50 / 条 -> row 5, subtotal at row 6
    assert ws1.cell(5, 3).value == "102"
    assert ws1.cell(6, 6).value == "【小计】车毛（1条）"
    assert ws1.cell(6, 8).value == "=SUM(H5:H5)"
    assert ws1.cell(6, 11).value == "=SUM(K5:K5)"

    # Group 3: 全绒 / 40克 / 2.20 / 条 -> row 7, subtotal at row 8
    assert ws1.cell(7, 3).value == "104"
    assert ws1.cell(8, 6).value == "【小计】全绒（1条）"
    assert ws1.cell(8, 10).value == pytest.approx(2.2)
    assert ws1.cell(8, 11).value == "=SUM(K7:K7)"

    # Group 4: 全绒 / 40克 / 2.00 / 斤 -> row 9, subtotal at row 10
    assert ws1.cell(9, 3).value == "105"
    assert ws1.cell(10, 6).value == "【小计】全绒（1条）"
    assert ws1.cell(10, 9).value == "斤"
    assert ws1.cell(10, 11).value == "=SUM(K9:K9)"

    # Grand total at row 11: mixed units ("条" & "斤") -> unit cell blank
    assert ws1.cell(11, 6).value == "【总计】（共5条）"
    assert ws1.cell(11, 8).value == "=SUM(H4,H6,H8,H10)"
    assert ws1.cell(11, 9).value in (None, "")
    assert ws1.cell(11, 11).value == "=SUM(K4,K6,K8,K10)"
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
