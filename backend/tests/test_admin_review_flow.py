import io
import json
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import AuditLog, Submission, SubmissionImage, User, WorkRecord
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
    db_file = tmp_path / "test_admin_review.db"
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


def _seed_submission(
    Session,
    *,
    submission_no: str,
    status: str = "pending_review",
    work_date: date = date(2026, 12, 19),
    submitted_at: datetime | None = None,
    triage_status: str = "green",
    ocr_status: str = "completed",
    confidence: float = 0.95,
    uploader_username: str = "finance1",
    reviewer_username: str | None = None,
) -> tuple[int, int, int]:
    with Session() as db:
        uploader = db.query(User).filter(User.username == uploader_username).one()
        reviewer = (
            db.query(User).filter(User.username == reviewer_username).one()
            if reviewer_username
            else None
        )
        sub = Submission(
            submission_no=submission_no,
            uploader_id=uploader.id,
            reviewer_id=reviewer.id if reviewer else None,
            work_date=work_date,
            remark=f"remark-{submission_no}",
            status=status,
            submitted_at=submitted_at or datetime.now(UTC),
        )
        db.add(sub)
        db.flush()

        img = SubmissionImage(
            submission_id=sub.id,
            orig_file_path=f"2026/12/{submission_no}_orig.jpg",
            proc_file_path=f"2026/12/{submission_no}_proc.jpg",
            original_filename=f"{submission_no}.jpg",
            sort_order=0,
            ocr_status=ocr_status,
            sheet_no=f"SN-{submission_no}",
            normalized_product="撕片",
            main_unit_price=Decimal("2.3000"),
            triage_status=triage_status,
        )
        db.add(img)
        db.flush()

        rec = WorkRecord(
            submission_id=sub.id,
            image_id=img.id,
            row_index=0,
            section="upper_main",
            emp_label_raw="506",
            staff_code="506",
            staff_name="陈工",
            workshop="毛条车间",
            process_type="main",
            product_spec="撕片",
            quantity=10.0,
            quantity_source="row_total",
            unit="条",
            unit_price=Decimal("2.3000"),
            amount=Decimal("23.00"),
            confidence=confidence,
            is_verified=True,
        )
        db.add(rec)
        db.commit()
        return sub.id, img.id, rec.id


def test_admin_submissions_filters_sorting_and_neighbors(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    base_time = datetime(2026, 12, 19, 8, 0, tzinfo=UTC)

    s1, _, _ = _seed_submission(
        Session,
        submission_no="SUB-20261219-0001",
        status="pending_review",
        work_date=date(2026, 12, 17),
        submitted_at=base_time,
        triage_status="green",
        ocr_status="completed",
        confidence=0.95,
    )
    s2, _, _ = _seed_submission(
        Session,
        submission_no="SUB-20261219-0002",
        status="pending_review",
        work_date=date(2026, 12, 18),
        submitted_at=base_time + timedelta(hours=1),
        triage_status="red",
        ocr_status="failed",
        confidence=0.50,
    )
    s3, _, _ = _seed_submission(
        Session,
        submission_no="SUB-20261219-0003",
        status="approved",
        work_date=date(2026, 12, 19),
        submitted_at=base_time + timedelta(hours=2),
        triage_status="yellow",
        ocr_status="completed",
        confidence=0.90,
        reviewer_username="admin",
    )

    # List returns status_counts, reviewer_name, version
    resp = client.get(
        "/api/admin/submissions",
        params={"sort": "work_date", "order": "asc"},
        headers=admin_h,
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert [item["id"] for item in data["items"]] == [s1, s2, s3]
    assert data["status_counts"]["all"] == 3
    assert data["status_counts"]["pending_review"] == 2
    assert data["status_counts"]["approved"] == 1
    assert data["items"][2]["reviewer_name"] is not None
    assert data["items"][0]["version"] == 1

    # Reverse sort
    resp_desc = client.get(
        "/api/admin/submissions",
        params={"sort": "work_date", "order": "desc"},
        headers=admin_h,
    )
    assert [item["id"] for item in resp_desc.json()["items"]] == [s3, s2, s1]

    # Triage filter
    red_only = client.get(
        "/api/admin/submissions", params={"triage": "red"}, headers=admin_h
    ).json()
    assert [i["id"] for i in red_only["items"]] == [s2]

    # has_ocr_failed filter
    failed_only = client.get(
        "/api/admin/submissions", params={"has_ocr_failed": True}, headers=admin_h
    ).json()
    assert [i["id"] for i in failed_only["items"]] == [s2]

    # low_confidence_only filter
    low_conf = client.get(
        "/api/admin/submissions", params={"low_confidence_only": True}, headers=admin_h
    ).json()
    assert [i["id"] for i in low_conf["items"]] == [s2]

    # Neighbors endpoint with sort=work_date&order=asc -> order is [s1, s2, s3]
    nb = client.get(
        f"/api/admin/submissions/{s2}/neighbors",
        params={"sort": "work_date", "order": "asc"},
        headers=admin_h,
    )
    assert nb.status_code == 200, nb.text
    nb_data = nb.json()
    assert nb_data["prev_id"] == s1
    assert nb_data["next_id"] == s3
    assert nb_data["next_pending_id"] == s1
    assert nb_data["remaining_pending_count"] == 1


def test_next_pending_ignores_status_filter(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    pending1, _, _ = _seed_submission(Session, submission_no="SUB-PENDING-1")
    pending2, _, _ = _seed_submission(Session, submission_no="SUB-PENDING-2")
    approved, _, _ = _seed_submission(
        Session, submission_no="SUB-APPROVED", status="approved"
    )

    resp = client.get(
        f"/api/admin/submissions/{approved}/neighbors",
        params={"status": "approved"},
        headers=admin_h,
    )
    assert resp.status_code == 200, resp.text
    neighbors = resp.json()
    assert neighbors["next_id"] is None
    assert neighbors["next_pending_id"] in (pending1, pending2)
    assert neighbors["remaining_pending_count"] == 2


def test_reject_annotations_resubmit_timeline_and_reopen(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    f1_h = _login(client, "finance1", "finance123")

    # Create submission via finance API so we have a real submit event
    sub = client.post(
        "/api/finance/submissions",
        json={"work_date": "2026-12-19", "remark": "timeline-test"},
        headers=f1_h,
    ).json()
    sub_id = sub["id"]
    up = client.post(
        f"/api/finance/submissions/{sub_id}/images",
        files=[("files", ("sample_0018537.png", _make_png_bytes(), "image/png"))],
        headers=f1_h,
    )
    assert up.status_code == 200, up.text
    detail = client.get(f"/api/finance/submissions/{sub_id}", headers=f1_h).json()
    img_id = detail["images"][0]["id"]
    rec_id = detail["records"][0]["id"]

    # Submit
    s_resp = client.post(f"/api/finance/submissions/{sub_id}/submit", headers=f1_h)
    assert s_resp.status_code == 200, s_resp.text

    # Invalid annotation target (image_id / record_id not belonging to this submission) -> 400
    bad_img_ann = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={
            "action": "reject",
            "review_comment": "图片定位不对",
            "annotations": [{"image_id": 999999, "message": "无效图片"}],
        },
        headers=admin_h,
    )
    assert bad_img_ann.status_code == 400

    bad_rec_ann = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={
            "action": "reject",
            "review_comment": "记录定位不对",
            "annotations": [{"record_id": 999999, "message": "无效记录"}],
        },
        headers=admin_h,
    )
    assert bad_rec_ann.status_code == 400

    # Valid reject with structured annotations
    rej = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={
            "action": "reject",
            "review_comment": "请核对第1行数量",
            "annotations": [
                {
                    "image_id": img_id,
                    "record_id": rec_id,
                    "field": "quantity",
                    "message": "手写数量模糊",
                }
            ],
        },
        headers=admin_h,
    )
    assert rej.status_code == 200, rej.text
    rej_data = rej.json()
    assert rej_data["status"] == "rejected"
    assert [e["action"] for e in rej_data["review_events"]] == ["submit", "reject"]
    assert rej_data["review_events"][1]["annotations"][0]["record_id"] == rec_id
    assert rej_data["review_events"][1]["annotations"][0]["field"] == "quantity"

    # Finance resubmits -> full timeline preserved: submit -> reject -> submit
    resub = client.post(f"/api/finance/submissions/{sub_id}/submit", headers=f1_h)
    assert resub.status_code == 200, resub.text
    assert [e["action"] for e in resub.json()["review_events"]] == [
        "submit",
        "reject",
        "submit",
    ]

    # Admin approves, then reopens
    appr = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={"action": "approve", "review_comment": "通过"},
        headers=admin_h,
    )
    assert appr.status_code == 200, appr.text
    assert appr.json()["status"] == "approved"

    # Reopen requires non-empty reason (422 for empty string)
    bad_reopen = client.post(
        f"/api/admin/submissions/{sub_id}/reopen",
        json={"reason": ""},
        headers=admin_h,
    )
    assert bad_reopen.status_code == 422

    # Valid reopen transitions approved -> pending_review, writes reopen event & audit log
    reopened = client.post(
        f"/api/admin/submissions/{sub_id}/reopen",
        json={"reason": "发现单价需要复核"},
        headers=admin_h,
    )
    assert reopened.status_code == 200, reopened.text
    reopened_data = reopened.json()
    assert reopened_data["status"] == "pending_review"
    assert reopened_data["reviewer_id"] is None
    assert [e["action"] for e in reopened_data["review_events"]] == [
        "submit",
        "reject",
        "submit",
        "approve",
        "reopen",
    ]
    assert reopened_data["review_events"][-1]["comment"] == "发现单价需要复核"

    with Session() as db:
        audit = (
            db.query(AuditLog)
            .filter(
                AuditLog.action == "submission.reopen",
                AuditLog.resource_id == str(sub_id),
            )
            .first()
        )
        assert audit is not None


def test_export_guards_and_exported_at(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    f1_h = _login(client, "finance1", "finance123")
    f2_h = _login(client, "finance2", "finance123")

    draft_id, _, _ = _seed_submission(
        Session, submission_no="SUB-20261219-1001", status="draft", uploader_username="finance1"
    )
    pending_id, _, _ = _seed_submission(
        Session,
        submission_no="SUB-20261219-1002",
        status="pending_review",
        uploader_username="finance1",
    )
    approved_id, _, _ = _seed_submission(
        Session,
        submission_no="SUB-20261219-1003",
        status="approved",
        uploader_username="finance1",
        reviewer_username="admin",
    )

    # Admin single export rejects non-approved unless include_non_approved=true
    assert (
        client.get(f"/api/admin/submissions/{pending_id}/export", headers=admin_h).status_code
        == 400
    )
    assert (
        client.get(
            f"/api/admin/submissions/{pending_id}/export",
            params={"include_non_approved": True},
            headers=admin_h,
        ).status_code
        == 200
    )

    # Admin filtered batch export rejects non-approved status unless include_non_approved=true
    assert (
        client.get(
            "/api/admin/export", params={"status": "pending_review"}, headers=admin_h
        ).status_code
        == 400
    )
    assert (
        client.get(
            "/api/admin/export",
            params={"status": "pending_review", "include_non_approved": True},
            headers=admin_h,
        ).status_code
        == 200
    )

    # Before exporting approved_id, exported_at is None
    before_detail = client.get(
        f"/api/admin/submissions/{approved_id}", headers=admin_h
    ).json()
    assert before_detail["exported_at"] is None

    # Finance export: rejects draft (400), rejects other user's submission (403), succeeds on own approved
    assert (
        client.get(f"/api/finance/submissions/{draft_id}/export", headers=f1_h).status_code == 400
    )
    assert (
        client.get(f"/api/finance/submissions/{approved_id}/export", headers=f2_h).status_code
        == 403
    )
    ok_exp = client.get(
        f"/api/finance/submissions/{approved_id}/export",
        params={"format": "csv"},
        headers=f1_h,
    )
    assert ok_exp.status_code == 200
    assert "SUB-20261219-1003" in ok_exp.content.decode("utf-8-sig")

    # After export, exported_at is populated on SubmissionDetail
    after_detail = client.get(
        f"/api/admin/submissions/{approved_id}", headers=admin_h
    ).json()
    assert after_detail["exported_at"] is not None


@pytest.mark.parametrize(
    "role,username,password",
    [("admin", "admin", "admin123"), ("finance", "finance1", "finance123")],
)
def test_failed_export_does_not_mark_submission_exported(
    test_env, monkeypatch, role, username, password
):
    client, Session = test_env
    headers = _login(client, username, password)
    sub_id, _, _ = _seed_submission(Session, submission_no="SUB-FAIL", status="approved")

    def fail_export(*args, **kwargs):
        raise RuntimeError("Cannot create workbook")

    monkeypatch.setattr(f"app.api.{role}.build_xlsx_response", fail_export)
    url = f"/api/{role}/submissions/{sub_id}"
    with pytest.raises(RuntimeError, match="Cannot create workbook"):
        client.get(f"{url}/export", params={"format": "xlsx"}, headers=headers)
    assert client.get(url, headers=headers).json()["exported_at"] is None


def test_list_items_include_exported_at(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    finance_h = _login(client, "finance1", "finance123")
    exported, _, _ = _seed_submission(Session, submission_no="SUB-EXPORTED", status="approved")
    other, _, _ = _seed_submission(Session, submission_no="SUB-OTHER", status="approved")

    resp = client.get(
        f"/api/finance/submissions/{exported}/export",
        params={"format": "csv"},
        headers=finance_h,
    )
    assert resp.status_code == 200, resp.text
    detail = client.get(f"/api/finance/submissions/{exported}", headers=finance_h).json()
    assert detail["exported_at"] is not None
    for role, headers in (("finance", finance_h), ("admin", admin_h)):
        resp = client.get(f"/api/{role}/submissions", headers=headers)
        assert resp.status_code == 200, resp.text
        exported_at = {item["id"]: item["exported_at"] for item in resp.json()["items"]}
        assert exported_at == {exported: detail["exported_at"], other: None}


def test_batch_export_tracks_each_filtered_submission(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    finance_h = _login(client, "finance1", "finance123")
    failed_ids = {
        _seed_submission(
            Session, submission_no=no, status="approved", ocr_status="failed"
        )[0]
        for no in ("SUB-FAILED-1", "SUB-FAILED-2")
    }
    other, _, _ = _seed_submission(Session, submission_no="SUB-OK", status="approved")

    params = {"status": "approved", "format": "csv", "has_ocr_failed": 1}
    resp = client.get("/api/admin/export", params=params, headers=admin_h)
    assert resp.status_code == 200, resp.text
    csv = resp.content.decode("utf-8-sig")
    assert "SUB-FAILED-1" in csv and "SUB-FAILED-2" in csv
    assert "SUB-OK" not in csv

    with Session() as db:
        logs = db.query(AuditLog).filter(AuditLog.action == "export.submission").all()
        assert len(logs) == 2
        assert {log.resource_id for log in logs} == {str(i) for i in failed_ids}
        assert all(json.loads(log.diff_json)["count"] == 2 for log in logs)

    for role, headers in (("finance", finance_h), ("admin", admin_h)):
        resp = client.get(f"/api/{role}/submissions", headers=headers)
        assert resp.status_code == 200, resp.text
        exported_at = {item["id"]: item["exported_at"] for item in resp.json()["items"]}
        assert all(exported_at[i] is not None for i in failed_ids)
        assert exported_at[other] is None

    empty = client.get(
        "/api/admin/export", params={**params, "keyword": "SUB-OK"}, headers=admin_h
    )
    assert empty.status_code == 200, empty.text
    with Session() as db:
        log = db.query(AuditLog).filter_by(action="export.submission", resource_id=None).one()
        assert json.loads(log.diff_json)["count"] == 0


def test_admin_user_role_update_and_last_admin_protection(test_env):
    client, _ = test_env
    admin_h = _login(client, "admin", "admin123")
    admin_me = client.get("/api/auth/me", headers=admin_h).json()

    # Self-demotion -> 400
    assert (
        client.patch(
            f"/api/admin/users/{admin_me['id']}",
            json={"role": "finance"},
            headers=admin_h,
        ).status_code
        == 400
    )

    # Create a second admin, then promote/demote and verify last-active-admin protection
    created = client.post(
        "/api/admin/users",
        json={
            "username": "admin2",
            "display_name": "二号管理员",
            "password": "password123",
            "role": "finance",
        },
        headers=admin_h,
    )
    assert created.status_code == 201, created.text
    u2_id = created.json()["id"]

    # Promote finance -> admin
    promoted = client.patch(
        f"/api/admin/users/{u2_id}",
        json={"role": "admin"},
        headers=admin_h,
    )
    assert promoted.status_code == 200
    assert promoted.json()["role"] == "admin"

    # Now admin2 logs in and deactivates original admin (allowed since 2 active admins)
    admin2_h = _login(client, "admin2", "password123")
    deact = client.patch(
        f"/api/admin/users/{admin_me['id']}",
        json={"is_active": False},
        headers=admin2_h,
    )
    assert deact.status_code == 200

    # Now admin2 is the ONLY active admin; self-demotion and self-deactivation both return 400
    assert (
        client.patch(
            f"/api/admin/users/{u2_id}",
            json={"role": "finance"},
            headers=admin2_h,
        ).status_code
        == 400
    )
    assert (
        client.patch(
            f"/api/admin/users/{u2_id}",
            json={"is_active": False},
            headers=admin2_h,
        ).status_code
        == 400
    )

    # Re-enable original admin, then demote admin2 back to finance via original admin
    assert (
        client.patch(
            f"/api/admin/users/{admin_me['id']}",
            json={"is_active": True},
            headers=admin2_h,
        ).status_code
        == 200
    )
    admin_h2 = _login(client, "admin", "admin123")
    demoted = client.patch(
        f"/api/admin/users/{u2_id}",
        json={"role": "finance"},
        headers=admin_h2,
    )
    assert demoted.status_code == 200
    assert demoted.json()["role"] == "finance"


def test_today_submitted_uses_submission_time_for_backdated_work(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    today = date.today()
    start = datetime.combine(today, datetime.min.time()).astimezone(UTC)
    backdated, _, _ = _seed_submission(
        Session, submission_no="SUB-BACKDATED", status="approved",
        work_date=today - timedelta(days=2), submitted_at=start,
    )
    earlier, _, _ = _seed_submission(
        Session, submission_no="SUB-EARLIER", status="approved",
        work_date=today, submitted_at=start - timedelta(seconds=1),
    )
    params = {"date_from": today.isoformat(), "date_to": today.isoformat()}
    url = "/api/admin/submissions"
    assert client.get("/api/admin/stats", headers=admin_h).json()["today_submitted"] == 1
    regular = client.get(url, params=params, headers=admin_h).json()
    assert [row["id"] for row in regular["items"]] == [earlier]
    params["date_field"] = "submitted_at"
    filtered = client.get(url, params=params, headers=admin_h).json()
    assert [row["id"] for row in filtered["items"]] == [backdated]
    assert filtered["status_counts"]["all"] == 1
    neighbors = client.get(f"{url}/{backdated}/neighbors", params=params, headers=admin_h).json()
    assert neighbors["next_id"] is None and neighbors["prev_id"] is None
    csv = client.get("/api/admin/export", params={**params, "format": "csv"}, headers=admin_h)
    assert b"SUB-BACKDATED" in csv.content and b"SUB-EARLIER" not in csv.content
