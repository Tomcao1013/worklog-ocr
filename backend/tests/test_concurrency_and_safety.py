import asyncio
import io
from datetime import timedelta

import pytest
from PIL import Image
from sqlalchemy import event
from test_files_thumb_and_recovery import _login, _make_png_bytes
from test_files_thumb_and_recovery import test_env as test_env  # noqa: PLC0414

from app.models import AuditLog, OcrCall, Submission, SubmissionImage, WorkRecord
from app.services import ocr_pipeline
from app.services.ocr.mock import MockOCRProvider
from app.services.ocr_pipeline import run_image_ocr_pipeline


@pytest.fixture()
def draft(test_env):
    client, _, _ = test_env
    client.headers.update(_login(client, "finance1", "finance123"))
    sub = client.post("/api/finance/submissions", json={}).json()
    return client, f"/api/finance/submissions/{sub['id']}"


def upload(client, url, name="sample_0018537.png"):
    response = client.post(
        f"{url}/images", files={"files": (name, _make_png_bytes(), "image/png")}
    )
    assert response.status_code == 200, response.text
    return client.get(url).json()


@pytest.mark.parametrize("kwargs", [{}, {"json": {}}, {"json": {"version": None}}])
def test_submit_requires_version(draft, kwargs):
    client, url = draft
    result = client.post(f"{url}/submit", **kwargs)
    assert result.status_code == 400
    assert result.json()["detail"] == "提交审核必须提供当前单据版本号，请刷新后重试"


def test_submit_rejects_version_before_other_window_save(draft):
    client, url = draft
    before = upload(client, url)
    saved = client.put(url, json={"version": before["version"], "remark": "窗口 B", "deleted_record_ids": []})
    assert saved.status_code == 200, saved.text
    assert saved.json()["version"] > before["version"]

    result = client.post(f"{url}/submit", json={"version": before["version"]})
    assert result.status_code == 409
    assert result.json()["detail"] == "单据已被其他窗口修改，请刷新核对后再提交"
    after = client.get(url).json()
    assert after["status"] == "draft"
    assert after["version"] == saved.json()["version"]
    assert after["remark"] == "窗口 B"


@pytest.mark.parametrize("action", ["save", "submit"])
def test_response_snapshot_precedes_next_writer(draft, test_env, action):
    client, url = draft
    _, Session, _ = test_env
    before = upload(client, url)

    @event.listens_for(Session, "after_commit", once=True)
    def next_writer(db):
        with Session.begin() as other:
            sub = other.get(Submission, before["id"])
            sub.version += 1
            sub.remark = "窗口 B"

    payload = {"version": before["version"]}
    if action == "save":
        result = client.put(url, json={**payload, "remark": "窗口 A", "deleted_record_ids": []})
    else:
        result = client.post(f"{url}/submit", json=payload)
    assert result.status_code == 200, result.text
    snapshot = result.json()
    assert snapshot["version"] == before["version"] + 1
    assert snapshot["remark"] == ("窗口 A" if action == "save" else before["remark"])
    after = client.get(url).json()
    assert after["version"] == snapshot["version"] + 1
    assert after["remark"] == "窗口 B"


def test_delete_empty_draft_owner_only(draft):
    client, url = draft
    other = _login(client, "finance2", "finance123")
    assert client.delete(url, headers=other).status_code == 400
    assert client.delete(url).status_code == 204
    assert client.get(url).status_code == 404


@pytest.mark.parametrize("case", ["image", "record", "rejected", "approved"])
def test_refuse_delete_nonempty_or_non_draft(draft, test_env, case):
    client, url = draft
    _, Session, _ = test_env
    detail = client.get(url).json()
    if case == "image":
        uploaded = upload(client, url)
        result = client.put(url, json={
            "version": uploaded["version"], "records": [],
            "deleted_record_ids": [row["id"] for row in uploaded["records"]],
        })
        assert result.status_code == 200, result.text
        assert result.json()["images"] and not result.json()["records"]
    elif case == "record":
        result = client.put(url, json={"version": detail["version"], "records": [{"note": "人工新增"}]})
        assert result.status_code == 200, result.text
        assert result.json()["records"]
    else:
        with Session() as db:
            db.get(Submission, detail["id"]).status = case
            db.commit()
    assert client.delete(url).status_code == 400
    assert client.get(url).status_code == 200


@pytest.mark.parametrize("mode", ["explicit", "empty", "legacy"])
def test_save_preserves_unpolled_sibling(draft, mode):
    client, url = draft
    first = upload(client, url)["records"]
    latest = upload(client, url, "sample_0018730.png")
    all_rows = latest["records"]
    assert len(all_rows) > len(first) > 2
    payload = {"version": latest["version"], "records": [first[0]]}
    if mode == "legacy":
        rejected = client.put(url, json=payload)
        assert rejected.status_code == 400
        assert rejected.json()["detail"] == "删除记录必须显式提供 deleted_record_ids，请刷新页面后重试"
        assert client.get(url).json()["records"] == all_rows
        return
    deleted = {first[1]["id"]} if mode == "explicit" else set()
    payload["deleted_record_ids"] = list(deleted)
    saved = client.put(url, json=payload)
    assert saved.status_code == 200, saved.text
    assert {r["id"] for r in saved.json()["records"]} == {r["id"] for r in all_rows} - deleted


def test_delete_image_requires_current_version(draft, test_env):
    client, url = draft
    _, _, root = test_env
    before = upload(client, url)
    endpoint = f"{url}/images/{before['records'][0]['image_id']}"
    files = {p for p in root.rglob("*") if p.is_file()}
    for params, code, message in [
        ({}, 400, "删除原图必须提供当前单据版本号，请刷新后重试"),
        ({"version": before["version"] - 1}, 409, "单据已被其他窗口修改，请刷新核对后再删除原图"),
    ]:
        result = client.delete(endpoint, params=params)
        assert result.status_code == code
        assert result.json()["detail"] == message
        after = client.get(url).json()
        for key in ("version", "images", "records"):
            assert after[key] == before[key]
        assert all(p.is_file() for p in files)


def test_delete_image_bumps_version_and_rejects_stale_references(draft):
    client, url = draft
    before = upload(client, url)
    row = before["records"][0]
    deleted = client.delete(f"{url}/images/{row['image_id']}", params={"version": before["version"]})
    assert deleted.status_code == 200, deleted.text
    version = before["version"] + 1
    assert deleted.json()["version"] == version
    for stale, message in [
        ({**row, "image_id": None}, "部分明细已被删除或更新，请刷新后重试"),
        ({**row, "id": None}, "关联原图已被删除，请刷新后重试"),
    ]:
        # Use the current version to exercise reference checks independently of optimistic locking.
        result = client.put(url, json={"version": version, "records": [stale], "deleted_record_ids": []})
        assert result.status_code == 409
        assert result.json()["detail"] == message
    after = client.get(url).json()
    assert after["version"] == version
    assert not after["records"] and not after["images"]


def test_failed_image_manual_entry_through_approval(draft, test_env, monkeypatch):
    client, url = draft
    _, Session, _ = test_env

    async def fail(*args, **kwargs):
        raise RuntimeError("原始识别失败证据")

    monkeypatch.setattr(MockOCRProvider, "extract", fail)
    before = upload(client, url)
    image_id = before["images"][0]["id"]
    switch = f"{url}/images/{image_id}/switch-to-manual"
    assert any(f["code"] == "OCR_FAILED" for f in before["images"][0]["flags"])
    assert client.post(f"{url}/submit", json={"version": before["version"]}).status_code == 400
    with Session() as db:
        raw = db.get(SubmissionImage, image_id).ocr_raw_json
        assert raw

    response = client.post(switch)
    assert response.status_code == 200, response.text
    manual = response.json()
    assert manual["version"] == before["version"] + 1
    assert manual["images"][0]["ocr_status"] == "manual"
    assert all(f["code"] != "OCR_FAILED" for f in manual["images"][0]["flags"])
    assert client.post(switch).status_code == 409
    saved = client.put(url, json={
        "version": manual["version"],
        "images": [{"id": image_id, "sheet_no": "0018537", "normalized_product": "撕片", "main_unit_price": 1}],
        "records": [{"image_id": image_id, "staff_code": "506", "product_spec": "撕片",
                     "quantity": 100, "unit_price": 1, "is_verified": True}],
    })
    assert saved.status_code == 200, saved.text
    submitted = client.post(f"{url}/submit", json={"version": saved.json()["version"]})
    assert submitted.status_code == 200, submitted.text
    detail = submitted.json()
    risks = {f["code"] for scope in ("record_issues", "sheet_issues")
             for flags in detail["validation"][scope].values() for f in flags
             if f["severity"] == "warning" and not f.get("resolved")}
    approved = client.post(
        f"/api/admin/submissions/{detail['id']}/review", headers=_login(client, "admin", "admin123"),
        json={"action": "approve", "version": detail["version"],
              "risk_acknowledgements": sorted(risks | {"MANUAL_AMOUNT_DELTA"})},
    )
    assert approved.status_code == 200 and approved.json()["status"] == "approved", approved.text
    assert client.post(switch).status_code == 400
    with Session() as db:
        assert db.get(SubmissionImage, image_id).ocr_raw_json == raw
        assert db.query(AuditLog).filter_by(action="image.switch_to_manual").count() == 1


@pytest.mark.parametrize("state", ["pending", "processing", "completed"])
def test_switch_to_manual_requires_failed_image(draft, test_env, state):
    client, url = draft
    _, Session, _ = test_env
    before = upload(client, url)
    image_id = before["images"][0]["id"]
    with Session.begin() as db:
        db.get(SubmissionImage, image_id).ocr_status = state
    assert client.post(f"{url}/images/{image_id}/switch-to-manual").status_code == 409
    assert client.get(url).json()["version"] == before["version"]


@pytest.mark.parametrize("body", [None, {}, {"version": None}, {"version": 0}])
def test_reprocess_rejects_missing_or_stale_version(draft, body):
    client, url = draft
    before = upload(client, url)
    result = client.post(f"{url}/images/{before['images'][0]['id']}/reprocess", json=body)
    if body == {"version": 0}:
        assert result.status_code == 409
        assert result.json()["detail"] == "单据已被其他窗口修改，请刷新核对后再重新识别"
    else:
        assert result.status_code == 400
        assert result.json()["detail"] == "重新识别必须提供当前单据版本号，请刷新后重试"
    assert client.get(url).json() == before


def test_reprocess_rotation_rebuilds_from_original(draft, test_env):
    client, url = draft
    _, Session, root = test_env
    before = upload(client, url)
    img = before["images"][0]
    endpoint = f"{url}/images/{img['id']}/reprocess"
    for invalid in (45, False, 90.0, "90", []):
        assert client.post(endpoint, json={"version": before["version"], "extra_rotate_cw": invalid}).status_code in (400, 422)
    with Session() as db:
        row = db.get(SubmissionImage, img["id"])
        orig, old = root / row.orig_file_path, root / row.proc_file_path
    original = orig.read_bytes()
    old.write_bytes(b"not a usable image")
    response = client.post(endpoint, json={"version": before["version"], "extra_rotate_cw": 90})
    assert response.status_code == 200, response.text
    queued = response.json()["images"][0]
    assert response.json()["version"] == before["version"] + 1
    assert queued["image_rev"] == img["image_rev"] + 1
    assert queued["ocr_generation"] == img["ocr_generation"] + 1
    assert queued["preprocess_meta"]["applied_extra_rotate_cw"] == 90
    assert orig.read_bytes() == original and not old.exists()
    with Session() as db:
        proc = root / db.get(SubmissionImage, img["id"]).proc_file_path
    with Image.open(proc) as rotated, Image.open(root / "thumbs" / f"{img['id']}.jpg") as thumb:
        assert rotated.size == (1600, 1200)
        assert thumb.size == (480, 360)

    proc.write_bytes(b"corrupt processed image")
    for angle, reset, expected in [(90, False, 180), (0, False, 180), (0, True, 0)]:
        latest = client.get(url).json()
        result = client.post(endpoint, json={
            "version": latest["version"], "extra_rotate_cw": angle, "reset_rotation": reset,
        })
        assert result.status_code == 200, result.text
        rebuilt = client.get(url).json()["images"][0]
        assert rebuilt["image_rev"] > latest["images"][0]["image_rev"]
        assert rebuilt["preprocess_meta"]["total_rotate_cw"] == expected
        assert rebuilt["preprocess_meta"]["applied_extra_rotate_cw"] == expected
        assert orig.read_bytes() == original


@pytest.mark.parametrize("legacy", [False, True])
def test_auto_rotation_adds_to_manual_rotation(draft, test_env, monkeypatch, legacy):
    client, url = draft
    _, Session, root = test_env
    source = Image.new("RGB", (1200, 1600), "white")
    source.paste("black", (0, 0, 600, 800))
    buf = io.BytesIO()
    source.save(buf, "PNG")
    response = client.post(f"{url}/images", files={"files": ("sample_0018537.png", buf.getvalue(), "image/png")})
    assert response.status_code == 200
    before = client.get(url).json()
    image_id = before["images"][0]["id"]
    extract = MockOCRProvider.extract
    angles = iter((90, 0))

    async def rotate(self, *args, **kwargs):
        sheet, meta = await extract(self, *args, **kwargs)
        return sheet.model_copy(update={"image_orientation_deg": next(angles)}), meta

    monkeypatch.setattr(MockOCRProvider, "extract", rotate)
    if legacy:
        async def run_with_legacy_meta(image_id, **kwargs):
            with Session.begin() as db:
                db.get(SubmissionImage, image_id).preprocess_meta_json = '{"applied_extra_rotate_cw": 90}'
            await run_image_ocr_pipeline(image_id, **kwargs)

        monkeypatch.setattr("app.api.finance.run_image_ocr_pipeline", run_with_legacy_meta)
    result = client.post(f"{url}/images/{image_id}/reprocess", json={
        "version": before["version"], "extra_rotate_cw": 90,
    })
    assert result.status_code == 200, result.text
    assert result.json()["images"][0]["preprocess_meta"]["total_rotate_cw"] == 90
    img = client.get(url).json()["images"][0]
    assert img["ocr_status"] == "completed"
    meta = img["preprocess_meta"]
    assert meta["auto_rotated_cw"] == 90
    assert meta["total_rotate_cw"] == meta["applied_extra_rotate_cw"] == 180
    with Session() as db:
        row = db.get(SubmissionImage, image_id)
        assert (root / row.orig_file_path).read_bytes() == buf.getvalue()
        proc = root / row.proc_file_path
    for path in (proc, root / "thumbs" / f"{image_id}.jpg"):
        with Image.open(path) as image:
            assert image.width < image.height
            assert image.getpixel((image.width - 10, image.height - 10))[0] < 10


def test_manual_rotation_commit_failure_keeps_files(draft, test_env):
    client, url = draft
    _, Session, root = test_env
    before = upload(client, url)
    image_id = before["images"][0]["id"]
    assert client.get(f"/api/files/images/{image_id}?variant=thumb").status_code == 200
    files = {p: p.read_bytes() for p in root.rglob("*") if p.is_file()}

    @event.listens_for(Session, "before_commit", once=True)
    def fail_commit(db):
        raise RuntimeError("旋转提交失败")

    with pytest.raises(RuntimeError, match="旋转提交失败"):
        client.post(f"{url}/images/{image_id}/reprocess", json={"version": before["version"], "extra_rotate_cw": 90})
    assert {p: p.read_bytes() for p in root.rglob("*") if p.is_file()} == files
    assert client.get(url).json()["version"] == before["version"]


def test_reprocess_generation_and_timing(draft):
    client, url = draft
    before = upload(client, url)
    img = before["images"][0]
    assert img["ocr_started_at"] and img["image_rev"] == 2
    queued = client.post(f"{url}/images/{img['id']}/reprocess", json={"version": before["version"]}).json()["images"][0]
    assert queued["ocr_generation"] == img["ocr_generation"] + 1
    assert queued["ocr_status"] == "pending" and queued["ocr_started_at"] is None
    after = client.get(url).json()
    done = after["images"][0]
    assert done["ocr_status"] == "completed" and done["ocr_started_at"]
    assert done["image_rev"] == img["image_rev"] + 1
    assert after["version"] == before["version"] + 2


@pytest.mark.parametrize("version_fields", [{}, {"version": None}], ids=["omitted", "null"])
def test_version_required_after_reprocess(draft, version_fields):
    client, url = draft
    before = upload(client, url)
    before["records"][0]["note"] = "旧窗口修改"
    queued = client.post(f"{url}/images/{before['images'][0]['id']}/reprocess", json={"version": before["version"]})
    assert queued.status_code == 200, queued.text
    latest = client.get(url).json()
    assert latest["images"][0]["ocr_status"] == "completed"
    assert latest["version"] > queued.json()["version"]
    assert latest["records"] and latest["records"] != before["records"]

    result = client.put(url, json={**version_fields, "records": before["records"], "deleted_record_ids": []})
    assert result.status_code == 400, result.text
    assert result.json()["detail"] == "保存必须提供当前单据版本号，请刷新后重试"
    after = client.get(url).json()
    assert after["version"] == latest["version"]
    assert after["records"] == latest["records"]


@pytest.mark.parametrize("role", ["finance", "admin"])
def test_reprocess_invalidates_other_window_before_ocr(draft, test_env, monkeypatch, role):
    client, url = draft
    _, Session, _ = test_env
    if role == "admin":
        async def fail_extract(*args, **kwargs):
            raise RuntimeError("识别失败")

        monkeypatch.setattr(MockOCRProvider, "extract", fail_extract)
    before = upload(client, url)
    headers = _login(client, "admin", "admin123") if role == "admin" else {}
    if role == "admin":
        assert before["images"][0]["ocr_status"] == "failed" and not before["records"]
        # SEC-001: admin cannot reprocess a finance draft
        denied = client.post(
            f"/api/admin/submissions/{before['id']}/images/{before['images'][0]['id']}/reprocess",
            headers=headers,
        )
        assert denied.status_code == 404
        # Move to rejected so both admin reprocess and finance stale PUT apply
        with Session() as db:
            db.get(Submission, before["id"]).status = "rejected"
            db.commit()
    monkeypatch.setattr(f"app.api.{role}.run_image_ocr_pipeline", lambda *args, **kwargs: None)
    queued = client.post(
        f"/api/{role}/submissions/{before['id']}/images/{before['images'][0]['id']}/reprocess",
        headers=headers,
        json={"version": before["version"]} if role == "finance" else None,
    )
    assert queued.status_code == 200, queued.text
    assert queued.json()["version"] == before["version"] + 1
    stale = client.put(url, json={"version": before["version"], "remark": "旧窗口", "deleted_record_ids": []})
    assert stale.status_code == 409
    assert stale.json()["detail"] == "该提交单已被其他窗口修改，请刷新后重试"


@pytest.mark.parametrize("ocr_status", ["pending", "processing"])
def test_save_only_completed_sibling_during_ocr(draft, test_env, ocr_status):
    client, url = draft
    _, Session, _ = test_env
    image_id = upload(client, url)["images"][0]["id"]
    upload(client, url, "sample_0018730.png")
    with Session() as db:
        db.get(SubmissionImage, image_id).ocr_status = ocr_status
        db.commit()
    detail = client.get(url).json()
    image = next(img for img in detail["images"] if img["id"] == image_id)
    row = next(r for r in detail["records"] if r["image_id"] == image_id and r["daily_cells"])
    sibling = next(r for r in detail["records"] if r["image_id"] != image_id)
    payload = {"version": detail["version"], "deleted_record_ids": []}
    for change in [
        {"records": [{**row, "id": None}]},
        {"records": [{**row, "note": "改动"}]},
        {"records": [{**row, "daily_cells": []}]},
        {"records": [{**row, "image_id": None}]},
        {"records": [{**sibling, "image_id": image_id}]},
        {"deleted_record_ids": [row["id"]]},
        {"images": [{**image, "sheet_no": "改动"}]},
    ]:
        result = client.put(url, json={**payload, **change})
        assert result.status_code == 409, result.text
        assert result.json()["detail"] == "部分原图正在识别中，暂不可编辑其明细，请稍后刷新"

    sibling["note"] = "已完成图片可编辑"
    saved = client.put(url, json={**payload, "images": detail["images"], "records": detail["records"]})
    assert saved.status_code == 200, saved.text
    rows = {r["id"]: r for r in saved.json()["records"]}
    assert rows[row["id"]] == row
    assert rows[sibling["id"]]["note"] == sibling["note"]


@pytest.mark.parametrize("fail", [False, True])
def test_stale_ocr_cannot_publish_success_or_failure(draft, test_env, monkeypatch, fail):
    client, url = draft
    _, Session, _ = test_env
    before = upload(client, url)
    img = before["images"][0]
    image_id = img["id"]
    generation = img["ocr_generation"]
    with Session() as db:
        db.get(SubmissionImage, image_id).ocr_status = "pending"
        db.commit()
    extract = MockOCRProvider.extract

    async def supersede(self, *args, **kwargs):
        with Session() as db:
            current = db.get(SubmissionImage, image_id)
            assert current.ocr_status == "processing" and current.ocr_started_at
            current.ocr_generation += 1
            current.ocr_status = "completed"
            current.ocr_raw_json = '{"new": true}'
            db.get(WorkRecord, before["records"][0]["id"]).note = "新代次"
            db.commit()
        if fail:
            raise RuntimeError("旧任务失败")
        return await extract(self, *args, **kwargs)

    monkeypatch.setattr(MockOCRProvider, "extract", supersede)
    # First run loses the race at publication; replay must stop before extraction.
    for _ in range(2):
        asyncio.run(run_image_ocr_pipeline(image_id, expected_generation=generation))
    with Session() as db:
        current = db.get(SubmissionImage, image_id)
        assert current.ocr_generation == generation + 1
        assert current.ocr_status == "completed" and current.ocr_raw_json == '{"new": true}'
        assert current.image_rev == img["image_rev"]
        assert db.get(WorkRecord, before["records"][0]["id"]).note == "新代次"
    assert client.get(url).json()["version"] == before["version"]


def test_delete_last_rows_without_deleting_unseen_sibling(draft):
    client, url = draft
    first = upload(client, url)["records"]
    latest = upload(client, url, "sample_0018730.png")
    sibling = {r["id"] for r in latest["records"]} - {r["id"] for r in first}
    assert sibling
    for deleted, remaining in [({r["id"] for r in first}, sibling), (sibling, set())]:
        result = client.put(url, json={"version": latest["version"], "records": [], "deleted_record_ids": list(deleted)})
        assert result.status_code == 200, result.text
        latest = result.json()
        assert {r["id"] for r in latest["records"]} == remaining


def test_duplicate_claim_and_completed_replay(draft, test_env, monkeypatch):
    client, url = draft
    _, Session, _ = test_env
    extract = MockOCRProvider.extract
    calls = 0

    async def duplicate(self, *args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            with Session() as db:
                img = db.query(SubmissionImage).one()
            await run_image_ocr_pipeline(img.id, expected_generation=img.ocr_generation)
        return await extract(self, *args, **kwargs)

    monkeypatch.setattr(MockOCRProvider, "extract", duplicate)
    img = upload(client, url)["images"][0]
    assert img["ocr_status"] == "completed"
    asyncio.run(run_image_ocr_pipeline(img["id"], expected_generation=img["ocr_generation"]))
    assert calls == 1
    with Session() as db:
        assert db.query(OcrCall).count() == 1


def test_initialization_failure_marks_failed(draft, monkeypatch):
    def fail(*args, **kwargs):
        raise RuntimeError("主数据不可用")

    monkeypatch.setattr(ocr_pipeline, "load_master_data_context", fail)
    img = upload(*draft)["images"][0]
    assert img["ocr_started_at"] and img["ocr_status"] == "failed"
    assert "主数据不可用" in img["ocr_error"]


def test_rotation_commit_failure_preserves_old_file(draft, test_env, monkeypatch):
    client, url = draft
    _, Session, root = test_env
    image_id = upload(client, url)["images"][0]["id"]
    with Session() as db:
        old_path = root / db.get(SubmissionImage, image_id).proc_file_path
    old_bytes = old_path.read_bytes()
    paths = set(root.rglob("*"))
    extract = MockOCRProvider.extract

    async def rotate(self, *args, **kwargs):
        sheet, meta = await extract(self, *args, **kwargs)
        return sheet.model_copy(update={"image_orientation_deg": 90}), meta

    @event.listens_for(Session, "before_commit")
    def fail_publish(db):
        if any(isinstance(obj, OcrCall) and obj.status == "ok" for obj in db.new):
            raise RuntimeError("旋转提交失败")

    monkeypatch.setattr(MockOCRProvider, "extract", rotate)
    response = client.post(f"{url}/images/{image_id}/reprocess", json={"version": client.get(url).json()["version"]})
    assert response.status_code == 200
    img = client.get(url).json()["images"][0]
    assert "旋转提交失败" in img["ocr_error"]
    assert old_path.read_bytes() == old_bytes and set(root.rglob("*")) == paths


@pytest.mark.parametrize("action", ["upload", "reprocess", "delete", "save", "submit"])
def test_approval_before_finance_write_lock(draft, test_env, action):
    client, url = draft
    _, Session, root = test_env
    before = upload(client, url)
    image_url = f"{url}/images/{before['images'][0]['id']}"
    files = {p for p in root.rglob("*") if p.is_file()}

    @event.listens_for(Session.kw["bind"], "before_cursor_execute")
    def approve(conn, cursor, statement, params, context, many):
        if statement == "BEGIN IMMEDIATE":
            with Session() as db:
                db.get(Submission, before["id"]).status = "approved"
                db.commit()

    if action == "upload":
        result = client.post(f"{url}/images", files={"files": ("a.png", _make_png_bytes(), "image/png")})
    elif action == "reprocess":
        result = client.post(f"{image_url}/reprocess", json={"version": before["version"]})
    elif action == "delete":
        result = client.delete(image_url, params={"version": before["version"]})
    elif action == "save":
        result = client.put(url, json={"version": before["version"], "records": [], "remark": "不可写"})
    else:
        result = client.post(f"{url}/submit", json={"version": before["version"]})
    assert result.status_code in (400, 409), result.text
    after = client.get(url).json()
    assert after["status"] == "approved"
    for key in ("version", "remark", "images", "records"):
        assert after[key] == before[key]
    assert files == {p for p in root.rglob("*") if p.is_file()}


@pytest.mark.parametrize("race", ["approved", "new_run"])
@pytest.mark.parametrize("fail", [False, True])
def test_ocr_publish_requires_current_run_and_unfrozen_parent(draft, test_env, monkeypatch, race, fail):
    _, Session, _ = test_env
    extract = MockOCRProvider.extract
    calls = 0

    async def supersede(self, *args, **kwargs):
        nonlocal calls
        calls += 1
        with Session() as db:
            img = db.query(SubmissionImage).one()
            if race == "approved":
                img.submission.status = "approved"
            else:
                img.ocr_started_at += timedelta(seconds=1)
            db.commit()
        if fail:
            raise RuntimeError("迟到的失败")
        return await extract(self, *args, **kwargs)

    monkeypatch.setattr(MockOCRProvider, "extract", supersede)
    detail = upload(*draft)
    assert not detail["records"] and detail["images"][0]["ocr_status"] == "processing"
    with Session() as db:
        assert db.query(OcrCall).count() == 0
        img = db.query(SubmissionImage).one()
        img.submission.status = "approved"
        img.ocr_status = "pending"
        db.commit()
    asyncio.run(run_image_ocr_pipeline(img.id))
    with Session() as db:
        assert db.get(SubmissionImage, img.id).ocr_status == "pending"
    assert calls == 1


@pytest.mark.parametrize("ext", ["heic", "heif"])
def test_invalid_heif_rolls_back_entire_upload(draft, test_env, ext):
    client, url = draft
    _, _, root = test_env
    response = client.post(f"{url}/images", files=[
        ("files", ("good.png", _make_png_bytes(), "image/png")),
        ("files", (f"bad.{ext}", b"invalid", f"image/{ext}")),
    ])
    assert response.status_code == 400
    assert "转为 JPG" in response.json()["detail"]
    assert not any(path.is_file() for path in root.rglob("*"))
    assert not client.get(url).json()["images"]
