import io
import json
from datetime import date
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import Submission, SubmissionImage, User, WorkRecord
from app.services import ocr_pipeline
from app.services.ocr.mock import MockOCRProvider
from app.services.ocr_recovery import recover_stuck_ocr_images
from app.services.settings_service import SettingsService


def _make_png_bytes(width: int = 1200, height: int = 1600) -> bytes:
    img = Image.new("RGB", (width, height), color=(240, 240, 240))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture()
def test_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    SettingsService.invalidate_cache()
    db_file = tmp_path / "test_files_recovery.db"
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
            yield client, TestingSession, upload_dir
    finally:
        app.dependency_overrides.clear()
        SettingsService.invalidate_cache()
        test_engine.dispose()


def _login(client: TestClient, username: str, password: str) -> dict[str, str]:
    resp = client.post("/api/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def test_thumbnail_generation_caching_and_ownership(test_env):
    client, _, upload_dir = test_env
    admin_h = _login(client, "admin", "admin123")
    f1_h = _login(client, "finance1", "finance123")
    f2_h = _login(client, "finance2", "finance123")

    sub = client.post(
        "/api/finance/submissions",
        json={"work_date": "2026-12-19"},
        headers=f1_h,
    ).json()
    up = client.post(
        f"/api/finance/submissions/{sub['id']}/images",
        files=[("files", ("sample_0018537.png", _make_png_bytes(1200, 1600), "image/png"))],
        headers=f1_h,
    )
    assert up.status_code == 200, up.text
    image_id = up.json()["images"][0]["id"]

    # Another finance user cannot access thumbnail (403)
    assert (
        client.get(f"/api/files/images/{image_id}?variant=thumb", headers=f2_h).status_code == 403
    )

    # Owner gets JPEG thumbnail <= 480px with Cache-Control header
    thumb_resp = client.get(f"/api/files/images/{image_id}?variant=thumb", headers=f1_h)
    assert thumb_resp.status_code == 200
    assert thumb_resp.headers["content-type"].startswith("image/jpeg")
    assert "max-age=" in thumb_resp.headers.get("cache-control", "")

    with Image.open(io.BytesIO(thumb_resp.content)) as im:
        assert im.format == "JPEG"
        assert max(im.size) <= 480

    # Cached thumbnail file exists on disk
    thumb_file = upload_dir / "thumbs" / f"{image_id}.jpg"
    assert thumb_file.is_file()
    mtime_first = thumb_file.stat().st_mtime

    # Admin cannot access finance's draft image (SEC-001)
    assert client.get(f"/api/files/images/{image_id}?variant=thumb", headers=admin_h).status_code == 403

    # Once submitted (non-draft), admin can fetch thumbnail, reusing cached file
    _, Session, _ = test_env
    with Session() as db:
        db.get(Submission, sub["id"]).status = "pending_review"
        db.commit()
    admin_thumb = client.get(f"/api/files/images/{image_id}?variant=thumb", headers=admin_h)
    assert admin_thumb.status_code == 200
    assert thumb_file.stat().st_mtime == mtime_first


def test_recover_stuck_ocr_images(test_env):
    client, Session, _ = test_env

    with Session() as db:
        uploader = db.query(User).filter(User.username == "finance1").one()
        sub = Submission(
            submission_no="SUB-20261219-4001",
            uploader_id=uploader.id,
            work_date=date(2026, 12, 19),
            status="draft",
        )
        db.add(sub)
        db.flush()

        img_pending = SubmissionImage(
            submission_id=sub.id,
            orig_file_path="p.jpg",
            proc_file_path="p_proc.jpg",
            original_filename="p.jpg",
            ocr_status="pending",
            triage_status="yellow",
        )
        img_processing = SubmissionImage(
            submission_id=sub.id,
            orig_file_path="q.jpg",
            proc_file_path="q_proc.jpg",
            original_filename="q.jpg",
            ocr_raw_json=json.dumps({"error": "timeout", "raw": {"document_confidence": 0.81}}),
            ocr_status="processing",
            triage_status="yellow",
        )
        img_done = SubmissionImage(
            submission_id=sub.id,
            orig_file_path="d.jpg",
            proc_file_path="d_proc.jpg",
            original_filename="d.jpg",
            ocr_status="completed",
            triage_status="green",
        )
        db.add_all([img_pending, img_processing, img_done])
        db.commit()
        ids = (img_pending.id, img_processing.id, img_done.id)
        sub_id = sub.id

    with Session() as db:
        recovered = recover_stuck_ocr_images(db)
        assert recovered == 2

    with Session() as db:
        for stuck_id in ids[:2]:
            img = db.get(SubmissionImage, stuck_id)
            assert img.ocr_status == "failed"
            assert img.triage_status == "red"
            flags = json.loads(img.sheet_flags_json or "[]")
            assert any(f.get("code") == "OCR_FAILED" for f in flags)
            raw = json.loads(img.ocr_raw_json)
            assert raw["error_code"] == "SERVER_RESTART"
            assert "服务重启" in raw["error"]
            if stuck_id == ids[1]:
                assert raw["previous_error"]["error"] == "timeout"

        done_img = db.get(SubmissionImage, ids[2])
        assert done_img.ocr_status == "completed"
        assert done_img.triage_status == "green"

    detail = client.get(
        f"/api/finance/submissions/{sub_id}", headers=_login(client, "finance1", "finance123")
    ).json()
    images = {img["id"]: img for img in detail["images"]}
    assert images[ids[1]]["ocr_error"] == raw["error"]
    assert images[ids[1]]["ocr_evidence"]["document_confidence"] == 0.81


def test_admin_reprocess_image_allowed_for_non_approved_and_rejected_for_approved(test_env):
    client, Session, _ = test_env
    admin_h = _login(client, "admin", "admin123")
    f1_h = _login(client, "finance1", "finance123")

    sub = client.post(
        "/api/finance/submissions",
        json={"work_date": "2026-12-19"},
        headers=f1_h,
    ).json()
    sub_id = sub["id"]
    up = client.post(
        f"/api/finance/submissions/{sub_id}/images",
        files=[("files", ("sample_0018537.png", _make_png_bytes(), "image/png"))],
        headers=f1_h,
    )
    assert up.status_code == 200, up.text
    image_id = up.json()["images"][0]["id"]

    # Simulate a failed OCR job that produced no records.
    with Session() as db:
        for rec in db.query(WorkRecord).filter_by(image_id=image_id):
            db.delete(rec)
        img = db.get(SubmissionImage, image_id)
        img.ocr_status = "failed"
        img.triage_status = "red"
        sub_obj = db.get(Submission, sub_id)
        sub_obj.status = "pending_review"
        db.commit()

    # Admin reprocess on pending_review succeeds (runs background task -> completed)
    reproc = client.post(
        f"/api/admin/submissions/{sub_id}/images/{image_id}/reprocess",
        headers=admin_h,
    )
    assert reproc.status_code == 200, reproc.text

    # After background task completes, image is re-processed cleanly
    after = client.get(f"/api/admin/submissions/{sub_id}", headers=admin_h).json()
    assert after["images"][0]["ocr_status"] == "completed"

    # Approve submission, then reprocess must return 400
    appr = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={"action": "approve", "review_comment": "通过", "version": after["version"],
              "risk_acknowledgements": ["ROW_SUM_MISMATCH", "WORKLOAD_HIGH_WARNING"]},
        headers=admin_h,
    )
    assert appr.status_code == 200, appr.text

    blocked = client.post(
        f"/api/admin/submissions/{sub_id}/images/{image_id}/reprocess",
        headers=admin_h,
    )
    assert blocked.status_code == 400


def test_finance_list_filters_and_ocr_status_counts(test_env):
    client, Session, _ = test_env
    f1_h = _login(client, "finance1", "finance123")

    with Session() as db:
        f1 = db.query(User).filter(User.username == "finance1").one()
        s1 = Submission(
            submission_no="SUB-20261215-5001",
            uploader_id=f1.id,
            work_date=date(2026, 12, 15),
            remark="早班毛条",
            status="draft",
        )
        s2 = Submission(
            submission_no="SUB-20261219-5002",
            uploader_id=f1.id,
            work_date=date(2026, 12, 19),
            remark="晚班撕片",
            status="draft",
        )
        db.add_all([s1, s2])
        db.flush()

        db.add_all(
            [
                SubmissionImage(
                    submission_id=s2.id,
                    orig_file_path="1.jpg",
                    proc_file_path="1_p.jpg",
                    original_filename="1.jpg",
                    ocr_status="failed",
                ),
                SubmissionImage(
                    submission_id=s2.id,
                    orig_file_path="2.jpg",
                    proc_file_path="2_p.jpg",
                    original_filename="2.jpg",
                    ocr_status="processing",
                ),
                SubmissionImage(
                    submission_id=s2.id,
                    orig_file_path="3.jpg",
                    proc_file_path="3_p.jpg",
                    original_filename="3.jpg",
                    ocr_status="pending",
                ),
            ]
        )
        db.commit()

    # Keyword filter
    by_kw = client.get(
        "/api/finance/submissions", params={"keyword": "撕片"}, headers=f1_h
    ).json()
    assert by_kw["total"] == 1
    item = by_kw["items"][0]
    assert item["submission_no"] == "SUB-20261219-5002"
    assert item["ocr_failed_count"] == 1
    assert item["ocr_processing_count"] == 2

    # Date range filter
    by_date = client.get(
        "/api/finance/submissions",
        params={"date_from": "2026-12-14", "date_to": "2026-12-16"},
        headers=f1_h,
    ).json()
    assert [i["submission_no"] for i in by_date["items"]] == ["SUB-20261215-5001"]
