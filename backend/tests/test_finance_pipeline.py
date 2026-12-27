import io
import json
from decimal import Decimal
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.core import database
from app.core.config import settings
from app.core.database import Base, get_db
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import Employee, SubmissionImage, WorkRecord
from app.services import ocr_pipeline
from app.services.ocr.schema import parse_raw_sheet_extraction


def _make_jpeg_bytes(
    width: int = 1200,
    height: int = 900,
    *,
    exif_orientation: int | None = None,
) -> bytes:
    img = Image.new("RGB", (width, height), color=(255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.rectangle([40, 40, 220, 160], fill=(220, 30, 30))
    buf = io.BytesIO()
    if exif_orientation is not None:
        exif = img.getexif()
        exif[274] = exif_orientation
        img.save(buf, format="JPEG", exif=exif)
    else:
        img.save(buf, format="JPEG")
    return buf.getvalue()


def _setup_test_env(tmp_path: Path, monkeypatch):
    db_file = tmp_path / "test_pipeline.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)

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
    Base.metadata.create_all(bind=test_engine)

    with TestingSession() as db:
        seed_default_users(db)
        seed_default_master_data(db)

    def override_get_db():
        db = TestingSession()
        try:
            yield db
        finally:
            db.close()

    monkeypatch.setattr(database, "SessionLocal", TestingSession)
    monkeypatch.setattr(settings, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(settings, "OCR_PROVIDER", "mock")
    app.dependency_overrides[get_db] = override_get_db

    return TestingSession, upload_dir, test_engine


def _login_finance(client: TestClient) -> dict[str, str]:
    resp = client.post(
        "/api/auth/login",
        json={"username": "finance1", "password": "finance123"},
    )
    assert resp.status_code == 200, resp.text
    token = resp.json()["access_token"]
    return {"Authorization": f"Bearer {token}"}


def _teardown(test_engine):
    app.dependency_overrides.clear()
    test_engine.dispose()


def test_active_employee_lookup(tmp_path: Path, monkeypatch):
    TestingSession, _, test_engine = _setup_test_env(tmp_path, monkeypatch)
    try:
        with TestingSession() as db:
            db.query(Employee).delete()
            db.add_all([
                Employee(emp_code="E03", name="李四", workshop="二车间"),
                Employee(emp_code="E02", name="王五", is_active=False),
                Employee(emp_code="E01", name="张三", workshop="一车间"),
            ])
            db.commit()

        with TestClient(app) as client:
            url = "/api/finance/employees/lookup"
            assert client.get(url).status_code == 401
            resp = client.get(url, headers=_login_finance(client))
            assert resp.status_code == 200, resp.text
            assert resp.json() == [
                {"emp_code": "E01", "name": "张三", "workshop": "一车间"},
                {"emp_code": "E03", "name": "李四", "workshop": "二车间"},
            ]
            admin = client.post("/api/auth/login", json={"username": "admin", "password": "admin123"})
            headers = {"Authorization": f"Bearer {admin.json()['access_token']}"}
            assert client.get(url, headers=headers).json() == resp.json()
    finally:
        _teardown(test_engine)


def test_upload_exif_image_async_ocr_and_variants(tmp_path: Path, monkeypatch):
    _, upload_dir, test_engine = _setup_test_env(tmp_path, monkeypatch)
    try:
        with TestClient(app) as client:
            headers = _login_finance(client)
            create_resp = client.post(
                "/api/finance/submissions",
                json={"work_date": "2026-12-19", "remark": "pipeline test"},
                headers=headers,
            )
            assert create_resp.status_code == 201
            sub_id = create_resp.json()["id"]

            raw_bytes = _make_jpeg_bytes(1200, 900, exif_orientation=6)
            upload_resp = client.post(
                f"/api/finance/submissions/{sub_id}/images",
                files=[("files", ("sample_0018730.jpg", raw_bytes, "image/jpeg"))],
                headers=headers,
            )
            assert upload_resp.status_code == 200, upload_resp.text
            upload_data = upload_resp.json()
            assert len(upload_data["images"]) == 1
            img_info = upload_data["images"][0]
            image_id = img_info["id"]
            assert img_info["ocr_status"] == "pending"

            # BackgroundTasks finished synchronously in TestClient; GET reflects completed state
            detail_resp = client.get(f"/api/finance/submissions/{sub_id}", headers=headers)
            assert detail_resp.status_code == 200
            detail = detail_resp.json()
            img = detail["images"][0]
            assert img["ocr_status"] == "completed"
            assert img["sheet_no"] == "0018730"
            assert img["triage_status"] == "yellow"
            assert any(f["code"] == "CROSS_PROCESS_DIFF" for f in img["flags"])
            assert img["preprocess_meta"]["exif_orientation"] == 6
            assert img["preprocess_meta"]["proc_width"] == 900
            assert img["preprocess_meta"]["proc_height"] == 1200
            assert img["process_totals"]["chemao_sum"] == 1048.0
            assert img["process_totals"]["chengmao_sum"] == 1047.0

            rec_503 = next(r for r in detail["records"] if r["staff_code"] == "503")
            assert rec_503["is_altered"] is True
            assert rec_503["amount"] == float(
                (Decimal(str(rec_503["quantity"])) * Decimal(str(rec_503["unit_price"]))).quantize(
                    Decimal("0.01")
                )
            )
            assert len(rec_503["daily_cells"]) == 2
            assert any(f["code"] == "ALTERED_HANDWRITING" for f in rec_503["flags"])

            # Variant=proc returns upright JPEG; variant=orig returns exact original bytes
            proc_resp = client.get(f"/api/files/images/{image_id}?variant=proc", headers=headers)
            assert proc_resp.status_code == 200
            with Image.open(io.BytesIO(proc_resp.content)) as proc_img:
                assert proc_img.size == (900, 1200)
                assert proc_img.getexif().get(274) is None

            orig_resp = client.get(f"/api/files/images/{image_id}?variant=orig", headers=headers)
            assert orig_resp.status_code == 200
            assert orig_resp.content == raw_bytes

            # Deleting image removes both orig and proc files on disk
            orig_files = list(upload_dir.rglob("*_orig.jpg"))
            proc_files = list(upload_dir.rglob("*_proc.jpg"))
            assert len(orig_files) == 1
            assert len(proc_files) == 1

            del_resp = client.delete(
                f"/api/finance/submissions/{sub_id}/images/{image_id}",
                params={"version": detail["version"]},
                headers=headers,
            )
            assert del_resp.status_code == 200
            assert list(upload_dir.rglob("*_orig.jpg")) == []
            assert list(upload_dir.rglob("*_proc.jpg")) == []
    finally:
        _teardown(test_engine)


def test_corrupt_upload_rejected_and_cleaned_up(tmp_path: Path, monkeypatch):
    _, upload_dir, test_engine = _setup_test_env(tmp_path, monkeypatch)
    try:
        with TestClient(app) as client:
            headers = _login_finance(client)
            sub_id = client.post("/api/finance/submissions", json={}, headers=headers).json()["id"]

            resp = client.post(
                f"/api/finance/submissions/{sub_id}/images",
                files=[("files", ("bad.jpg", b"not-a-real-image", "image/jpeg"))],
                headers=headers,
            )
            assert resp.status_code == 400
            assert list(upload_dir.rglob("*_orig*")) == []
            assert list(upload_dir.rglob("*_proc*")) == []
    finally:
        _teardown(test_engine)


def test_green_sheet_option_a_auto_verified(tmp_path: Path, monkeypatch):
    _, _, test_engine = _setup_test_env(tmp_path, monkeypatch)
    try:
        with TestClient(app) as client:
            headers = _login_finance(client)
            sub_id = client.post("/api/finance/submissions", json={}, headers=headers).json()["id"]

            img_bytes = _make_jpeg_bytes(1000, 1400)
            resp = client.post(
                f"/api/finance/submissions/{sub_id}/images",
                files=[("files", ("green_sheet.jpg", img_bytes, "image/jpeg"))],
                headers=headers,
            )
            assert resp.status_code == 200

            detail = client.get(f"/api/finance/submissions/{sub_id}", headers=headers).json()
            assert detail["images"][0]["triage_status"] == "green"
            assert len(detail["records"]) == 4
            assert all(r["is_verified"] is True for r in detail["records"])
            assert detail["validation"]["can_submit"] is True
            assert detail["validation"]["error_count"] == 0
            assert detail["validation"]["unresolved_warning_count"] == 0
    finally:
        _teardown(test_engine)


def test_orientation_self_healing_retries_once(tmp_path: Path, monkeypatch):
    _, _, test_engine = _setup_test_env(tmp_path, monkeypatch)
    try:
        calls: list[int] = []

        class RotatingMockProvider:
            name = "rotating_mock"

            async def extract(self, image_path: Path, vocab_terms=None):
                calls.append(len(calls) + 1)
                with Image.open(image_path) as im:
                    w, h = im.size
                if len(calls) == 1:
                    assert (w, h) == (1200, 900)
                    payload = {
                        "image_orientation_deg": 90,
                        "sheet_no_raw": "No 0018999",
                        "rows": [],
                    }
                else:
                    assert (w, h) == (900, 1200)
                    payload = {
                        "image_orientation_deg": 90,  # Must NOT retry a second time!
                        "sheet_no_raw": "No 0018999",
                        "header": {
                            "price_field_text_raw": "52克/2码 净毛34克 车3道",
                            "upper_grand_total": {"raw_text": "100", "value": 100},
                        },
                        "red_ink_candidates": [
                            {"text_raw": "2.30", "numeric_value": 2.30, "zone": "header_or_title"}
                        ],
                        "rows": [
                            {
                                "row_seq": 1,
                                "section": "upper_main",
                                "emp_label_raw": "506",
                                "daily_cells": [{"col_index": 1, "raw_text": "100", "value": 100}],
                                "row_total": {"raw_text": "100", "value": 100},
                            }
                        ],
                    }
                return parse_raw_sheet_extraction(payload), {
                    "provider": self.name,
                    "prompt_version": "skills-v1-test",
                }

        monkeypatch.setattr(ocr_pipeline, "get_ocr_provider", lambda: RotatingMockProvider())

        with TestClient(app) as client:
            headers = _login_finance(client)
            sub_id = client.post("/api/finance/submissions", json={}, headers=headers).json()["id"]
            resp = client.post(
                f"/api/finance/submissions/{sub_id}/images",
                files=[("files", ("rotated_no_exif.jpg", _make_jpeg_bytes(1200, 900), "image/jpeg"))],
                headers=headers,
            )
            assert resp.status_code == 200
            detail = client.get(f"/api/finance/submissions/{sub_id}", headers=headers).json()

            assert len(calls) == 2
            img = detail["images"][0]
            assert img["ocr_status"] == "completed"
            assert img["preprocess_meta"]["applied_extra_rotate_cw"] == 90
            assert img["preprocess_meta"]["proc_width"] == 900
            assert img["preprocess_meta"]["proc_height"] == 1200
            assert len(detail["records"]) == 1
            assert detail["records"][0]["staff_code"] == "506"
    finally:
        _teardown(test_engine)


def test_put_edit_flag_resolution_decimal_recalc_and_submit_gates(tmp_path: Path, monkeypatch):
    TestingSession, _, test_engine = _setup_test_env(tmp_path, monkeypatch)
    try:
        with TestClient(app) as client:
            headers = _login_finance(client)
            sub = client.post("/api/finance/submissions", json={}, headers=headers).json()
            sub_id = sub["id"]
            submit_url = f"/api/finance/submissions/{sub_id}/submit"

            # Submit with no images -> blocked
            blocked = client.post(submit_url, json={"version": sub["version"]}, headers=headers)
            assert blocked.status_code == 400
            assert any(e["code"] == "NO_IMAGES" for e in blocked.json()["validation"]["batch_errors"])

            client.post(
                f"/api/finance/submissions/{sub_id}/images",
                files=[("files", ("sample_0018730.jpg", _make_jpeg_bytes(1000, 1200), "image/jpeg"))],
                headers=headers,
            )
            detail = client.get(f"/api/finance/submissions/{sub_id}", headers=headers).json()
            image_id = detail["images"][0]["id"]

            # Simulate OCR_IN_PROGRESS blocking submit
            with TestingSession() as db:
                db_img = db.get(SubmissionImage, image_id)
                db_img.ocr_status = "processing"
                db.commit()
            blocked_ocr = client.post(submit_url, json={"version": detail["version"]}, headers=headers)
            assert blocked_ocr.status_code == 400
            assert any(
                e["code"] == "OCR_IN_PROGRESS" for e in blocked_ocr.json()["validation"]["batch_errors"]
            )
            with TestingSession() as db:
                db_img = db.get(SubmissionImage, image_id)
                db_img.ocr_status = "completed"
                db.commit()

            # Clear sheet_no -> red error blocks submit
            bad_put = client.put(
                f"/api/finance/submissions/{sub_id}",
                json={
                    "version": detail["version"],
                    "images": [
                        {
                            "id": image_id,
                            "sheet_no": "",
                            "normalized_product": detail["images"][0]["normalized_product"],
                            "main_unit_price": detail["images"][0]["main_unit_price"],
                            "resolved_sheet_flags": [],
                        }
                    ],
                    "records": [],
                    "deleted_record_ids": [r["id"] for r in detail["records"]],
                },
                headers=headers,
            )
            assert bad_put.status_code == 200
            # Re-fetch original records after reprocess so we have full rows to edit
            reproc = client.post(
                f"/api/finance/submissions/{sub_id}/images/{image_id}/reprocess",
                json={"version": bad_put.json()["version"]},
                headers=headers,
            )
            assert reproc.status_code == 200
            refreshed = client.get(f"/api/finance/submissions/{sub_id}", headers=headers).json()
            assert len(refreshed["records"]) == 10

            # Test missing sheet_no blocks submit
            no_sheet = client.put(
                f"/api/finance/submissions/{sub_id}",
                json={
                    "version": refreshed["version"],
                    "images": [
                        {
                            "id": image_id,
                            "sheet_no": "",
                            "normalized_product": refreshed["images"][0]["normalized_product"],
                            "main_unit_price": refreshed["images"][0]["main_unit_price"],
                            "resolved_sheet_flags": [],
                        }
                    ],
                    "records": [
                        {
                            "id": r["id"],
                            "image_id": r["image_id"],
                            "row_index": r["row_index"],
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
                            "is_verified": True,
                            "is_altered": r["is_altered"],
                            "resolved_flags": [],
                            "daily_cells": r["daily_cells"],
                        }
                        for r in refreshed["records"]
                    ],
                },
                headers=headers,
            )
            assert no_sheet.status_code == 200
            blocked_sheet_no = client.post(
                submit_url, json={"version": no_sheet.json()["version"]}, headers=headers
            )
            assert blocked_sheet_no.status_code == 400
            assert blocked_sheet_no.json()["validation"]["can_submit"] is False

            # Restore sheet_no, resolve CROSS_PROCESS_DIFF, edit record 503 quantity 206 -> 200
            records_payload = []
            for r in no_sheet.json()["records"]:
                qty = 200.0 if r["staff_code"] == "503" else r["quantity"]
                resolved = ["ALTERED_HANDWRITING"] if r["staff_code"] == "503" else []
                records_payload.append(
                    {
                        "id": r["id"],
                        "image_id": r["image_id"],
                        "row_index": r["row_index"],
                        "section": r["section"],
                        "block_index": r["block_index"],
                        "emp_label_raw": r["emp_label_raw"],
                        "staff_code": r["staff_code"],
                        "staff_name": "" if r["staff_code"] == "503" else r["staff_name"],
                        "workshop": "" if r["staff_code"] == "503" else r["workshop"],
                        "process_type": r["process_type"],
                        "product_spec": r["product_spec"],
                        "quantity": qty,
                        "quantity_source": r["quantity_source"],
                        "unit": r["unit"],
                        "unit_price": 2.125 if r["staff_code"] == "503" else r["unit_price"],
                        "note": "核对修改" if r["staff_code"] == "503" else r["note"],
                        "is_verified": True,
                        "is_altered": r["is_altered"],
                        "resolved_flags": resolved,
                        "daily_cells": r["daily_cells"],
                    }
                )

            put_resp = client.put(
                f"/api/finance/submissions/{sub_id}",
                json={
                    "version": no_sheet.json()["version"],
                    "remark": "已人工复核",
                    "images": [
                        {
                            "id": image_id,
                            "sheet_no": "0018730",
                            "normalized_product": refreshed["images"][0]["normalized_product"],
                            "main_unit_price": refreshed["images"][0]["main_unit_price"],
                            "resolved_sheet_flags": ["CROSS_PROCESS_DIFF"],
                        }
                    ],
                    "records": records_payload,
                },
                headers=headers,
            )
            assert put_resp.status_code == 200, put_resp.text
            updated = put_resp.json()
            assert updated["remark"] == "已人工复核"

            cross_flag = next(
                f for f in updated["images"][0]["flags"] if f["code"] == "CROSS_PROCESS_DIFF"
            )
            assert cross_flag["resolved"] is True

            rec_503 = next(r for r in updated["records"] if r["staff_code"] == "503")
            assert rec_503["is_manually_edited"] is True
            assert rec_503["ocr_snapshot"]["quantity"] == 206.0
            assert rec_503["staff_name"] != ""  # auto-filled from active roster!
            assert rec_503["amount"] == 425.0  # 200 * 2.125 = 425.00
            alt_flag = next(f for f in rec_503["flags"] if f["code"] == "ALTERED_HANDWRITING")
            assert alt_flag["resolved"] is True

            submit_resp = client.post(submit_url, json={"version": updated["version"]}, headers=headers)
            assert submit_resp.status_code == 200
            assert submit_resp.json()["status"] == "pending_review"
    finally:
        _teardown(test_engine)


def test_pipeline_failure_sets_failed_red_and_error_json(tmp_path: Path, monkeypatch):
    TestingSession, _, test_engine = _setup_test_env(tmp_path, monkeypatch)
    try:

        class BoomProvider:
            name = "boom"

            async def extract(self, image_path: Path, vocab_terms=None):
                raise RuntimeError("VLM timeout")

        monkeypatch.setattr(ocr_pipeline, "get_ocr_provider", lambda: BoomProvider())

        with TestClient(app) as client:
            headers = _login_finance(client)
            sub_id = client.post("/api/finance/submissions", json={}, headers=headers).json()["id"]
            client.post(
                f"/api/finance/submissions/{sub_id}/images",
                files=[("files", ("boom.jpg", _make_jpeg_bytes(900, 900), "image/jpeg"))],
                headers=headers,
            )
            detail = client.get(f"/api/finance/submissions/{sub_id}", headers=headers).json()
            img = detail["images"][0]
            assert img["ocr_status"] == "failed"
            assert img["triage_status"] == "red"
            assert img["ocr_error"] == "VLM timeout"
            assert detail["validation"]["can_submit"] is False

            with TestingSession() as db:
                db_img = db.get(SubmissionImage, img["id"])
                assert json.loads(db_img.ocr_raw_json)["error"] == "VLM timeout"
                assert db.scalars(select(WorkRecord).where(WorkRecord.image_id == img["id"])).all() == []
    finally:
        _teardown(test_engine)
