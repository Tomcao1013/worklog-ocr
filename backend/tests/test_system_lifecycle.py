import os
import stat
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from io import BytesIO
from threading import Event
from unittest.mock import MagicMock, Mock

import jwt
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app import main
from app.api import admin as admin_api
from app.api import finance as finance_api
from app.api import system
from app.core import database
from app.core.config import settings
from app.models import AuditLog, Submission, SubmissionImage, User, WorkRecord

CHECK = "/api/system/shutdown-check"
DRAIN = "/api/system/drain"
STOP = "/api/system/shutdown"
SUBMISSIONS = "/api/finance/submissions"


@pytest.fixture()
def server(tmp_path, monkeypatch):
    path = tmp_path / "run/shutdown.token"
    monkeypatch.setenv("WORKLOG_SHUTDOWN_TOKEN_PATH", str(path))
    url = f"sqlite:///{tmp_path / 'test.db'}"
    monkeypatch.setattr(settings, "DATABASE_URL", url)
    monkeypatch.setattr(settings, "UPLOAD_DIR", str(tmp_path / "uploads"))
    monkeypatch.setattr(settings, "APP_ENV", "development")
    monkeypatch.setattr(settings, "OCR_PROVIDER", "mock")
    monkeypatch.setattr(main.SettingsService, "_cache", {})
    engine = database._make_engine(url)
    sessions = sessionmaker(engine)
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "SessionLocal", sessions)
    monkeypatch.setattr(database, "SessionLocal", sessions)
    monkeypatch.setattr(system, "_trigger_shutdown", Mock())
    try:
        with TestClient(main.app) as client:
            yield client, path
        assert not path.exists()
    finally:
        engine.dispose()


def login(client, username):
    password = "admin123" if username == "admin" else "finance123"
    response = client.post(
        "/api/auth/login", json={"username": username, "password": password}
    )
    assert response.status_code == 200, response.text
    return {"Authorization": "Bearer " + response.json()["access_token"]}


MOBILE = "/api/finance/mobile-upload"
WORK_DATE = "2026-12-18"


def mobile_file():
    buf = BytesIO()
    Image.new("RGB", (900, 1200), "white").save(buf, "PNG")
    return {"files": ("sheet.png", buf.getvalue(), "image/png")}


def assert_mobile_revoked(client, token):
    headers = {"X-Mobile-Upload-Token": token}
    assert client.get(MOBILE + "/info", headers=headers).status_code == 401
    assert client.post(MOBILE + "/images", headers=headers, files=mobile_file()).status_code == 401


def test_backup_status_uses_calendar_days_without_maintenance_checks(server, monkeypatch):
    client, _ = server
    headers = login(client, "admin")
    url = "/api/system/backup-status"
    for obj, name in [(system, "_active_ocr_count"), (system.Runtime, "active_users"),
                      (system, "compute_today_business_summary"), (system, "shutdown_check")]:
        monkeypatch.setattr(obj, name, Mock(side_effect=AssertionError(name)))
    assert client.get(url, headers=headers).json() == {
        "last_backup_at": None, "days_since_last_backup": None, "backup_interval_days": 7, "due": True,
    }
    saved = client.put("/api/admin/settings", headers=headers, json={"items": [
        {"key": "backup.interval_days", "value": 3, "version": 0},
    ]})
    assert saved.is_success, saved.text
    with monkeypatch.context() as patch:
        for age in (-1, 2, 3, 4):
            stamp = datetime.combine(date.today() - timedelta(days=age), datetime.max.time())
            patch.setattr(system, "_last_backup", lambda stamp=stamp: stamp)
            assert client.get(url, headers=headers).json() == {
                "last_backup_at": stamp.isoformat(), "days_since_last_backup": max(0, age),
                "backup_interval_days": 3, "due": age >= 3,
            }
    result = client.post("/api/system/hot-backup", headers=headers)
    assert result.is_success, result.text
    assert client.get(url, headers=headers).json() == {
        "last_backup_at": result.json()["created_at"], "days_since_last_backup": 0,
        "backup_interval_days": 3, "due": False,
    }


def test_guide_upload_submit_and_approve(server):
    client, _ = server
    finance = login(client, "finance1")
    admin = login(client, "admin")
    guide = "/api/auth/guide"
    draft = client.post(SUBMISSIONS, headers=finance, json={}).json()
    url = f"{SUBMISSIONS}/{draft['id']}"
    failed = client.post(url + "/submit", headers=finance, json={"version": draft["version"]})
    assert failed.status_code == 400 and not failed.json()["validation"]["can_submit"]
    assert client.post(url + "/images", headers=finance, files={"files": ("bad.png", b"")}).status_code == 400
    assert client.get(guide, headers=finance).json() == {"step": "new", "skipped": False}
    assert client.post(guide, headers=finance, json={"event": "skip"}).is_success
    uploaded = client.post(url + "/images", headers=finance, files=mobile_file())
    assert uploaded.is_success, uploaded.text
    assert client.post(guide, headers=finance, json={"event": "start"}).json() == {
        "step": "uploaded", "skipped": True,
    }
    detail = client.get(url, headers=finance).json()
    assert detail["images"][0]["ocr_status"] == "completed"
    submit = client.post(url + "/submit", headers=finance, json={"version": detail["version"]})
    assert submit.is_success, submit.text
    assert client.post(guide, headers=finance, json={"event": "start"}).json() == {
        "step": "completed", "skipped": True,
    }
    assert not client.get("/api/system/onboarding-status", headers=admin).json()["has_real_ocr_submission"]
    review = f"/api/admin/submissions/{draft['id']}/review"
    assert client.post(review, headers=admin, json={"action": "reject"}).status_code == 400
    assert client.get(guide, headers=admin).json()["step"] == "new"
    validation = submit.json()["validation"]
    risks = {issue["code"] for group in ("record_issues", "sheet_issues")
             for issues in validation[group].values() for issue in issues if issue["severity"] == "warning"}
    approved = client.post(review, headers=admin, json={
        "action": "approve", "version": submit.json()["version"], "risk_acknowledgements": sorted(risks),
    })
    assert approved.is_success, approved.text
    assert client.get(guide, headers=admin).json() == {"step": "completed", "skipped": False}


def test_finance_detail_search(server):
    client, _ = server
    headers = login(client, "finance1")
    with database.SessionLocal() as db:
        owner = db.scalar(select(User.id).where(User.username == "finance1"))
        image = SubmissionImage(orig_file_path="a", proc_file_path="b", original_filename="c",
                                sheet_no="SN987", image_rev=7, product_name_raw="织布", normalized_product="棉布")
        db.add(Submission(submission_no="search", uploader_id=owner, work_date=date.today(), images=[image],
                          records=[WorkRecord(staff_code="F001", staff_name="张三", product_spec="特制"),
                                   WorkRecord(staff_code="F001")]))
        db.commit()
        image_id = image.id
    for keyword in ("F001", "张三", "SN987", "特制", "织布", "棉布"):
        result = client.get(SUBMISSIONS, headers=headers, params={"keyword": keyword}).json()
        assert result["total"] == result["status_counts"]["all"] == 1
        assert result["items"][0]["first_image_id"] == image_id
        assert result["items"][0]["first_image_rev"] == 7
    assert client.get(SUBMISSIONS, headers=headers, params={"keyword": "absent"}).json()["total"] == 0


def test_mobile_url_isolated_lan(server, monkeypatch):
    client, _ = server
    network = MagicMock()
    network.socket.side_effect = OSError("no route")
    network.getaddrinfo.return_value = [(None, None, None, None, (ip, 0)) for ip in ("127.0.0.1", "192.168.2.8")]
    monkeypatch.setattr(finance_api, "socket", network)
    issued = client.post(MOBILE + "-token", headers={**login(client, "finance1"), "Host": "127.0.0.1:8000"},
                         json={"work_date": WORK_DATE}).json()
    assert issued["upload_url"] == f"http://192.168.2.8:8000/m/upload#token={issued['token']}"


def test_mobile_token_scope_and_expiry(server, monkeypatch):
    client, _ = server
    body = {"work_date": WORK_DATE}
    assert client.post(MOBILE + "-token", json=body).status_code == 401
    assert client.post(MOBILE + "-token", headers=login(client, "admin"), json=body).status_code == 403
    finance = login(client, "finance1")
    network = MagicMock()
    network.socket.return_value.__enter__.return_value.getsockname.return_value = ("192.168.1.9", 12345)
    monkeypatch.setattr(finance_api, "socket", network)
    start = datetime.now(UTC).replace(microsecond=0)
    issued = client.post(MOBILE + "-token", headers={**finance, "Host": "localhost:8000"}, json=body).json()
    token = issued["token"]
    assert issued["upload_url"] == f"http://192.168.1.9:8000/m/upload#token={token}"
    assert issued["submission_id"] is None
    expires = datetime.fromisoformat(issued["expires_at"])
    assert start <= expires - timedelta(minutes=30) <= datetime.now(UTC)
    claims = jwt.decode(token, finance_api._mobile_key(), algorithms=["HS256"])
    assert set(claims) == {"purpose", "sub", "tv", "work_date", "submission_id", "exp", "sub_epoch", "submission_no"}
    assert claims["sub_epoch"] == 0 and claims["submission_no"] is None
    assert claims["purpose"] == "mobile_upload" and claims["exp"] == expires.timestamp()
    assert client.get(MOBILE + "/info", params={"token": token}).status_code == 401
    info = client.get(MOBILE + "/info", headers={"X-Mobile-Upload-Token": token}).json()
    assert info == {
        **body, "submission_id": None, "submission_no": None, "uploaded_count": 0,
        "submission_version": 0, "latest_image_id": 0,
        "expires_at": issued["expires_at"], "max_image_bytes": info["max_image_bytes"],
    }
    assert info["max_image_bytes"] > 0
    for url in ["/api/auth/me", SUBMISSIONS, "/api/admin/submissions", "/api/admin/export"]:
        assert client.get(url, headers={"Authorization": f"Bearer {token}"}).status_code == 401

    assert_mobile_revoked(client, finance["Authorization"].split()[1])
    assert_mobile_revoked(client, token + "x")
    for change in [
        {"exp": claims["exp"] - 1801}, {"purpose": "login"}, {"sub_epoch": False},
        {"sub_epoch": -1}, {"sub_epoch": "0"}, {"submission_no": "unexpected"},
    ]:
        assert_mobile_revoked(client, jwt.encode({**claims, **change}, finance_api._mobile_key(), algorithm="HS256"))
    with database.SessionLocal() as db:
        user = db.get(User, int(claims["sub"]))
        user.token_version += 1
        db.commit()
        assert_mobile_revoked(client, token)
        user.token_version -= 1
        user.is_active = False
        db.commit()
        assert_mobile_revoked(client, token)


def test_mobile_replacement_advances_revision(server):
    client, _ = server
    finance = login(client, "finance1")
    issued = client.post(MOBILE + "-token", headers=finance, json={"work_date": WORK_DATE}).json()
    headers = {"X-Mobile-Upload-Token": issued["token"]}

    def upload():
        response = client.post(MOBILE + "/images", headers=headers, files=mobile_file())
        assert response.status_code == 200, response.text
        info = client.get(MOBILE + "/info", headers=headers).json()
        assert info["latest_image_id"] == response.json()["images"][0]["id"]
        return info

    first = upload()
    deleted = client.delete(
        f"{SUBMISSIONS}/{first['submission_id']}/images/{first['latest_image_id']}",
        headers=finance, params={"version": first["submission_version"]},
    )
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["version"] == first["submission_version"] + 1
    second = upload()
    assert first["uploaded_count"] == second["uploaded_count"] == 1
    assert second["submission_version"] > deleted.json()["version"]
    assert second["latest_image_id"] > first["latest_image_id"]


def test_mobile_token_binds_work_date(server):
    client, _ = server
    finance = login(client, "finance1")
    draft = client.post(SUBMISSIONS, headers=finance, json={"work_date": WORK_DATE}).json()
    body = {"submission_id": draft["id"], "work_date": "2026-12-19"}
    mismatch = client.post(MOBILE + "-token", headers=finance, json=body)
    assert mismatch.status_code == 400 and mismatch.json()["detail"] == "记账日期与目标提交单不一致"
    body["work_date"] = WORK_DATE
    token = client.post(MOBILE + "-token", headers=finance, json=body).json()["token"]
    with database.SessionLocal() as db:
        db.get(Submission, draft["id"]).work_date = date(2026, 12, 19)
        db.commit()
    assert_mobile_revoked(client, token)


@pytest.mark.parametrize("bound", [False, True])
def test_mobile_token_stays_revoked_after_rejection(server, bound):
    client, _ = server
    finance = login(client, "finance1")
    body = {"work_date": WORK_DATE}
    if bound:
        body["submission_id"] = client.post(SUBMISSIONS, headers=finance, json=body).json()["id"]
    token = client.post(MOBILE + "-token", headers=finance, json=body).json()["token"]
    upload = client.post(MOBILE + "/images", headers={"X-Mobile-Upload-Token": token}, files=mobile_file())
    sid = upload.json()["submission_id"]
    guide = "/api/auth/guide"
    assert client.get(guide, headers=finance).json() == {"step": "uploaded", "skipped": False}
    assert client.get(guide, headers=login(client, "finance2")).json()["step"] == "new"
    detail = client.get(f"{SUBMISSIONS}/{sid}", headers=finance).json()
    submit = client.post(f"{SUBMISSIONS}/{sid}/submit", headers=finance, json={"version": detail["version"]})
    assert submit.status_code == 200, submit.text
    assert client.get(guide, headers=finance).json()["step"] == "completed"
    admin = login(client, "admin")
    review = client.post(
        f"/api/admin/submissions/{sid}/review", headers=admin,
        json={"action": "reject", "review_comment": "请核对数量"},
    )
    assert review.status_code == 200 and review.json()["status"] == "rejected", review.text
    assert client.get(guide, headers=admin).json()["step"] == "completed"
    assert_mobile_revoked(client, token)


def test_mobile_token_rejects_reused_draft_id(server):
    client, _ = server
    finance = login(client, "finance1")
    body = {"work_date": WORK_DATE}
    draft = client.post(SUBMISSIONS, headers=finance, json=body).json()
    token = client.post(MOBILE + "-token", headers=finance, json={**body, "submission_id": draft["id"]}).json()["token"]
    assert client.delete(f"{SUBMISSIONS}/{draft['id']}", headers=finance).status_code == 204
    replacement = client.post(SUBMISSIONS, headers=finance, json=body).json()
    assert replacement["id"] == draft["id"] and replacement["submission_no"] != draft["submission_no"]
    assert_mobile_revoked(client, token)


@pytest.mark.parametrize("bound", [False, True])
def test_mobile_upload_and_ocr(server, bound):
    client, path = server
    finance = login(client, "finance1")
    body = {"work_date": WORK_DATE}
    draft = client.post(SUBMISSIONS, headers=finance, json=body).json()
    if bound:
        body["submission_id"] = draft["id"]
        assert client.post(MOBILE + "-token", headers=login(client, "finance2"), json=body).status_code == 403
    issued = client.post(MOBILE + "-token", headers=finance, json=body).json()
    token = issued["token"]
    headers = {"X-Mobile-Upload-Token": token}
    for auth in [{"data": {"token": token}}, {"params": {"token": token}}]:
        assert client.post(MOBILE + "/images", files=mobile_file(), **auth).status_code == 401
    for count in (1, 2):
        response = client.post(MOBILE + "/images", files=mobile_file(), headers=headers)
        assert response.status_code == 200, response.text
        result = response.json()
        assert set(result) == {"submission_id", "submission_no", "uploaded_count", "images"}
        if count == 1:
            sid = result["submission_id"]
            assert (sid == draft["id"]) is bound
        assert result["submission_id"] == sid
        (image,) = result["images"]
        assert image == {"id": image["id"], "original_filename": "sheet.png", "ocr_status": "pending"}
        info = client.get(MOBILE + "/info", headers=headers).json()
        assert info["submission_id"] == sid and info["submission_no"] == result["submission_no"]
        assert info["uploaded_count"] == result["uploaded_count"] == count
        detail = client.get(f"{SUBMISSIONS}/{sid}", headers=finance).json()
        assert detail["status"] == "draft" and detail["work_date"] == WORK_DATE
        assert detail["version"] == draft["version"] + 2 * count
        assert detail["images"][-1]["ocr_status"] == "completed"

    local = {"X-Shutdown-Token": path.read_text()}
    assert client.post(DRAIN, headers=local).json()["draining"]
    assert client.post(MOBILE + "/images", headers=headers, files=mobile_file()).status_code == 503
    assert not client.post(DRAIN, headers=local, json={"enabled": False}).json()["draining"]
    with database.SessionLocal() as db:
        db.get(Submission, sid).status = "approved"
        db.commit()
    body["submission_id"] = sid
    assert client.post(MOBILE + "-token", headers=finance, json=body).status_code == 400
    assert client.get(MOBILE + "/info", headers=headers).status_code == 400
    assert client.post(MOBILE + "/images", headers=headers, files=mobile_file()).status_code == 400


def test_token_and_permissions(server):
    client, path = server
    token = path.read_text()
    assert len(token) >= 43
    if os.name == "posix":
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    local = {"X-Shutdown-Token": token}
    admin = login(client, "admin")
    finance = login(client, "finance1")
    remote = TestClient(main.app, client=("192.168.1.10", 12345))
    for method, url in [("GET", CHECK), ("POST", DRAIN), ("POST", STOP)]:
        for headers in [{}, {"X-Shutdown-Token": "wrong"}, finance]:
            assert client.request(method, url, headers=headers).status_code == 403
        assert remote.request(method, url, headers=local).status_code == 403
        assert remote.request(method, url, headers=admin).status_code == (
            403 if url in (DRAIN, STOP) else 200
        )
        for headers in [local, admin]:
            response = client.request(method, url, headers=headers)
            assert response.status_code == 200
            assert token not in response.text
            if url == STOP:
                assert response.json() == {"status": "shutting_down"}
    assert system._trigger_shutdown.call_count == 2


def test_drain_and_active_users(server):
    client, path = server
    local = {"X-Shutdown-Token": path.read_text()}
    finance = login(client, "finance1")
    admin = login(client, "admin")
    assert client.get(CHECK, headers=admin).json()["can_shutdown_safely"]
    draft = client.post(SUBMISSIONS, headers=finance, json={}).json()
    url = f"{SUBMISSIONS}/{draft['id']}"
    assert client.post(DRAIN, headers=local).json() == {"draining": True}
    for endpoint in [SUBMISSIONS, url + "/images", url + "/images/1/reprocess"]:
        response = client.post(endpoint, headers=finance)
        assert response.status_code == 503
        assert "暂停新上传" in response.json()["detail"]
    image = f"/api/admin/submissions/{draft['id']}/images/1"
    for method, suffix in [("POST", "/reprocess"), ("PATCH", "/re-ocr/")]:
        response = client.request(method, image + suffix, headers=admin)
        assert response.status_code == 503
        assert "暂停新上传和重新识别" in response.json()["detail"]
    saved = client.put(
        url, headers=finance, json={"remark": "保存", "version": draft["version"]}
    )
    assert saved.status_code == 200, saved.text
    assert client.get(url, headers=finance).json()["remark"] == "保存"
    report = client.get(CHECK, headers=admin).json()
    assert report["draining"] and not report["can_shutdown_safely"]
    assert report["active_users_count"] == 1
    (user,) = report["active_users"]
    assert set(user) == {"display_name", "role", "last_seen_seconds_ago"}
    assert user["role"] == "finance"
    assert not client.post(DRAIN, headers=local, json={"enabled": False}).json()[
        "draining"
    ]
    assert client.post(SUBMISSIONS, headers=finance, json={}).status_code == 201
    for uid, (name, role, seen) in main.app.state.system.users.items():
        main.app.state.system.users[uid] = name, role, seen - 601
    assert client.get(CHECK, headers=local).json()["can_shutdown_safely"]


def test_drain_waits_for_admitted_request(server, monkeypatch):
    client, path = server
    local = {"X-Shutdown-Token": path.read_text()}
    finance = login(client, "finance1")
    entered, release = Event(), Event()
    generate = finance_api._generate_submission_no

    def pause_before_insert(db):
        entered.set()
        assert release.wait(10)
        return generate(db)

    monkeypatch.setattr(finance_api, "_generate_submission_no", pause_before_insert)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(client.post, SUBMISSIONS, headers=finance, json={})
        try:
            assert entered.wait(10)
            assert client.post(DRAIN, headers=local).json()["draining"]
            report = client.get(CHECK, headers=local).json()
            assert report["active_ocr_count"] == report["active_users_count"] == 0
            assert report["in_flight_requests"] >= 1
            assert report["can_shutdown_safely"] is False
        finally:
            release.set()
        assert pending.result().status_code == 201
    assert client.get(CHECK, headers=local).json()["in_flight_requests"] == 0


def test_drain_tracks_in_flight_save(server, monkeypatch):
    client, path = server
    local = {"X-Shutdown-Token": path.read_text()}
    finance = login(client, "finance1")
    draft = client.post(SUBMISSIONS, headers=finance, json={}).json()
    assert client.post(DRAIN, headers=local).json()["draining"]
    # 排除建单用户的活跃记录，确保仅在途保存就能阻止安全停服。
    main.app.state.system.users.clear()
    entered, release = Event(), Event()
    lock_submission = finance_api._lock_editable_submission

    def pause_before_save(db, submission_id, user_id):
        entered.set()
        assert release.wait(10)
        return lock_submission(db, submission_id, user_id)

    monkeypatch.setattr(finance_api, "_lock_editable_submission", pause_before_save)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(
            client.put,
            f"{SUBMISSIONS}/{draft['id']}",
            headers=finance,
            json={"remark": "保存", "version": draft["version"]},
        )
        try:
            assert entered.wait(10)
            report = client.get(CHECK, headers=local).json()
            assert report["active_ocr_count"] == report["active_users_count"] == 0
            assert report["in_flight_requests"] >= 1
            assert report["can_shutdown_safely"] is False
            conflict = client.post(STOP, headers=local)
            assert conflict.status_code == 409
            assert conflict.json()["detail"] == "仍有在途写请求或识别任务未完成，暂无法停服"
            system._trigger_shutdown.assert_not_called()
        finally:
            release.set()
        saved = pending.result()
        assert saved.status_code == 200
    report = client.get(CHECK, headers=local).json()
    assert report["in_flight_requests"] == report["active_ocr_count"] == 0
    assert client.post(STOP, headers=local).status_code == 200
    assert main.app.state.system._shutting_down is True
    system._trigger_shutdown.assert_called_once_with()
    rejected = client.put(
        f"{SUBMISSIONS}/{draft['id']}", headers=finance,
        json={"remark": "再次保存", "version": saved.json()["version"]},
    )
    assert rejected.status_code == 503
    assert rejected.json()["detail"] == "系统正在执行最终停服，请稍后重新启动后再保存"
    assert client.get(CHECK, headers=local).json()["in_flight_requests"] == 0


def test_shutdown_waits_for_export(server, monkeypatch):
    client, path = server
    local = {"X-Shutdown-Token": path.read_text()}
    admin = login(client, "admin")
    entered, release = Event(), Event()
    log_audit = admin_api.log_audit

    def pause_before_audit(*args, **kwargs):
        entered.set()
        assert release.wait(10)
        return log_audit(*args, **kwargs)

    monkeypatch.setattr(admin_api, "log_audit", pause_before_audit)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(client.get, "/api/admin/export?format=csv&confirm_mock=true", headers=admin)
        try:
            assert entered.wait(10)
            assert client.get(CHECK, headers=local).json()["in_flight_requests"] == 1
            assert client.post(STOP, headers=local).status_code == 409
            system._trigger_shutdown.assert_not_called()
        finally:
            release.set()
        assert pending.result().status_code == 200
    assert client.post(STOP, headers=local).status_code == 200
    for url in ["/api/admin/export", "/api/admin/submissions/1/export", f"{SUBMISSIONS}/1/export"]:
        assert client.get(url, headers=admin).status_code == 503
    assert client.get(CHECK, headers=local).json()["in_flight_requests"] == 0


def test_reapproved_submission_needs_new_export(server):
    client, path = server
    local = {"X-Shutdown-Token": path.read_text()}
    now = datetime.now()
    with database.SessionLocal() as db:
        sub = Submission(
            submission_no="reapproved",
            uploader_id=db.scalar(select(User.id).where(User.username == "finance1")),
            work_date=date.today(),
            status="approved",
            reviewed_at=now - timedelta(minutes=2),
        )
        db.add(sub)
        db.flush()
        export = {"action": "export.submission", "resource_type": "submission", "resource_id": str(sub.id)}
        db.add(AuditLog(**export, created_at=now - timedelta(minutes=1)))
        db.commit()
        assert client.get(CHECK, headers=local).json()["today_unexported"] == 0
        sub.status = "pending_review"
        sub.reviewed_at = None
        db.commit()
        sub.status = "approved"
        sub.reviewed_at = now
        db.commit()
        assert client.get(CHECK, headers=local).json()["today_unexported"] == 1
        db.add(AuditLog(**export, created_at=now))
        db.commit()
        assert client.get(CHECK, headers=local).json()["today_unexported"] == 0


def test_shutdown_summary(server):
    client, path = server
    with database.SessionLocal() as db:
        uid = db.scalar(select(User.id).where(User.username == "finance1"))
        today = date.today()
        for i, status in enumerate(
            ["draft", "pending_review", "approved", "approved", "draft"]
        ):
            sub = Submission(
                submission_no=str(i),
                uploader_id=uid,
                status=status,
                work_date=today if i < 4 else today - timedelta(days=1),
            )
            db.add(sub)
            db.flush()
            if i == 2:
                db.add(
                    AuditLog(
                        action="export.submission",
                        resource_type="submission",
                        resource_id=str(sub.id),
                    )
                )
        for i, status in enumerate(["pending", "processing", "failed"]):
            db.add(
                SubmissionImage(
                    submission_id=sub.id,
                    sort_order=i,
                    orig_file_path="a",
                    proc_file_path="b",
                    original_filename="a.jpg",
                    ocr_status=status,
                )
            )
        db.commit()
    report = client.get(CHECK, headers={"X-Shutdown-Token": path.read_text()}).json()
    assert report["active_ocr_count"] == 2
    assert not report["can_shutdown_safely"] and not report["draining"]
    assert (
        report["today_drafts"]
        == report["today_pending"]
        == report["today_unexported"]
        == 1
    )
    assert report["ocr_provider"] == "mock" and report["is_mock_mode"]
    assert report["version"] == settings.resolved_app_version
    local = {"X-Shutdown-Token": path.read_text()}
    assert client.post(STOP, headers=local).status_code == 409
    system._trigger_shutdown.assert_not_called()
    assert client.post(STOP, headers=local, params={"force": True}).status_code == 200
    assert client.get(CHECK, headers=local).json()["draining"] is True
    system._trigger_shutdown.assert_called_once_with()


def test_remote_drain_rejected_and_active_user_blocks_admin_shutdown(server, monkeypatch):
    client, _ = server
    admin = login(client, "admin")
    finance = login(client, "finance1")
    # Finance user becomes active
    assert client.get("/api/finance/summary", headers=finance).status_code == 200
    # Local admin cannot shut down while another colleague is active
    blocked = client.post(STOP, headers=admin)
    assert blocked.status_code == 409
    assert "同事在线" in blocked.json()["detail"]
    system._trigger_shutdown.assert_not_called()
    # Remote admin cannot toggle drain or shut down
    monkeypatch.setattr(system, "_local", lambda _req: False)
    assert client.post(DRAIN, headers=admin, json={"enabled": True}).status_code == 403
    assert client.post(STOP, headers=admin).status_code == 403
