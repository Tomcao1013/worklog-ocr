from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import (
    AuditLog,
    OcrCall,
    Submission,
    SubmissionImage,
    SubmissionReviewEvent,
    User,
    WorkRecord,
)
from app.services.audit import log_audit
from app.services.settings_service import SettingsService


@pytest.fixture()
def test_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    SettingsService.invalidate_cache()
    db_file = tmp_path / "test_audit_metrics.db"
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


def test_audit_logs_filtering_pagination_and_secret_redaction(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    finance_h = _login(client, "finance1", "finance123")

    # Finance cannot access audit logs
    assert client.get("/api/admin/audit-logs", headers=finance_h).status_code == 403

    with Session() as db:
        admin = db.query(User).filter(User.username == "admin").one()
        finance1 = db.query(User).filter(User.username == "finance1").one()
        admin_id = admin.id
        finance1_id = finance1.id

        # Log an entry with sensitive keys -> must be redacted in stored diff
        e1 = log_audit(
            db,
            actor_id=admin_id,
            action="settings.update",
            resource_type="app_setting",
            resource_id="ocr.api_key",
            summary="更新敏感配置",
            diff={
                "ocr.api_key": "sk-super-secret-123",
                "encryption_key": "private-key",
                "APP_CONFIG_ENC_KEY": "config-key",
                "nested": {"password": "plain-password", "token": "tok-xyz", "safe_key": "ok"},
            },
        )
        e1.created_at = datetime(2026, 12, 18, 10, 0, tzinfo=UTC)

        e2 = log_audit(
            db,
            actor_id=finance1_id,
            action="export.submission",
            resource_type="submission",
            resource_id="42",
            summary="财务导出",
            diff={"format": "xlsx"},
        )
        e2.created_at = datetime(2026, 12, 19, 10, 0, tzinfo=UTC)

        e3 = log_audit(
            db,
            actor_id=admin_id,
            action="user.create",
            resource_type="user",
            resource_id="99",
            summary="创建用户",
            diff={"username": "u99"},
        )
        e3.created_at = datetime(2026, 12, 19, 12, 0, tzinfo=UTC)
        db.commit()

    # Filter by action & verify secret redaction
    by_action = client.get(
        "/api/admin/audit-logs",
        params={"action": "settings.update"},
        headers=admin_h,
    )
    assert by_action.status_code == 200, by_action.text
    items = by_action.json()["items"]
    assert len(items) == 1
    diff = items[0]["diff"]
    assert diff["ocr.api_key"] == "***REDACTED***"
    assert diff["encryption_key"] == "***REDACTED***"
    assert diff["APP_CONFIG_ENC_KEY"] == "***REDACTED***"
    assert diff["nested"]["password"] == "***REDACTED***"
    assert diff["nested"]["token"] == "***REDACTED***"
    assert diff["nested"]["safe_key"] == "ok"

    # Filter by actor_id
    by_actor = client.get(
        "/api/admin/audit-logs",
        params={"actor_id": finance1_id},
        headers=admin_h,
    ).json()
    assert by_actor["total"] >= 1
    assert all(i["actor_id"] == finance1_id for i in by_actor["items"])

    # Filter by resource_type
    by_res = client.get(
        "/api/admin/audit-logs",
        params={"resource_type": "submission"},
        headers=admin_h,
    ).json()
    assert by_res["total"] == 1
    assert by_res["items"][0]["resource_id"] == "42"

    # Filter by date_from / date_to
    by_date = client.get(
        "/api/admin/audit-logs",
        params={"date_from": "2026-12-18", "date_to": "2026-12-18"},
        headers=admin_h,
    ).json()
    assert by_date["total"] == 1
    assert by_date["items"][0]["action"] == "settings.update"

    # Pagination
    p1 = client.get(
        "/api/admin/audit-logs",
        params={"page": 1, "page_size": 2},
        headers=admin_h,
    ).json()
    p2 = client.get(
        "/api/admin/audit-logs",
        params={"page": 2, "page_size": 2},
        headers=admin_h,
    ).json()
    assert p1["page"] == 1
    assert p1["page_size"] == 2
    assert len(p1["items"]) == 2
    assert p1["total"] >= 3
    assert len(p2["items"]) >= 1
    assert {i["id"] for i in p1["items"]}.isdisjoint({i["id"] for i in p2["items"]})


def test_audit_storyline_and_actor_snapshot(test_env):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    with Session() as db:
        admin = db.query(User).filter_by(username="admin").one()
        original = admin.display_name
        sub = Submission(submission_no="SUB-STORY", uploader_id=admin.id, work_date=date.today())
        db.add(sub)
        db.flush()
        for action in ("submission.approve", "export.submission", "submission.reopen"):
            log_audit(db, actor_id=admin.id, action=action, resource_type="submission",
                      resource_id=sub.id, summary="复核流程")
        db.add(AuditLog(actor_id=admin.id, action="legacy", resource_type="user",
                        resource_id=str(sub.id), summary="旧记录"))
        db.commit()
    renamed = client.patch(f"/api/admin/users/{admin.id}", headers=headers,
                           json={"display_name": "新管理员"})
    assert renamed.status_code == 200, renamed.text

    def logs(**params):
        resp = client.get("/api/admin/audit-logs", headers=headers, params=params)
        assert resp.status_code == 200, resp.text
        return resp.json()["items"]

    story = logs(q="SUB-STORY", order="asc")
    assert [row["action"] for row in story] == [
        "submission.approve", "export.submission", "submission.reopen"
    ]
    assert all(row["actor_name"] == row["actor_name_snapshot"] == original for row in story)
    assert logs(resource_type="submission", resource_id=sub.id) == story[::-1]
    assert logs(resource_type="submission", resource_id=sub.id + 1) == []
    assert logs(resource_type="submission", q=original) == story[::-1]
    assert logs(q="旧记录")[0]["actor_name"] == "新管理员"
    assert logs(action="user.update")[0]["diff"]["changed_fields"] == ["display_name"]


def test_audit_date_filter_respects_tz_offset(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    with Session() as db:
        for day, hour in ((18, 16), (18, 17), (19, 16)):
            db.add(
                AuditLog(
                    action="user.create",
                    resource_type="user",
                    resource_id=f"{day}-{hour}",
                    created_at=datetime(2026, 12, day, hour, tzinfo=UTC),
                )
            )
        db.commit()

    params = {"action": "user.create", "date_from": "2026-12-19", "date_to": "2026-12-19"}
    for offset, expected in ((480, ["18-17", "18-16"]), (0, ["19-16"])):
        resp = client.get(
            "/api/admin/audit-logs",
            params={**params, "tz_offset_minutes": offset},
            headers=admin_h,
        )
        assert resp.status_code == 200, resp.text
        assert [row["resource_id"] for row in resp.json()["items"]] == expected


def test_export_receipt_uses_only_selected_formal_history(test_env):
    client, Session = test_env
    admin = _login(client, "admin", "admin123")
    with Session() as db:
        uid = db.query(User).filter_by(username="finance1").one().id
        for no, diff in [("PREVIEW", {"submission_status": "pending_review"}), ("OLD", {"format": "xlsx"}),
                         ("STALE", None)]:
            sub = Submission(submission_no=no, uploader_id=uid, work_date=date.today(), status="approved",
                             export_stale=no == "STALE")
            db.add(sub)
            db.flush()
            if diff:
                log_audit(db, actor_id=uid, action="export.submission", resource_type="submission",
                          resource_id=sub.id, summary=no, diff=diff)
        db.commit()
    for keyword, expected in [("PREVIEW", "0"), ("OLD", "1"), ("STALE", "1")]:
        params = {"keyword": keyword, "format": "csv", "confirm_mock": True}
        response = client.get("/api/admin/export", headers=admin, params=params)
        assert response.status_code == 200
        assert response.headers["X-Export-Reexport"] == expected
        assert response.headers["X-Export-Submission-Count"] == "1"
        assert response.headers["X-Export-Employee-Count"] == "0"
        assert response.headers["X-Export-Total-Amount"] == "0.00"


def test_admin_stats_oldest_pending_and_failed_images(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    empty = client.get("/api/admin/stats", headers=admin_h).json()
    assert empty["oldest_pending_hours"] is None
    assert empty["ocr_failed_images"] == 0

    now = datetime.now(UTC)
    with Session() as db:
        uploader = db.query(User).filter(User.username == "finance1").one()
        submissions = [
            Submission(
                submission_no=f"SUB-{hours}",
                uploader_id=uploader.id,
                work_date=now.date(),
                status=status,
                submitted_at=now - timedelta(hours=hours),
            )
            for status, hours in (("approved", 72), ("pending_review", 51), ("pending_review", 3))
        ]
        submissions[1].images = [
            SubmissionImage(
                orig_file_path=f"{i}.png",
                proc_file_path=f"{i}.png",
                original_filename=f"{i}.png",
                ocr_status=status,
            )
            for i, status in enumerate(("failed", "completed", "failed"))
        ]
        db.add_all(submissions)
        db.commit()

    resp = client.get("/api/admin/stats", headers=admin_h)
    assert resp.status_code == 200, resp.text
    stats = resp.json()
    assert stats["pending_review"] == 2
    assert stats["oldest_pending_hours"] == pytest.approx(51, abs=0.1)
    assert stats["ocr_failed_images"] == 2


def test_metrics_overview_7d_and_30d(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    now = datetime.now(UTC)

    with Session() as db:
        admin = db.query(User).filter(User.username == "admin").one()
        finance1 = db.query(User).filter(User.username == "finance1").one()

        # 1. Pending submission submitted 4 hours ago
        sub_pending = Submission(
            submission_no="SUB-20261219-2001",
            uploader_id=finance1.id,
            work_date=date(2026, 12, 19),
            status="pending_review",
            submitted_at=now - timedelta(hours=4),
        )
        # 2. Reviewed submission within 7d (review duration = 2 hours)
        sub_recent = Submission(
            submission_no="SUB-20261219-2002",
            uploader_id=finance1.id,
            reviewer_id=admin.id,
            work_date=date(2026, 12, 18),
            status="approved",
            submitted_at=now - timedelta(days=1, hours=2),
            reviewed_at=now - timedelta(days=1),
        )
        # 3. Older reviewed submission (15 days ago -> included in 30d, excluded from 7d)
        sub_old = Submission(
            submission_no="SUB-20261204-2003",
            uploader_id=finance1.id,
            reviewer_id=admin.id,
            work_date=date(2026, 12, 4),
            status="rejected",
            submitted_at=now - timedelta(days=15, hours=6),
            reviewed_at=now - timedelta(days=15),
        )
        db.add_all([sub_pending, sub_recent, sub_old])
        db.flush()

        img_fail = SubmissionImage(
            submission_id=sub_pending.id,
            orig_file_path="a.jpg",
            proc_file_path="a_p.jpg",
            original_filename="a.jpg",
            ocr_status="failed",
        )
        img_proc = SubmissionImage(
            submission_id=sub_pending.id,
            orig_file_path="b.jpg",
            proc_file_path="b_p.jpg",
            original_filename="b.jpg",
            ocr_status="processing",
        )
        img_ok = SubmissionImage(
            submission_id=sub_recent.id,
            orig_file_path="c.jpg",
            proc_file_path="c_p.jpg",
            original_filename="c.jpg",
            ocr_status="completed",
        )
        db.add_all([img_fail, img_proc, img_ok])
        db.flush()

        # OCR calls: 2 within 7d (1 ok 1000ms, 1 failed 2000ms) + 1 at 15d (ok 4000ms)
        db.add_all(
            [
                OcrCall(
                    image_id=img_ok.id,
                    provider="mock",
                    latency_ms=1000,
                    status="ok",
                    created_at=now - timedelta(days=1),
                ),
                OcrCall(
                    image_id=img_fail.id,
                    provider="mock",
                    latency_ms=2000,
                    status="failed",
                    error_code="timeout",
                    created_at=now - timedelta(days=2),
                ),
                OcrCall(
                    image_id=img_ok.id,
                    provider="mock",
                    latency_ms=4000,
                    status="ok",
                    created_at=now - timedelta(days=15),
                ),
            ]
        )

        # Work records within 7d: 2 total -> 1 low confidence (0.5), 1 manually edited
        db.add_all(
            [
                WorkRecord(
                    submission_id=sub_recent.id,
                    image_id=img_ok.id,
                    row_index=0,
                    staff_code="506",
                    staff_name="陈工",
                    product_spec="撕片",
                    quantity=10.0,
                    unit_price=Decimal("2.3000"),
                    amount=Decimal("23.00"),
                    confidence=0.5,
                    is_manually_edited=True,
                    created_at=now - timedelta(days=1),
                ),
                WorkRecord(
                    submission_id=sub_recent.id,
                    image_id=img_ok.id,
                    row_index=1,
                    staff_code="507",
                    staff_name="李工",
                    product_spec="撕片",
                    quantity=10.0,
                    unit_price=Decimal("2.3000"),
                    amount=Decimal("23.00"),
                    confidence=0.95,
                    is_manually_edited=False,
                    created_at=now - timedelta(days=1),
                ),
            ]
        )

        # Review events: 1 approve within 7d, 1 reject at 15d
        db.add_all(
            [
                SubmissionReviewEvent(
                    submission_id=sub_recent.id,
                    action="approve",
                    from_status="pending_review",
                    to_status="approved",
                    actor_id=admin.id,
                    created_at=now - timedelta(days=1),
                ),
                SubmissionReviewEvent(
                    submission_id=sub_old.id,
                    action="reject",
                    from_status="pending_review",
                    to_status="rejected",
                    actor_id=admin.id,
                    comment="退回",
                    created_at=now - timedelta(days=15),
                ),
            ]
        )
        db.commit()

    # 7d overview
    r7 = client.get("/api/admin/metrics/overview", params={"range": "7d"}, headers=admin_h)
    assert r7.status_code == 200, r7.text
    m7 = r7.json()
    assert m7["range"] == "7d"
    assert m7["pending_review_count"] == 1
    assert m7["oldest_pending_hours"] == pytest.approx(4.0, abs=0.2)
    assert m7["ocr_failed_images_count"] == 1
    assert m7["ocr_processing_images_count"] == 1
    assert m7["ocr_total_calls"] == 2
    assert m7["ocr_success_rate"] == pytest.approx(0.5)
    assert m7["ocr_avg_latency_ms"] == pytest.approx(1500.0)
    assert m7["avg_review_hours"] == pytest.approx(2.0, abs=0.1)
    assert m7["low_confidence_rate"] == pytest.approx(0.5)
    assert m7["manual_edit_rate"] == pytest.approx(0.5)
    assert m7["rejection_rate"] == pytest.approx(0.0)
    assert m7["quality"] == {
        key: m7[key]
        for key in ("avg_review_hours", "low_confidence_rate", "manual_edit_rate", "rejection_rate")
    }

    # 30d overview includes the 15d-old records
    r30 = client.get("/api/admin/metrics/overview", params={"range": "30d"}, headers=admin_h)
    assert r30.status_code == 200, r30.text
    m30 = r30.json()
    assert m30["range"] == "30d"
    assert m30["ocr_total_calls"] == 3
    assert m30["ocr_success_rate"] == pytest.approx(round(2 / 3, 4))
    assert m30["ocr_avg_latency_ms"] == pytest.approx(round(7000 / 3, 1))
    assert m30["avg_review_hours"] == pytest.approx(4.0, abs=0.1)
    assert m30["rejection_rate"] == pytest.approx(0.5)


def test_metrics_usage_cost_percentiles_and_throughput(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    today = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).astimezone(UTC)
    yesterday = today - timedelta(microseconds=1)

    def set_prices(input_price, output_price):
        resp = client.put(
            "/api/admin/settings",
            headers=admin_h,
            json={
                "items": [
                    {"key": "ocr.price_input_per_mtok", "value": input_price},
                    {"key": "ocr.price_output_per_mtok", "value": output_price},
                ]
            },
        )
        assert resp.status_code == 200, resp.text

    def overview(period):
        resp = client.get("/api/admin/metrics/overview", params={"range": period}, headers=admin_h)
        assert resp.status_code == 200, resp.text
        return resp.json()

    set_prices(2.5, 9)
    empty = overview("1d")["usage"]
    assert empty["calls"] == 0
    assert empty["cost_per_submission"] is None
    assert empty["latency_p50_ms"] is None
    assert empty["latency_p95_ms"] is None
    assert empty["last_success_at"] is None

    with Session() as db:
        users = {user.username: user for user in db.query(User)}
        finance1, finance2, admin = users["finance1"], users["finance2"], users["admin"]
        admin2 = User(username="admin2", display_name="管理员二", role="admin", password_hash="-")
        db.add(admin2)
        db.flush()
        submissions = []
        reviews = (
            (finance1, admin, "approve", today),
            (finance1, admin, "reject", today),
            (finance2, admin2, "approve", today),
            (finance2, admin2, "reject", yesterday),
        )
        for i, (uploader, reviewer, action, submitted) in enumerate(reviews):
            sub = Submission(
                submission_no=f"SUB-{i}",
                uploader_id=uploader.id,
                work_date=date.today(),
                status="approved" if action == "approve" else "rejected",
                submitted_at=submitted,
            )
            sub.review_events = [
                SubmissionReviewEvent(
                    action="submit",
                    from_status="draft",
                    to_status="pending_review",
                    actor_id=uploader.id,
                    created_at=submitted,
                ),
                SubmissionReviewEvent(
                    action=action,
                    from_status="pending_review",
                    to_status=sub.status,
                    actor_id=reviewer.id,
                    created_at=submitted,
                ),
            ]
            submissions.append(sub)
        db.add_all(submissions)
        # Three images belong to two submissions. Multiple calls share an image.
        images = [
            SubmissionImage(
                submission=submissions[index],
                orig_file_path=f"{i}.png",
                proc_file_path=f"{i}.png",
                original_filename=f"{i}.png",
            )
            for i, index in enumerate((0, 0, 1))
        ]
        db.add_all(images)
        db.flush()
        for index, model, ms, error, prompt, completion in (
            (2, "beta", 600, "timeout", 100, 20),
            (0, "alpha", 400, "unknown", 12_000, 5_000),
            (1, "alpha", 100, "timeout", 25_000, None),
            (1, "alpha", 300, "client", None, 1_000),
            (0, "alpha", 500, "busy", None, None),
            (2, "beta", 200, None, None, None),
        ):
            db.add(
                OcrCall(
                    image_id=images[index].id,
                    provider="mock",
                    model=model,
                    status="failed",
                    error_code=error,
                    latency_ms=ms,
                    prompt_tokens=prompt,
                    completion_tokens=completion,
                    created_at=today,
                )
            )
        db.add(
            OcrCall(
                image_id=images[0].id,
                provider="mock",
                model="alpha",
                status="ok",
                latency_ms=9_000,
                prompt_tokens=1_000,
                created_at=yesterday,
            )
        )
        db.commit()

    metrics = overview("1d")
    usage = metrics["usage"]
    assert usage["calls"] == usage["failed_calls"] == 6
    assert usage["prompt_tokens"] == 37_100
    assert usage["completion_tokens"] == 6_020
    assert usage["calls_missing_usage"] == 2
    assert usage["estimated_cost"] == 0.1469
    assert usage["cost_per_submission"] == pytest.approx(0.1469 / 2)
    assert usage["latency_p50_ms"] == 300
    assert usage["latency_p95_ms"] == 600
    assert datetime.fromisoformat(usage["last_success_at"]) == yesterday
    assert usage["top_errors"] == [
        {"error_code": "timeout", "count": 2},
        {"error_code": "busy", "count": 1},
        {"error_code": "client", "count": 1},
    ]
    assert usage["by_model"] == [
        {
            "model": "alpha",
            "provider": "mock",
            "calls": 4,
            "prompt_tokens": 37_000,
            "completion_tokens": 6_000,
            "estimated_cost": 0.1465,
        },
        {
            "model": "beta",
            "provider": "mock",
            "calls": 2,
            "prompt_tokens": 100,
            "completion_tokens": 20,
            "estimated_cost": 0.0004,
        },
    ]
    assert metrics["rejected_awaiting_fix_count"] == 2
    assert metrics["throughput"]["uploaders"] == [
        {"user_id": finance1.id, "display_name": finance1.display_name, "submitted_count": 2},
        {"user_id": finance2.id, "display_name": finance2.display_name, "submitted_count": 1},
    ]
    assert metrics["throughput"]["reviewers"] == [
        {
            "user_id": admin.id,
            "display_name": admin.display_name,
            "approved_count": 1,
            "rejected_count": 1,
        },
        {
            "user_id": admin2.id,
            "display_name": admin2.display_name,
            "approved_count": 1,
            "rejected_count": 0,
        },
    ]
    assert overview("7d")["usage"]["calls"] == 7

    set_prices(0, 0)
    unpriced = overview("1d")["usage"]
    assert unpriced["estimated_cost"] is None
    assert unpriced["cost_per_submission"] is None
    assert all(model["estimated_cost"] is None for model in unpriced["by_model"])
