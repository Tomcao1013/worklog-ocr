import asyncio
import io
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from threading import Event

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.api import admin, finance
from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import AuditLog, Submission, SubmissionImage, User, WorkRecord
from app.services import ocr_pipeline
from app.services.ocr.mock import MockOCRProvider
from app.services.reconcile.types import ReconciledRecord, ReconciledSheet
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
            sheet_no=f"{sub.id:07d}",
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


def test_next_pending_respects_status_filter(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    _seed_submission(Session, submission_no="SUB-PENDING-1")
    _seed_submission(Session, submission_no="SUB-PENDING-2")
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
    assert neighbors["next_pending_id"] is neighbors["next_in_queue_id"] is None
    assert neighbors["remaining_pending_count"] == neighbors["remaining_in_queue"] == 0
    assert neighbors["remaining_global_pending"] == 2


@pytest.mark.parametrize("fail", [False, True])
def test_admin_reprocess_supersedes_running_ocr(test_env, monkeypatch, fail):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    sid, iid, rid = _seed_submission(Session, submission_no="REPROCESS", ocr_status="failed")
    url = f"/api/admin/submissions/{sid}/images/{iid}/reprocess"
    with Session() as db:
        img = db.get(SubmissionImage, iid)
        db.delete(db.get(WorkRecord, rid))
        img.ocr_raw_json = '{"document_confidence": 0.1}'
        img.original_filename = "clean_sheet.png"
        path = config_module.settings.resolved_upload_dir / img.proc_file_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(_make_png_bytes())
        db.commit()

    jobs = []

    def enqueue(image_id, *, expected_generation):
        jobs.append((image_id, expected_generation))

    monkeypatch.setattr("app.api.admin.run_image_ocr_pipeline", enqueue)
    extract = MockOCRProvider.extract

    async def supersede(self, *args, **kwargs):
        monkeypatch.setattr(MockOCRProvider, "extract", extract)
        with Session() as db:
            db.get(SubmissionImage, iid).ocr_status = "failed"
            db.commit()
        second = client.post(url, headers=headers)
        assert second.status_code == 200, second.text
        assert jobs == [(iid, 2), (iid, 3)]
        assert second.json()["images"][0]["ocr_started_at"] is None
        await ocr_pipeline.run_image_ocr_pipeline(iid, expected_generation=3)
        with Session() as db:
            db.query(WorkRecord).filter_by(image_id=iid).update({"note": "新代次"})
            db.commit()
        if fail:
            raise RuntimeError("旧任务失败")
        return await extract(self, *args, **kwargs)

    monkeypatch.setattr(MockOCRProvider, "extract", supersede)
    first = client.post(url, headers=headers)
    assert first.status_code == 200, first.text
    assert first.json()["records"] == []
    queued = first.json()["images"][0]
    assert queued["ocr_status"] == "pending" and queued["ocr_evidence"] is None
    assert jobs == [(iid, 2)]
    asyncio.run(ocr_pipeline.run_image_ocr_pipeline(iid, expected_generation=2))
    assert jobs == [(iid, 2), (iid, 3)]
    with Session() as db:
        img = db.get(SubmissionImage, iid)
        assert (img.ocr_generation, img.ocr_status) == (3, "completed")
        assert db.get(Submission, sid).version == 4
        assert {r.note for r in db.query(WorkRecord).filter_by(image_id=iid)} == {"新代次"}


def test_approval_requires_current_version_and_freezes_reprocess(test_env):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    sid, iid, rid = _seed_submission(Session, submission_no="VERSION")
    url = f"/api/admin/submissions/{sid}"
    for fields in ({}, {"version": None}):
        resp = client.post(f"{url}/review", headers=headers, json={"action": "approve", **fields})
        assert resp.status_code == 400 and "版本号" in resp.json()["detail"]
    stale = client.post(f"{url}/review", headers=headers, json={"action": "approve", "version": 0})
    assert stale.status_code == 409 and "刷新" in stale.json()["detail"]
    blocked = client.post(f"{url}/images/{iid}/reprocess", headers=headers)
    assert blocked.status_code == 400 and "已存在财务明细记录" in blocked.json()["detail"]
    ok = client.post(f"{url}/review", headers=headers, json={
        "action": "approve", "version": 1, "risk_acknowledgements": ["MANUAL_AMOUNT_DELTA"],
    })
    assert ok.status_code == 200 and ok.json()["status"] == "approved", ok.text
    blocked = client.post(f"{url}/images/{iid}/reprocess", headers=headers)
    assert blocked.status_code == 400 and "已通过" in blocked.json()["detail"]
    with Session() as db:
        assert db.get(SubmissionImage, iid).ocr_generation == 1
        assert db.get(WorkRecord, rid) is not None


@pytest.mark.parametrize("ocr_status", ["pending", "processing", "failed"])
def test_approval_blocks_unfinished_images(test_env, ocr_status):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    sid, _, _ = _seed_submission(Session, submission_no="BLOCK", ocr_status=ocr_status)
    resp = client.post(f"/api/admin/submissions/{sid}/review", headers=headers,
                       json={"action": "approve", "version": 1})
    assert resp.status_code == 400 and "识别" in resp.json()["detail"]
    with Session() as db:
        sub = db.get(Submission, sid)
        assert (sub.status, sub.version, sub.review_events) == ("pending_review", 1, [])
        assert not db.query(AuditLog).filter_by(action="submission.approve").count()


def test_approval_requires_all_live_risks_and_audits_only_required_keys(test_env):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    sid, _, _ = _seed_submission(Session, submission_no="RISKS", confidence=0.2)
    url = f"/api/admin/submissions/{sid}/review"
    payload = {"action": "approve", "version": 1}
    required = {"LOW_CONFIDENCE", "MANUAL_AMOUNT_DELTA"}
    for keys in (None, ["LOW_CONFIDENCE"], ["MANUAL_AMOUNT_DELTA"], ["EXPIRED"]):
        body = payload if keys is None else {**payload, "risk_acknowledgements": keys}
        resp = client.post(url, headers=headers, json=body)
        assert resp.status_code == 400 and "未签收" in resp.json()["detail"]
        assert all(key in resp.json()["detail"] for key in required - set(keys or []))
    with Session() as db:
        sub = db.get(Submission, sid)
        assert (sub.status, sub.version, sub.review_events) == ("pending_review", 1, [])
    resp = client.post(url, headers=headers, json={
        **payload, "risk_acknowledgements": ["MANUAL_AMOUNT_DELTA", "EXPIRED", "LOW_CONFIDENCE", "LOW_CONFIDENCE"],
    })
    assert resp.status_code == 200, resp.text
    with Session() as db:
        audit = db.query(AuditLog).filter_by(action="submission.approve").one()
        assert json.loads(audit.diff_json)["risk_acknowledgements"] == sorted(required)


@pytest.mark.parametrize("legacy", [False, True], ids=["current", "legacy"])
def test_deleting_ocr_row_requires_amount_delta_acknowledgement(test_env, monkeypatch, legacy):
    client, Session = test_env
    finance_h = _login(client, "finance1", "finance123")
    admin_h = _login(client, "admin", "admin123")
    sheet = ReconciledSheet(
        sheet_no="0018537", normalized_product="撕片", main_unit_price=Decimal("1.00"),
        triage_status="green", auto_verify_eligible=True,
        records=[
            ReconciledRecord(
                row_index=i, section="upper_main", emp_label_raw="506", staff_code="506",
                staff_name="陈工", workshop="毛条车间", process_type="main", product_spec="撕片",
                quantity=qty, quantity_source="row_total", unit_price=Decimal("1.00"),
                amount=Decimal(qty), confidence=0.99,
            ) for i, qty in enumerate((100, 200))
        ],
    )
    monkeypatch.setattr(ocr_pipeline, "reconcile_extracted_sheet", lambda *a, **kw: sheet)
    sid = client.post("/api/finance/submissions", headers=finance_h, json={}).json()["id"]
    url = f"/api/finance/submissions/{sid}"
    upload = client.post(f"{url}/images", headers=finance_h,
                         files={"files": ("sample_0018537.png", _make_png_bytes(), "image/png")})
    assert upload.status_code == 200, upload.text
    detail = client.get(url, headers=finance_h).json()
    assert [r["amount"] for r in detail["records"]] == [100, 200]
    if legacy:
        with Session() as db:
            db.get(SubmissionImage, detail["images"][0]["id"]).ocr_original_amount = None
            db.commit()
    saved = client.put(url, headers=finance_h, json={
        "version": detail["version"], "deleted_record_ids": [detail["records"][1]["id"]],
    })
    assert saved.status_code == 200, saved.text
    submitted = client.post(f"{url}/submit", headers=finance_h, json={"version": saved.json()["version"]})
    assert submitted.status_code == 200, submitted.text
    detail = submitted.json()
    assert [r["amount"] for r in detail["records"]] == [100]
    assert detail["images"][0]["ocr_original_amount"] == "300.00"
    warnings = {flag["code"] for scope in ("record_issues", "sheet_issues")
                for flags in detail["validation"][scope].values() for flag in flags
                if flag["severity"] == "warning" and not flag.get("resolved")}
    review = f"/api/admin/submissions/{sid}/review"
    payload = {"action": "approve", "version": detail["version"], "risk_acknowledgements": sorted(warnings)}
    blocked = client.post(review, headers=admin_h, json=payload)
    assert blocked.status_code == 400 and "MANUAL_AMOUNT_DELTA" in blocked.json()["detail"]
    payload["risk_acknowledgements"].append("MANUAL_AMOUNT_DELTA")
    approved = client.post(review, headers=admin_h, json=payload)
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "approved"


def test_resolved_warning_and_offsetting_edits_need_no_acknowledgement(test_env):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    sid, _, rid = _seed_submission(Session, submission_no="OFFSET", confidence=0.2)
    with Session() as db:
        rec = db.get(WorkRecord, rid)
        rec.resolved_flags_json = '["LOW_CONFIDENCE"]'
        rec.ocr_snapshot_json = '{"quantity": 11, "unit_price": 2.3}'
        db.add(WorkRecord(submission_id=sid, row_index=1, staff_code="506", staff_name="陈工",
                          workshop=rec.workshop, process_type="main", product_spec=rec.product_spec,
                          quantity=1, unit_price=rec.unit_price, amount=Decimal("2.30")))
        db.commit()
    resp = client.post(f"/api/admin/submissions/{sid}/review", headers=headers,
                       json={"action": "approve", "version": 1})
    assert resp.status_code == 200, resp.text
    with Session() as db:
        audit = db.query(AuditLog).filter_by(action="submission.approve").one()
        assert json.loads(audit.diff_json)["risk_acknowledgements"] == []


def test_approval_rechecks_live_errors_and_version(test_env):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    sid, _, rid = _seed_submission(Session, submission_no="INVALID")
    url = f"/api/admin/submissions/{sid}/review"
    conflict = client.post(url, headers=headers, json={"action": "approve", "version": 0})
    assert conflict.status_code == 409 and "刷新" in conflict.json()["detail"]
    with Session() as db:
        rec = db.get(WorkRecord, rid)
        rec.quantity = -1
        rec.flags_json = "[]"
        db.commit()
    resp = client.post(url, headers=headers, json={"action": "approve", "version": 1})
    assert resp.status_code == 400 and "1 条阻断错误" in resp.json()["detail"]


@pytest.mark.parametrize("ocr_status", ["completed", "manual"])
def test_approval_freezes_live_flags_evidence_and_rate(test_env, ocr_status):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    sid, iid, rid = _seed_submission(
        Session, submission_no="FREEZE", confidence=0.2, ocr_status=ocr_status
    )
    with Session() as db:
        img = db.get(SubmissionImage, iid)
        secret = {"api_key": "secret-marker"}
        evidence = {
            "document_confidence": 0.6,
            "price_source": secret,
            "red_ink_candidates": [{"text_raw": "2", "zone": "in_grid", **secret}, secret],
            "price_arbitration": {"selected": "2", "candidates": [2, secret], **secret},
            "confidence_breakdown": [{"row_seq": 1, "row_total": secret, **secret,
                                      "daily_cells": [{"col_index": 1, "confidence": 0.7, **secret}]}],
        }
        img.ocr_raw_json = json.dumps(evidence)
        db.get(WorkRecord, rid).ocr_snapshot_json = json.dumps(evidence)
        img.config_snapshot_json = json.dumps({"ocr.model": "original"})
        db.get(WorkRecord, rid).flags_json = "[]"
        db.commit()
    resp = client.post(f"/api/admin/submissions/{sid}/review", headers=headers, json={
        "action": "approve", "version": 1,
        "risk_acknowledgements": ["LOW_CONFIDENCE", "MANUAL_AMOUNT_DELTA"],
    })
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"] == "approved" and resp.json()["version"] == 2
    assert resp.json()["images"][0]["ocr_status"] == ocr_status
    assert "secret-marker" not in resp.text
    for item in (resp.json()["images"][0], resp.json()["records"][0]):
        clean = item["ocr_evidence"]
        assert "price_source" not in clean
        assert clean["red_ink_candidates"] == [{"text_raw": "2", "zone": "in_grid"}]
        assert clean["price_arbitration"] == {"selected": "2", "candidates": [2]}
        assert clean["confidence_breakdown"] == [
            {"row_seq": 1, "daily_cells": [{"col_index": 1, "confidence": 0.7}]}
        ]
    with Session() as db:
        flags = json.loads(db.get(WorkRecord, rid).flags_json)
        assert any(flag["code"] == "LOW_CONFIDENCE" for flag in flags)
        config = json.loads(db.get(SubmissionImage, iid).config_snapshot_json)
        assert config["ocr.model"] == "original"
        assert config["validation.ocr_low_confidence_threshold"] > 0.2
        log = db.query(AuditLog).filter_by(action="submission.approve").one()
        assert "secret-marker" not in log.diff_json
        snapshot = json.loads(log.diff_json)["snapshot"]
        assert snapshot["validation"]["record_issues"][str(rid)] == flags
        assert db.get(SubmissionImage, iid).ocr_status == ocr_status
        assert snapshot["images"][0]["ocr_status"] == ocr_status
        assert snapshot["images"][0]["ocr_evidence"]["document_confidence"] == 0.6
        assert Decimal(snapshot["matched_rates"][str(rid)]["unit_price"]) == Decimal("2.3")


def test_approval_rolls_back_snapshot_and_event_if_audit_fails(test_env, monkeypatch):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    sid, iid, rid = _seed_submission(Session, submission_no="ROLLBACK", confidence=0.2)

    def fail_audit(*args, **kwargs):
        raise RuntimeError("audit failed")

    monkeypatch.setattr("app.api.admin.log_audit", fail_audit)
    with pytest.raises(RuntimeError, match="audit failed"):
        client.post(
            f"/api/admin/submissions/{sid}/review", headers=headers,
            json={"action": "approve", "version": 1,
                  "risk_acknowledgements": ["LOW_CONFIDENCE", "MANUAL_AMOUNT_DELTA"]},
        )
    with Session() as db:
        sub = db.get(Submission, sid)
        assert (sub.status, sub.version, sub.review_events) == ("pending_review", 1, [])
        assert db.get(SubmissionImage, iid).config_snapshot_json is None
        assert db.get(WorkRecord, rid).flags_json is None


def test_filtered_pending_queue_and_review_result(test_env):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    current, _, _ = _seed_submission(Session, submission_no="SCOPE-A", confidence=0.3)
    first, _, _ = _seed_submission(Session, submission_no="SCOPE-B", confidence=0.3)
    _seed_submission(Session, submission_no="SCOPE-C", confidence=0.3)
    _seed_submission(Session, submission_no="SCOPE-HIGH")
    _seed_submission(Session, submission_no="OUTSIDE", confidence=0.3)
    params = {"q": "SCOPE", "low_confidence_only": True, "status": "pending_review",
              "sort_by": "work_date", "sort_dir": "asc", "has_failed_images": False}
    url = f"/api/admin/submissions/{current}"
    queue = client.get("/api/admin/submissions/next-pending", headers=headers,
                       params={**params, "submission_id": current}).json()
    assert queue["submission_id"] == first
    neighbors = client.get(f"{url}/neighbors", headers=headers, params=params).json()
    assert neighbors["next_pending_id"] == neighbors["next_id"] == first
    review = client.post(f"{url}/review", headers=headers, params=params, json={
        "action": "approve", "version": 1,
        "risk_acknowledgements": ["LOW_CONFIDENCE", "MANUAL_AMOUNT_DELTA"],
    })
    assert review.status_code == 200, review.text
    for result in (queue, neighbors, review.json()):
        assert result["next_in_queue_id"] == first
        assert result["remaining_in_queue"] == 2
        assert result["remaining_global_pending"] == 4
    empty = client.get("/api/admin/submissions/next-pending", headers=headers,
                       params={**params, "q": "SCOPE-A"}).json()
    assert empty["submission_id"] is empty["next_in_queue_id"] is None
    assert empty["remaining_in_queue"] == 0 and empty["remaining_global_pending"] == 4


def test_continuous_review_matches_filtered_list_and_blocks_stale_decisions(test_env):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    base = "/api/admin/submissions"
    params = {"status": "pending_review", "triage": "green", "has_ocr_failed": False,
              "low_confidence_only": True, "sort": "work_date", "order": "asc"}
    ids = [_seed_submission(Session, submission_no=f"QUEUE-{i}", confidence=0.3,
                            work_date=date(2026, 12, day))[0] for i, day in enumerate((20, 18, 18))]
    _seed_submission(Session, submission_no="RED", confidence=0.3, triage_status="red")
    _seed_submission(Session, submission_no="FAILED", confidence=0.3, ocr_status="failed")
    _seed_submission(Session, submission_no="HIGH")
    _seed_submission(Session, submission_no="APPROVED", confidence=0.3, status="approved")
    expected = [ids[1], ids[2], ids[0]]
    for action in ("approve", "reject", "approve"):
        listing = client.get(base, headers=headers, params=params).json()
        assert [item["id"] for item in listing["items"]] == expected
        current = expected.pop(0)
        url = f"{base}/{current}"
        neighbors = client.get(f"{url}/neighbors", headers=headers, params=params).json()
        payload = {"action": action, "version": listing["items"][0]["version"], "review_comment": "核对数量",
                   "risk_acknowledgements": ["LOW_CONFIDENCE", "MANUAL_AMOUNT_DELTA"]}
        review = client.post(f"{url}/review", headers=headers, params=params, json=payload)
        assert review.status_code == 200, review.text
        queue = client.get(f"{base}/next-pending", headers=headers, params=params).json()
        for result in (neighbors, review.json(), queue):
            assert result["next_in_queue_id"] == (expected[0] if expected else None)
            assert result["remaining_in_queue"] == len(expected)
            assert result["remaining_global_pending"] == len(expected) + 3
        stale = client.post(f"{url}/review", headers=headers, json={
            **payload, "action": "reject" if action == "approve" else "approve", "review_comment": "过期意见",
        })
        assert stale.status_code == 409 and "已被修改" in stale.json()["detail"]
        saved = client.get(url, headers=headers).json()
        assert saved["version"] == payload["version"] + 1 and saved["review_comment"] == "核对数量"
        assert [event["action"] for event in saved["review_events"]] == [action]
    assert client.get(base, headers=headers, params=params).json()["total"] == 0


def test_batch_export_matches_low_confidence_list_and_order(test_env):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    for no, confidence in [("LOW-A", 0.3), ("HIGH", 0.99), ("LOW-B", 0.2)]:
        _seed_submission(Session, submission_no=no, status="approved", confidence=confidence)
    params = {"status": "approved", "low_confidence_only": True,
              "sort_by": "work_date", "sort_dir": "asc"}
    rows = client.get("/api/admin/submissions", params=params, headers=headers).json()["items"]
    assert [row["submission_no"] for row in rows] == ["LOW-A", "LOW-B"]
    resp = client.get("/api/admin/export", params={**params, "format": "csv", "confirm_mock": True}, headers=headers)
    assert resp.status_code == 200, resp.text
    csv = resp.content.decode("utf-8-sig")
    assert "HIGH" not in csv and csv.index("LOW-A") < csv.index("LOW-B")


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
    s_resp = client.post(
        f"/api/finance/submissions/{sub_id}/submit", json={"version": detail["version"]}, headers=f1_h
    )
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
    resub = client.post(
        f"/api/finance/submissions/{sub_id}/submit", json={"version": rej_data["version"]}, headers=f1_h
    )
    assert resub.status_code == 200, resub.text
    assert [e["action"] for e in resub.json()["review_events"]] == [
        "submit",
        "reject",
        "submit",
    ]

    # Acknowledging only the row warning must not bypass the sheet warning.
    partial = client.post(
        f"/api/admin/submissions/{sub_id}/review", headers=admin_h,
        json={"action": "approve", "version": resub.json()["version"],
              "risk_acknowledgements": ["ROW_SUM_MISMATCH"]},
    )
    assert partial.status_code == 400 and "WORKLOAD_HIGH_WARNING" in partial.json()["detail"]

    # Admin approves, then reopens
    appr = client.post(
        f"/api/admin/submissions/{sub_id}/review",
        json={"action": "approve", "review_comment": "通过", "version": resub.json()["version"],
              "risk_acknowledgements": ["ROW_SUM_MISMATCH", "WORKLOAD_HIGH_WARNING"]},
        headers=admin_h,
    )
    assert appr.status_code == 200, appr.text
    assert appr.json()["status"] == "approved"

    # A reopen based on the earlier rejection must not undo the new approval.
    stale_reopen = client.post(
        f"/api/admin/submissions/{sub_id}/reopen",
        json={"reason": "重新复核退回单", "version": rej_data["version"]},
        headers=admin_h,
    )
    assert stale_reopen.status_code == 409, stale_reopen.text
    with Session() as db:
        frozen = db.get(Submission, sub_id)
        assert frozen.status == "approved"
        assert frozen.version == appr.json()["version"]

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


def test_finance_export_serializes_reopen_and_clears_stale_on_reexport(test_env, monkeypatch):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    finance_h = _login(client, "finance1", "finance123")
    sid, _, _ = _seed_submission(Session, submission_no="INTERLEAVE", status="approved")
    url = f"/api/admin/submissions/{sid}"
    export = f"/api/finance/submissions/{sid}/export?format=csv&confirm_mock=true"
    building, reopening = Event(), Event()
    build, lock = finance.build_csv_response, admin._lock_submission

    def pause_export(*args, **kwargs):
        building.set()
        assert reopening.wait(5)
        return build(*args, **kwargs)

    def reopen_lock(db, submission_id):
        reopening.set()
        return lock(db, submission_id)

    with monkeypatch.context() as patch, ThreadPoolExecutor() as pool:
        patch.setattr(finance, "build_csv_response", pause_export)
        patch.setattr(admin, "_lock_submission", reopen_lock)
        exporting = pool.submit(client.get, export, headers=finance_h)
        assert building.wait(5)
        reopened = client.post(f"{url}/reopen", headers=admin_h, json={"reason": "复核"})
        assert exporting.result().status_code == 200
        assert exporting.result().headers["X-Export-Reexport"] == "0"
    assert reopened.status_code == 200 and reopened.json()["export_stale"] is True
    assert client.get(export, headers=finance_h).status_code == 400
    approved = client.post(f"{url}/review", headers=admin_h, json={
        "action": "approve", "version": 2, "risk_acknowledgements": ["MANUAL_AMOUNT_DELTA"],
    })
    assert approved.status_code == 200 and approved.json()["export_stale"] is True, approved.text
    reexport = client.get(export, headers=finance_h)
    assert reexport.status_code == 200 and reexport.headers["X-Export-Reexport"] == "1"
    assert client.get(url, headers=admin_h).json()["export_stale"] is False


@pytest.mark.parametrize("batch", [False, True])
def test_reopen_invalidates_export_until_approved_reexport(test_env, batch):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    sid, _, _ = _seed_submission(Session, submission_no="STALE", status="approved")
    other, _, _ = _seed_submission(Session, submission_no="UNEXPORTED", status="approved")
    base = "/api/admin/submissions"
    url = f"{base}/{sid}"
    params = {"confirm_mock": True, "format": "csv"}
    assert client.get(f"{url}/export", headers=headers, params=params).status_code == 200
    for target in (sid, other):
        resp = client.post(f"{base}/{target}/reopen", headers=headers, json={"reason": "核对"})
        assert resp.json()["export_stale"] is (target == sid)
    export = "/api/admin/export" if batch else f"{url}/export"
    forced = client.get(export, headers=headers, params={**params, "include_non_approved": True})
    assert forced.status_code == 200, forced.text
    stale = client.get(base, headers=headers, params={"export_stale_only": True}).json()
    assert [(item["id"], item["export_stale"]) for item in stale["items"]] == [(sid, True)]

    def check_counts(expected):
        stats = client.get("/api/admin/stats", headers=headers).json()
        assert stats["export_due_count"] == stats["reexport_due_count"] == expected
        for scope in ("due", "stale"):
            result = client.get(base, headers=headers, params={"export_scope": scope}).json()
            assert [row["id"] for row in result["items"]] == [sid] * expected

    check_counts(0)
    risks = ["MANUAL_AMOUNT_DELTA"]
    scope = {"export_scope": "stale" if batch else "due"}
    approved = client.post(f"{url}/review", headers=headers, params=scope, json={
        "action": "approve", "version": 2, "risk_acknowledgements": risks,
    })
    assert approved.status_code == 200, approved.text
    assert approved.json()["export_stale"] is True
    queue = client.get(f"{base}/next-pending", headers=headers, params=scope).json()
    for result in (approved.json(), queue):
        assert result["next_in_queue_id"] is None and result["remaining_in_queue"] == 0
        assert result["remaining_global_pending"] == 1
    with Session() as db:
        audit = db.query(AuditLog).filter_by(action="submission.approve").one()
        assert json.loads(audit.diff_json)["risk_acknowledgements"] == risks
    check_counts(1)
    reexport = client.get(export, headers=headers, params=params)
    assert reexport.status_code == 200 and reexport.headers["X-Export-Reexport"] == "1"
    assert client.get(url, headers=headers).json()["export_stale"] is False
    check_counts(0)


@pytest.mark.parametrize("batch", [False, True])
def test_forced_export_before_first_approval_is_not_a_reexport(test_env, batch):
    client, Session = test_env
    headers = _login(client, "admin", "admin123")
    sid, _, _ = _seed_submission(Session, submission_no="FORCED")
    url = f"/api/admin/submissions/{sid}"
    target = "/api/admin/export" if batch else f"{url}/export"
    params = {"include_non_approved": True, "confirm_mock": True, "format": "csv"}
    assert client.get(target, headers=headers, params=params).status_code == 200
    approved = client.post(f"{url}/review", headers=headers, json={
        "action": "approve", "version": 1, "risk_acknowledgements": ["MANUAL_AMOUNT_DELTA"],
    })
    assert approved.status_code == 200, approved.text
    assert approved.json()["export_stale"] is False
    stats = client.get("/api/admin/stats", headers=headers).json()
    assert (stats["export_due_count"], stats["reexport_due_count"]) == (1, 0)
    first = client.get(target, headers=headers, params=params)
    assert first.status_code == 200 and first.headers["X-Export-Reexport"] == "0"
    assert client.get("/api/admin/stats", headers=headers).json()["export_due_count"] == 0


def test_export_guards_and_exported_at(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    f1_h = _login(client, "finance1", "finance123")
    f2_h = _login(client, "finance2", "finance123")

    draft_id, draft_image, _ = _seed_submission(
        Session, submission_no="SUB-20261219-1001", status="draft", uploader_username="finance1"
    )
    draft_url = f"/api/admin/submissions/{draft_id}"
    assert client.post(f"{draft_url}/images/{draft_image}/reprocess", headers=admin_h).status_code == 404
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
            params={"include_non_approved": True, "confirm_mock": True},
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
            params={"status": "pending_review", "include_non_approved": True, "confirm_mock": True},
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
        params={"format": "csv", "confirm_mock": True},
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
        client.get(f"{url}/export", params={"format": "xlsx", "confirm_mock": True}, headers=headers)
    assert client.get(url, headers=headers).json()["exported_at"] is None


def test_list_items_include_exported_at(test_env):
    client, Session = test_env
    admin_h = _login(client, "admin", "admin123")
    finance_h = _login(client, "finance1", "finance123")
    exported, _, _ = _seed_submission(Session, submission_no="SUB-EXPORTED", status="approved")
    other, _, _ = _seed_submission(Session, submission_no="SUB-OTHER", status="approved")

    resp = client.get(
        f"/api/finance/submissions/{exported}/export",
        params={"format": "csv", "confirm_mock": True},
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

    params = {"status": "approved", "format": "csv", "has_ocr_failed": 1, "confirm_mock": True}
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
    reset = client.patch(f"/api/admin/users/{admin_me['id']}", headers=admin_h,
                         json={"password": "newpass456"})
    assert reset.status_code == 400 and "验证原密码" in reset.json()["detail"]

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
    tomorrow = today + timedelta(days=1)
    _seed_submission(Session, submission_no="NEXT-MIDNIGHT", work_date=tomorrow,
                     submitted_at=datetime.combine(tomorrow, datetime.min.time()).astimezone(UTC))
    _seed_submission(Session, submission_no="DRAFT", status="draft", work_date=today, submitted_at=start)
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
    csv = client.get("/api/admin/export", params={**params, "format": "csv", "confirm_mock": True}, headers=admin_h)
    assert b"SUB-BACKDATED" in csv.content and b"SUB-EARLIER" not in csv.content
