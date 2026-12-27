import asyncio
import json
import secrets
import sqlite3
from contextlib import closing
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select, update
from sqlalchemy.orm import sessionmaker
from test_production_packaging import production_db as production_db  # noqa: PLC0414
from test_system_lifecycle import CHECK, login
from test_system_lifecycle import server as server  # noqa: PLC0414

from app import main
from app.api import system
from app.core import database
from app.core.config import settings
from app.core.seed import DEFAULT_EMPLOYEES, DEFAULT_PIECE_RATES, seed_default_users
from app.models import (
    AppSetting,
    AuditLog,
    Employee,
    OcrCall,
    PieceRate,
    Submission,
    SubmissionImage,
    User,
    WorkRecord,
)
from app.services.ocr.vision_api import VisionAPIOCRProvider
from app.services.serializers import serialize_image
from app.services.settings_service import (
    EffectiveConfig,
    SettingsService,
    sanitize_urls_in_text,
)

STATUS = "/api/system/onboarding-status"
CLEAR = "/api/system/clear-sample-data"
BACKUP = "/api/system/hot-backup"
CARD = "/api/system/access-card"


@pytest.fixture(autouse=True)
def demo(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "EMPLOYEE_DB_PATH", str(tmp_path / "missing.xls"))
    monkeypatch.setattr(settings, "OCR_API_KEY", "private-test-key")


def test_legacy_ocr_url_blocked_before_http(monkeypatch, tmp_path):
    legacy = "https://u:secretpass@api.example.com/v1?api_key=leak999"
    provider = VisionAPIOCRProvider(EffectiveConfig(ocr_api_base_url=legacy, ocr_api_key="private-test-key"))
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: pytest.fail("unexpected HTTP client"))
    with pytest.raises(ValueError) as exc:
        asyncio.run(provider.extract(tmp_path / "missing.jpg"))
    assert str(exc.value) == "OCR 接口地址包含不安全的账号密码或查询参数，请管理员在系统设置中重新保存"


def test_ocr_transport_error_is_redacted(monkeypatch, tmp_path):
    async def fail(*args, **kwargs):
        raise httpx.ConnectError("private-test-key at https://u:pass@host/v1?token=secret")

    monkeypatch.setattr(httpx.AsyncClient, "post", fail)
    image = tmp_path / "test.jpg"
    image.write_bytes(b"test")
    provider = VisionAPIOCRProvider(EffectiveConfig(ocr_api_key="private-test-key"))
    with pytest.raises(httpx.ConnectError) as exc:
        asyncio.run(provider.extract(image))
    assert str(exc.value) == "[REDACTED] at https://host/v1"


def test_legacy_ocr_failure_is_redacted():
    error = "failed https://u:secretpass@api.example.com/v1?api_key=leak999#hidden"
    image = SubmissionImage(id=1, submission_id=1, original_filename="test.jpg", sort_order=0,
                            ocr_provider="vision_api", ocr_status="failed", created_at=datetime.now(),
                            ocr_generation=1, image_rev=1, ocr_raw_json=json.dumps({"error": error}),
                            sheet_flags_json=json.dumps([{"code": "OCR_FAILED", "severity": "error",
                                                          "field": "ocr_status", "message": error}]))
    result = serialize_image(image, None)
    assert result.ocr_error == result.flags[0].message == "failed https://api.example.com/v1"


@pytest.mark.parametrize("template", ["{}", "Client error '401' for url '{}'"])
def test_approved_ocr_failure_redacts_apostrophes(server, template):
    client, _ = server
    error = template.format("https://user:pa'ss@example.com/v1?token=secret")
    clean = template.format("https://example.com/v1")
    assert sanitize_urls_in_text(error) == clean
    flags = json.dumps([{"code": "OCR_FAILED", "severity": "error", "field": "ocr_status",
                         "message": error, "meta": {"detail": [error]}}])
    with database.SessionLocal() as db:
        sub = make_submission(db)
        sub.status = "approved"
        image = SubmissionImage(orig_file_path="a", proc_file_path="b", original_filename="test.jpg",
                                ocr_status="failed", ocr_raw_json=json.dumps({"error": error}),
                                sheet_flags_json=flags)
        sub.images.append(image)
        record = WorkRecord(flags_json=flags)
        sub.records.append(record)
        db.commit()
        result = serialize_image(image, None)
        assert result.ocr_error == result.flags[0].message == clean
        assert result.flags[0].meta == {"detail": [clean]}
        sid, iid, rid = sub.id, str(image.id), str(record.id)

    response = client.get(f"/api/finance/submissions/{sid}", headers=login(client, "finance1"))
    assert response.status_code == 200
    assert "pa'ss" not in response.text and "token=secret" not in response.text
    data = response.json()
    for flag in (data["validation"]["sheet_issues"][iid][0], data["validation"]["record_issues"][rid][0],
                 data["images"][0]["flags"][0]):
        assert flag["message"] == clean
        assert flag["meta"] == {"detail": [clean]}


def test_admin_only(server):
    client, token = server
    finance = login(client, "finance1")
    for method, url in [
        ("GET", STATUS),
        ("POST", CLEAR),
        ("POST", BACKUP),
        ("GET", "/api/system/backup-status"),
        ("GET", CARD),
        ("GET", "/api/system/diagnostic-bundle"),
    ]:
        assert client.request(method, url).status_code == 401
        assert (
            client.request(
                method, url, headers={"X-Shutdown-Token": token.read_text()}
            ).status_code
            == 401
        )
        assert client.request(method, url, headers=finance).status_code == 403


def test_diagnostic_bundle(server, monkeypatch):
    client, token = server
    for attr in ("SECRET_KEY", "APP_CONFIG_ENC_KEY", "INIT_ADMIN_PASSWORD"):
        monkeypatch.setattr(settings, attr, secrets.token_urlsafe(32))
    headers = login(client, "admin")
    values = [settings.SECRET_KEY, settings.APP_CONFIG_ENC_KEY, settings.INIT_ADMIN_PASSWORD,
              settings.OCR_API_KEY, token.read_text()]
    with database.SessionLocal() as db:
        image = SubmissionImage(orig_file_path="a", proc_file_path="b", original_filename="private.png")
        db.add(Submission(submission_no="diagnostic", work_date=date.today(), images=[image],
                          uploader_id=db.scalar(select(User.id))))
        db.flush()
        for value in values:
            db.add(OcrCall(image_id=image.id, status="failed", provider="mock", model=f"prefix-{value}-suffix"))
        db.commit()
    response = client.get("/api/system/diagnostic-bundle", headers=headers)
    assert response.status_code == 200
    assert response.headers["content-disposition"].startswith('attachment; filename="worklog-diagnostic-')
    assert all(value not in response.text for value in values)
    data = response.json()
    assert data["db_counts"]["ocr_calls"] == len(data["recent_ocr_errors"]) == len(values)
    assert all(row["model"] == "prefix-[REDACTED]-suffix" for row in data["recent_ocr_errors"])
    key = next(item for item in data["effective_settings"] if item["key"] == "ocr.api_key")
    assert key["has_value"] and key["value"] == "[REDACTED]"
    assert all("diff_json" not in row for row in data["recent_audit_actions"])
    with database.SessionLocal() as db:
        assert db.scalar(select(AuditLog).where(AuditLog.action == "system.diagnostic_export"))


def test_diagnostic_structured_secrets():
    keys = ("apiKey", "encryptionKey", "fernetKey", "passwd", "pwd", "signing_key", "access-key", "sessionKey")
    payload = [{key: "private-value" for key in keys}]
    assert system._redact_diagnostic(payload, []) == [{key: "***REDACTED***" for key in keys}]


def test_diagnostic_settings_allowlist_and_legacy_credentials(server):
    client, _ = server
    headers = login(client, "admin")
    legacy = "https://user:secretpass@api.example.com/v1?token=leak123"
    with database.SessionLocal() as db:
        db.add(AppSetting(key="ocr.api_base_url", value_json=json.dumps(legacy)))
        model = (f"see {legacy}#private https://first.example/v1,https://user:pass@second.example/v1 "
                 r'SECRET_KEY=example-secret {"password":"abc\"remaining-secret"} '
                 '{"encryptionKey":"enc-secret-1"} fernetKey=fernet-secret-2 密钥sk-live-1234567890已失效')
        db.add(AppSetting(key="ocr.model", value_json=json.dumps(model)))
        db.commit()
    response = client.get("/api/system/diagnostic-bundle", headers=headers)
    assert response.status_code == 200
    assert all(value not in response.text for value in ("user:", "secretpass", "leak123", "#private"))
    items = {item["key"]: item for item in response.json()["effective_settings"]}
    assert items.keys() == {
        "ocr.provider", "ocr.api_base_url", "ocr.api_key", "ocr.model", "ocr.structured_mode",
        "ocr.timeout_seconds", "ocr.max_retries", "validation.ocr_low_confidence_threshold",
        "validation.workload_high_warning_threshold", "reconcile.max_reasonable_price",
        "reconcile.qty_tolerance", "reconcile.price_tolerance", "export.default_format", "upload.max_image_bytes",
    }
    assert items["ocr.api_base_url"]["value"] == "https://api.example.com/v1"
    assert all(value not in response.text for value in ("example-secret", "remaining-secret", "user:pass@"))
    assert items["ocr.model"]["value"] == (
        "see https://api.example.com/v1 https://first.example/v1,https://second.example/v1 "
        'SECRET_KEY=[REDACTED] {"password":"[REDACTED]"} '
        '{"encryptionKey":"[REDACTED]"} fernetKey=[REDACTED] 密钥[REDACTED]已失效'
    )
    assert items["ocr.api_key"] == {"key": "ocr.api_key", "value": "[REDACTED]", "has_value": True}


def test_production_inherited_demo_finance_is_not_ready(server, monkeypatch):
    client, _ = server
    headers = login(client, "admin")
    login(client, "finance1")
    monkeypatch.setattr(settings, "APP_ENV", "production")
    monkeypatch.setattr(settings, "SEED_DEMO", False)
    assert client.get(STATUS, headers=headers).json()["finance_account_ready"] is False


def test_production_initial_password(production_db, monkeypatch):
    password = secrets.token_urlsafe(18)
    monkeypatch.setattr(settings, "INIT_ADMIN_PASSWORD", password)
    monkeypatch.setattr(database, "SessionLocal", sessionmaker(production_db.get_bind()))
    monkeypatch.setattr(SettingsService, "_cache", {})
    seed_default_users(production_db)
    client = TestClient(main.app)
    result = client.post("/api/auth/login", json={"username": "admin", "password": password})
    headers = {"Authorization": "Bearer " + result.json()["access_token"]}
    for configured in (password, "", "different-password"):
        monkeypatch.setattr(settings, "INIT_ADMIN_PASSWORD", configured)
        assert client.get(STATUS, headers=headers).json()["initial_password_changed"] is False
    result = client.post(
        "/api/auth/change-password", headers=headers,
        json={"current_password": password, "new_password": "changed-admin-123"},
    )
    headers = {"Authorization": "Bearer " + result.json()["access_token"]}
    assert client.get(STATUS, headers=headers).json()["initial_password_changed"] is True


def test_health_reports_draining(server, monkeypatch):
    client, _ = server
    assert client.get("/api/health").json()["draining"] is False
    monkeypatch.setattr(main.app.state.system, "draining", True)
    assert client.get("/api/health").json()["draining"] is True


def import_csv(client, headers, resource, csv):
    url = f"/api/admin/master-data/{resource}/import"
    files = {"file": ("data.csv", csv.encode())}
    preview = client.post(url, headers=headers, files=files, params={"dry_run": True})
    result = client.post(
        url, headers=headers, files=files,
        params={"preview_token": preview.json()["preview_token"]},
    )
    assert result.status_code == 200, result.text
    return result.json()


def test_imported_default_rate_survives_clear(server):
    client, _ = server
    headers = login(client, "admin")
    product, process, price, _, remark = DEFAULT_PIECE_RATES[0]
    csv = f"product_key,process_type,unit_price,remark\n{product},{process},{price},\n"
    assert import_csv(client, headers, "piece-rates", csv)["updated"] == 1
    result = client.post(CLEAR, headers=headers).json()
    assert result["deleted_piece_rates"] == len(DEFAULT_PIECE_RATES) - 1
    with database.SessionLocal() as db:
        rate = db.scalars(select(PieceRate)).one()
        assert rate.remark == remark and rate.is_sample is False


def test_progress(server, monkeypatch):
    client, _ = server
    headers = login(client, "admin")

    def progress():
        response = client.get(STATUS, headers=headers)
        assert response.status_code == 200, response.text
        return response.json()

    assert progress() == {
        "initial_password_changed": False,
        "real_ocr_configured": False,
        "has_real_ocr_submission": False,
        "formal_master_data_ready": False,
        "finance_account_ready": False,
        "all_completed": False,
        "has_legacy_sample_data": True,
        "is_mock_mode": True,
        "sample_employee_count": len(DEFAULT_EMPLOYEES),
        "sample_piece_rate_count": len(DEFAULT_PIECE_RATES),
    }
    response = client.post(
        "/api/auth/change-password",
        headers=headers,
        json={
            "current_password": "admin123",
            "new_password": "changed-admin-123",
        },
    )
    headers = {"Authorization": "Bearer " + response.json()["access_token"]}
    assert progress()["initial_password_changed"]
    monkeypatch.setattr(settings, "OCR_PROVIDER", "vision_api")
    SettingsService.invalidate_cache()
    status = progress()
    assert status["real_ocr_configured"] and not status["is_mock_mode"]
    assert not status["has_real_ocr_submission"]
    for resource, csv in [
        ("employees", "emp_code,name\n99991,正式员工\n"),
        ("piece-rates", "product_key,process_type,unit_price\n正式品,main,2.30\n"),
    ]:
        assert import_csv(client, headers, resource, csv)["created"] == 1
        assert progress()["formal_master_data_ready"] is (resource == "piece-rates")

    finance = login(client, "finance1")
    assert (
        client.post(
            "/api/auth/change-password",
            headers=finance,
            json={
                "current_password": "finance123",
                "new_password": "changed-finance-123",
            },
        ).status_code
        == 200
    )
    status = progress()
    assert status["finance_account_ready"] and not status["all_completed"]
    with database.SessionLocal() as db:
        sub = make_submission(db)
        db.add(
            SubmissionImage(
                submission_id=sub.id,
                orig_file_path="a",
                proc_file_path="b",
                original_filename="a.jpg",
                ocr_status="completed",
                ocr_provider="vision_api",
            )
        )
        db.commit()
    status = progress()
    assert status["has_real_ocr_submission"] and status["all_completed"]
    with database.SessionLocal() as db:
        employee = db.scalar(select(Employee).where(Employee.emp_code == "99991"))
        employee.is_active = False
        db.commit()
        assert progress()["formal_master_data_ready"] is False
        employee.is_active = True
        db.delete(db.scalar(select(PieceRate).where(PieceRate.product_key == "正式品")))
        db.commit()
        assert progress()["formal_master_data_ready"] is False


def make_submission(db):
    uid = db.scalar(select(User.id).where(User.username == "finance1"))
    sub = Submission(submission_no="formal", uploader_id=uid, work_date=date.today())
    db.add(sub)
    db.flush()
    return sub


def test_external_default_employee_survives_clear(monkeypatch, request):
    monkeypatch.setattr("app.core.seed._load_seed_employees", lambda: [("400", "员工400", "毛条车间")])
    client, _ = request.getfixturevalue("server")
    headers = login(client, "admin")
    database.ensure_schema_columns(main.engine)
    assert client.get(STATUS, headers=headers).json()["sample_employee_count"] == 0
    assert client.post(CLEAR, headers=headers).json()["deleted_employees"] == 0
    with database.SessionLocal() as db:
        assert db.scalar(select(AuditLog.id).where(AuditLog.action == "master.employee.import")) is None
        employee = db.scalars(select(Employee)).one()
        assert employee.emp_code == "400" and not employee.is_sample


def upgrade_legacy_samples():
    with main.engine.begin() as conn:
        conn.exec_driver_sql("ALTER TABLE employees DROP COLUMN is_sample")
        conn.exec_driver_sql("ALTER TABLE piece_rates DROP COLUMN is_sample")
    database.ensure_schema_columns(main.engine)


@pytest.mark.parametrize(
    "mixed, disable, remove_file",
    [(True, False, True), (True, True, True), (False, False, False),
     pytest.param(False, False, True, id="subset-only-file-removed")],
)
def test_legacy_external_roster_survives_clear(tmp_path, monkeypatch, request, mixed, disable, remove_file):
    path = tmp_path / "employees.csv"
    path.write_text(
        "emp_code,name,workshop\n400,员工400,毛条车间\n" + ("900,张三,毛条车间\n" if mixed else ""),
        encoding="utf-8",
    )
    monkeypatch.setattr(settings, "EMPLOYEE_DB_PATH", str(path))
    client, _ = request.getfixturevalue("server")
    if disable:
        with database.SessionLocal() as db:
            employee = db.scalar(select(Employee).where(Employee.emp_code == "900"))
            employee_id, updated_at = employee.id, employee.updated_at
        response = client.delete(f"/api/admin/master-data/employees/{employee_id}", headers=login(client, "admin"))
        assert response.json()["action"] == "disabled"
        with database.SessionLocal() as db:
            employee = db.get(Employee, employee_id)
            assert not employee.is_active and employee.updated_at > updated_at
            assert db.scalar(select(AuditLog.id).where(AuditLog.action == "master.employee.disable"))
    if remove_file:
        path.unlink()  # Only the startup roster remains as evidence.
    upgrade_legacy_samples()
    with database.SessionLocal() as db:
        assert db.scalar(select(AuditLog.id).where(AuditLog.action == "master.employee.import")) is None
        assert {e.emp_code: e.is_sample for e in db.scalars(select(Employee))} == (
            {"400": False, "900": False} if mixed else {"400": False}
        )
    result = client.post(CLEAR, headers=login(client, "admin")).json()
    assert result["deleted_employees"] == 0
    assert result["deleted_piece_rates"] == len(DEFAULT_PIECE_RATES)


def test_legacy_external_roster_edited_to_match_defaults_survives_clear(tmp_path, monkeypatch, request):
    path = tmp_path / "employees.csv"
    path.write_text(
        "emp_code,name,workshop\n" + "".join(
            f"{'900' if code == '545' else code},{name},{workshop}\n"
            for code, name, workshop in DEFAULT_EMPLOYEES
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(settings, "EMPLOYEE_DB_PATH", str(path))
    client, _ = request.getfixturevalue("server")
    headers = login(client, "admin")
    with database.SessionLocal() as db:
        employee_id = db.scalar(select(Employee.id).where(Employee.emp_code == "900"))
    response = client.patch(
        f"/api/admin/master-data/employees/{employee_id}", headers=headers, json={"emp_code": "545"},
    )
    assert response.status_code == 200, response.text
    path.unlink()
    upgrade_legacy_samples()
    with database.SessionLocal() as db:
        assert {e.emp_code: e.is_sample for e in db.scalars(select(Employee))} == {
            code: False for code, *_ in DEFAULT_EMPLOYEES
        }
    assert client.post(CLEAR, headers=headers).json()["deleted_employees"] == 0


def test_legacy_external_roster_survives_hard_delete(tmp_path, monkeypatch, request):
    path = tmp_path / "employees.csv"
    path.write_text(
        "emp_code,name,workshop\n" + "".join(",".join(row) + "\n" for row in DEFAULT_EMPLOYEES)
        + "900,张三,毛条车间\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(settings, "EMPLOYEE_DB_PATH", str(path))
    client, _ = request.getfixturevalue("server")
    headers = login(client, "admin")
    with database.SessionLocal() as db:
        employee_id = db.scalar(select(Employee.id).where(Employee.emp_code == "900"))
    deleted = client.delete(f"/api/admin/master-data/employees/{employee_id}?hard=true", headers=headers)
    assert deleted.json()["action"] == "deleted"
    path.unlink()
    upgrade_legacy_samples()
    with database.SessionLocal() as db:
        assert db.scalar(select(AuditLog.id).where(AuditLog.action == "master.employee.delete"))
        assert {e.emp_code: e.is_sample for e in db.scalars(select(Employee))} == {
            code: False for code, *_ in DEFAULT_EMPLOYEES
        }
    assert client.post(CLEAR, headers=headers).json()["deleted_employees"] == 0


def test_legacy_external_subset_survives_unrelated_employee_delete(tmp_path, monkeypatch, request):
    roster = DEFAULT_EMPLOYEES[:-1]
    path = tmp_path / "employees.csv"
    path.write_text(
        "emp_code,name,workshop\n" + "".join(",".join(row) + "\n" for row in roster),
        encoding="utf-8",
    )
    monkeypatch.setattr(settings, "EMPLOYEE_DB_PATH", str(path))
    client, _ = request.getfixturevalue("server")
    headers = login(client, "admin")
    employees = "/api/admin/master-data/employees"
    created = client.post(employees, headers=headers, json={"emp_code": "901", "name": "员工901"})
    assert created.status_code == 201, created.text
    deleted = client.delete(f"{employees}/{created.json()['id']}?hard=true", headers=headers)
    assert deleted.json()["action"] == "deleted"

    path.unlink()
    upgrade_legacy_samples()
    with database.SessionLocal() as db:
        assert db.scalar(select(AuditLog.id).where(AuditLog.action == "master.employee.delete"))
        assert {e.emp_code: e.is_sample for e in db.scalars(select(Employee))} == {
            code: False for code, *_ in roster
        }
    assert client.post(CLEAR, headers=headers).json()["deleted_employees"] == 0


@pytest.mark.parametrize("model, route", [(Employee, "employees"), (PieceRate, "piece-rates")])
def test_disabled_samples_survive_upgrade(server, model, route):
    client, _ = server
    headers = login(client, "admin")
    with database.SessionLocal() as db:
        row_id = db.scalar(select(model.id).where(model.is_sample))
    response = client.delete(f"/api/admin/master-data/{route}/{row_id}", headers=headers)
    assert response.json()["action"] == "disabled"
    with database.SessionLocal() as db:
        assert not db.get(model, row_id).is_sample
    upgrade_legacy_samples()
    with database.SessionLocal() as db:
        assert not db.get(model, row_id).is_sample


def test_legacy_samples_remain_samples_after_import(server):
    client, _ = server
    headers = login(client, "admin")
    upgrade_legacy_samples()
    with database.SessionLocal() as db:
        for model in (Employee, PieceRate):
            assert set(db.scalars(select(model.is_sample))) == {True}
    import_csv(client, headers, "piece-rates", "product_key,process_type,unit_price\n正式品,main,2.30\n")
    import_csv(client, headers, "employees", "emp_code,name\n99991,正式员工\n")
    assert client.get(STATUS, headers=headers).json()["formal_master_data_ready"]
    with database.SessionLocal() as db:
        db.execute(update(Employee).where(Employee.emp_code == "99991").values(is_active=False))
        db.commit()
    status = client.get(STATUS, headers=headers).json()
    assert status["sample_employee_count"] == len(DEFAULT_EMPLOYEES)
    assert status["sample_piece_rate_count"] == len(DEFAULT_PIECE_RATES)
    assert not status["formal_master_data_ready"]


def test_legacy_samples_after_historical_import(server):
    client, _ = server
    headers = login(client, "admin")
    code, name, _ = DEFAULT_EMPLOYEES[0]
    result = import_csv(
        client, headers, "employees",
        f"emp_code,name,is_active\n99991,正式员工,0\n{code},{name},0\n",
    )
    assert result["created"] == result["updated"] == 1
    import_csv(client, headers, "piece-rates", "product_key,process_type,unit_price\n正式品,main,2.30\n")
    upgrade_legacy_samples()
    preserved = {code for code, *_ in DEFAULT_EMPLOYEES} | {"99991"}
    with database.SessionLocal() as db:
        assert set(db.scalars(select(Employee.emp_code).where(~Employee.is_sample))) == preserved
        assert db.scalar(select(PieceRate).where(~PieceRate.is_sample)).product_key == "正式品"
    status = client.get(STATUS, headers=headers).json()
    assert status["sample_employee_count"] == 0
    assert status["formal_master_data_ready"] is True
    assert client.post(CLEAR, headers=headers).json()["deleted_employees"] == 0
    with database.SessionLocal() as db:
        assert set(db.scalars(select(Employee.emp_code))) == preserved


@pytest.mark.parametrize("normalized, raw", [("撕片", None), (None, "52克/2码 净毛34克 车3道")])
def test_clear_preserves_bottom_process_rate_from_image(server, normalized, raw):
    client, _ = server
    headers = login(client, "admin")
    with database.SessionLocal() as db:
        image = SubmissionImage(
            submission_id=make_submission(db).id, normalized_product=normalized, product_name_raw=raw,
            orig_file_path="a", proc_file_path="b", original_filename="a.jpg",
            ocr_status="completed", ocr_provider="vision_api",
        )
        db.add(image)
        db.flush()
        db.add(WorkRecord(
            submission_id=image.submission_id, image_id=image.id, staff_code="99991",
            process_type="chemao", product_spec="车毛",
        ))
        db.commit()
    result = client.post(CLEAR, headers=headers).json()
    assert result["skipped_referenced"] == 1
    assert result["deleted_piece_rates"] == len(DEFAULT_PIECE_RATES) - 1
    with database.SessionLocal() as db:
        rate = db.scalars(select(PieceRate)).one()
        assert (rate.product_key, rate.process_type) == ("撕片", "chemao")


@pytest.mark.parametrize("staff_code, label", [("400车", ""), ("", "400车")])
def test_clear_preserves_parsed_employee_and_process(server, staff_code, label):
    client, _ = server
    headers = login(client, "admin")
    with database.SessionLocal() as db:
        image = SubmissionImage(
            submission_id=make_submission(db).id, normalized_product="撕片",
            orig_file_path="a", proc_file_path="b", original_filename="a.jpg",
            ocr_status="completed", ocr_provider="vision_api",
        )
        db.add(image)
        db.flush()
        db.add(WorkRecord(
            submission_id=image.submission_id, image_id=image.id, staff_code=staff_code,
            emp_label_raw=label, process_type="main", product_spec="撕片",
        ))
        db.commit()
    assert client.post(CLEAR, headers=headers).json() == {
        "deleted_employees": len(DEFAULT_EMPLOYEES) - 1,
        "deleted_piece_rates": len(DEFAULT_PIECE_RATES) - 2,
        "skipped_referenced": 3,
    }
    with database.SessionLocal() as db:
        assert db.scalars(select(Employee.emp_code)).one() == "400"
        assert set(db.execute(select(PieceRate.product_key, PieceRate.process_type))) == {
            ("撕片", "main"), ("撕片", "chemao"),
        }


def test_clear_only_unreferenced_samples(server):
    client, _ = server
    headers = login(client, "admin")
    with database.SessionLocal() as db:
        product, process, price, *_ = DEFAULT_PIECE_RATES[1]
        db.add(WorkRecord(
            submission_id=make_submission(db).id, staff_code="400",
            product_spec=product, process_type=process,
        ))
        employee_id = db.scalar(select(Employee.id).where(Employee.emp_code == "401"))
        db.scalar(select(PieceRate).order_by(PieceRate.id)).unit_price = 99
        db.add(
            PieceRate(
                product_key="自建示例", process_type="main", unit_price=2, remark="示例"
            )
        )
        db.commit()
    response = client.patch(
        f"/api/admin/master-data/employees/{employee_id}", headers=headers, json={"name": "正式员工"},
    )
    assert response.status_code == 200, response.text
    upgrade_legacy_samples()
    assert client.post(CLEAR, headers=headers).json() == {
        "deleted_employees": 0,
        "deleted_piece_rates": len(DEFAULT_PIECE_RATES) - 2,
        "skipped_referenced": 1,
    }
    with database.SessionLocal() as db:
        assert set(db.scalars(select(Employee.emp_code))) == {code for code, *_ in DEFAULT_EMPLOYEES}
        assert set(db.scalars(select(PieceRate.unit_price))) == {99, 2, price}
        assert db.scalar(
            select(AuditLog).where(AuditLog.action == "system.clear_sample_data")
        )
    status = client.get(STATUS, headers=headers).json()
    assert (
        status["sample_employee_count"] == 0 and status["sample_piece_rate_count"] == 1
    )


def test_admin_stats_and_shutdown_share_business_date_counts(server):
    client, _ = server
    headers = login(client, "admin")
    today = date.today()
    yesterday = today - timedelta(days=1)
    stamp = datetime.now(UTC)
    with database.SessionLocal() as db:
        draft = make_submission(db)
        draft.remark = "草稿内容不可见"
        for no, state, day in [("pending", "pending_review", today), ("old", "pending_review", yesterday),
                               ("approved", "approved", yesterday)]:
            db.add(Submission(submission_no=no, uploader_id=draft.uploader_id, work_date=day, status=state))
        stale = Submission(submission_no="stale", uploader_id=draft.uploader_id, work_date=today,
                           status="approved", export_stale=True, reviewed_at=stamp)
        db.add(stale)
        db.flush()
        db.add(AuditLog(action="export.submission", resource_type="submission", resource_id=str(stale.id),
                        created_at=stamp + timedelta(microseconds=1)))
        db.commit()
    expected = {"today_drafts": 1, "today_pending": 1, "today_unexported": 1}
    for path in (CHECK, "/api/admin/stats"):
        response = client.get(path, headers=headers)
        assert response.status_code == 200 and "草稿内容不可见" not in response.text
        assert {key: response.json()[key] for key in expected} == expected
    stats = client.get("/api/admin/stats", headers=headers).json()
    assert stats["pending_review"] == stats["export_due_count"] == 2
    assert stats["reexport_due_count"] == 1


def test_backup_and_shutdown_check(server, tmp_path):
    client, _ = server
    headers = login(client, "admin")
    before = client.get(CHECK, headers=headers).json()
    assert before["last_backup_at"] is before["days_since_last_backup"] is None
    assert before["is_localhost_request"]
    result = client.post(BACKUP, headers=headers).json()
    path = Path(result["backup_dir"]) / result["filename"]
    assert path.parent == tmp_path / "backups" and path.name.startswith("worklog-hot-")
    assert path.stat().st_size == result["size_bytes"] > 0
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert db.execute(
            "SELECT username FROM users WHERE role='admin'"
        ).fetchone() == ("admin",)
    with database.SessionLocal() as db:
        assert db.scalar(select(AuditLog).where(AuditLog.action == "system.hot_backup"))
    remote = TestClient(main.app, client=("192.168.1.10", 12345))
    after = remote.get(CHECK, headers=headers).json()
    assert not after["is_localhost_request"]
    assert after["last_backup_at"] == result["created_at"]
    assert after["days_since_last_backup"] == 0


def test_failed_integrity_check_publishes_nothing(server, monkeypatch, tmp_path):
    client, _ = server
    headers = login(client, "admin")
    connect = sqlite3.connect

    class FailedCheck(sqlite3.Connection):
        def execute(self, sql):
            assert sql == "PRAGMA integrity_check"
            return super().execute("SELECT 'corrupt'")

    monkeypatch.setattr(
        system.sqlite3, "connect", lambda path: connect(path, factory=FailedCheck)
    )
    response = client.post(BACKUP, headers=headers)
    assert response.status_code == 500 and "完整性" in response.text
    assert not list((tmp_path / "backups").iterdir())
    assert client.get("/api/system/backup-status", headers=headers).json()["due"] is True


def test_access_card(server, monkeypatch):
    client, token = server
    headers = login(client, "admin")
    monkeypatch.setattr(system.socket, "gethostname", lambda: "office")
    monkeypatch.setattr(system.socket, "gethostbyname", lambda _: "192.168.1.20")

    def offline(*args):
        raise OSError

    monkeypatch.setattr(system.socket, "socket", offline)
    response = client.get("http://localhost:8765" + CARD, headers=headers)
    card = response.json()
    assert card["lan_url"] == "http://192.168.1.20:8765"
    assert card["hostname_url"] == "http://office:8765"
    assert card["local_url"] == "http://127.0.0.1:8765"
    assert card["is_mock_mode"] and card["ocr_provider"] == "mock"
    assert card["lan_url"] in card["copy_text"] and "财务" in card["copy_text"]
    for secret in ("admin123", "finance123", settings.OCR_API_KEY, token.read_text()):
        assert secret not in response.text
