import asyncio
import io
import json
from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import select

from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import OcrCall, Submission, SubmissionImage, User
from app.services import ocr_pipeline
from app.services.ocr.factory import get_ocr_provider
from app.services.ocr.mock import MockOCRProvider
from app.services.ocr.schema import (
    DailyCellExtraction,
    DateColumnHeader,
    RawSheetExtraction,
    RedInkCandidate,
    RowExtraction,
    SheetHeaderExtraction,
    TextValueField,
)
from app.services.reconcile import (
    EditableDailyCellInput,
    EditableRecordInput,
    EditableSheetInput,
    MasterAliasRule,
    MasterDataContext,
    MasterEmployee,
    MasterPieceRate,
    reconcile_extracted_sheet,
    revalidate_sheet_state,
)
from app.services.settings_service import EffectiveConfig, SettingsService


def _sample_master() -> MasterDataContext:
    return MasterDataContext(
        employees_by_code={
            "506": MasterEmployee(emp_code="506", name="员工506", workshop="毛条车间", is_active=True),
            "514": MasterEmployee(emp_code="514", name="员工514", workshop="毛条车间", is_active=True),
        },
        piece_rates=[
            MasterPieceRate(product_key="撕片", process_type="main", unit_price=Decimal("2.3000")),
        ],
        alias_rules=[
            MasterAliasRule(raw_pattern="52克/2码 净毛34克 车3道", canonical_value="撕片", priority=120),
        ],
    )


def _clean_extracted_sheet(qty1: float, qty2: float) -> RawSheetExtraction:
    total = qty1 + qty2
    return RawSheetExtraction(
        sheet_no_raw="No 0018537",
        document_confidence=0.96,
        header=SheetHeaderExtraction(
            product_name_raw="",
            price_field_text_raw="52克/2码 净毛34克 车3道",
            date_columns=[DateColumnHeader(col_index=1, raw_text="13日", day_number=13)],
            upper_grand_total=TextValueField(raw_text=str(int(total)), value=total, confidence=0.97),
        ),
        red_ink_candidates=[
            RedInkCandidate(text_raw="2.30", numeric_value=2.30, zone="header_or_title", confidence=0.96),
        ],
        rows=[
            RowExtraction(
                row_seq=1,
                section="upper_main",
                block_index=1,
                emp_label_raw="506",
                daily_cells=[
                    DailyCellExtraction(col_index=1, raw_text=str(int(qty1)), value=qty1, confidence=0.96)
                ],
                row_total=TextValueField(raw_text=str(int(qty1)), value=qty1, confidence=0.97),
            ),
            RowExtraction(
                row_seq=2,
                section="upper_main",
                block_index=1,
                emp_label_raw="514",
                daily_cells=[
                    DailyCellExtraction(col_index=1, raw_text=str(int(qty2)), value=qty2, confidence=0.96)
                ],
                row_total=TextValueField(raw_text=str(int(qty2)), value=qty2, confidence=0.97),
            ),
        ],
    )


def _clean_editable_sheet(qty1: float, qty2: float) -> EditableSheetInput:
    total = qty1 + qty2
    return EditableSheetInput(
        sheet_no="0018537",
        normalized_product="撕片",
        date_columns=[{"col_index": 1, "raw_text": "13日", "day_number": 13}],
        upper_grand_total=total,
        records=[
            EditableRecordInput(
                row_index=0,
                section="upper_main",
                block_index=1,
                emp_label_raw="506",
                staff_code="506",
                staff_name="员工506",
                workshop="毛条车间",
                process_type="main",
                product_spec="撕片",
                quantity=qty1,
                unit="条",
                unit_price=Decimal("2.30"),
                confidence=0.96,
                daily_cells=[
                    EditableDailyCellInput(
                        col_index=1, day_number=13, date_header_raw="13日", raw_text=str(int(qty1)), value=qty1
                    )
                ],
            ),
            EditableRecordInput(
                row_index=1,
                section="upper_main",
                block_index=1,
                emp_label_raw="514",
                staff_code="514",
                staff_name="员工514",
                workshop="毛条车间",
                process_type="main",
                product_spec="撕片",
                quantity=qty2,
                unit="条",
                unit_price=Decimal("2.30"),
                confidence=0.96,
                daily_cells=[
                    EditableDailyCellInput(
                        col_index=1, day_number=13, date_header_raw="13日", raw_text=str(int(qty2)), value=qty2
                    )
                ],
            ),
        ],
    )


def _make_png_bytes() -> bytes:
    img = Image.new("RGB", (1000, 1400), color=(255, 255, 255))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_workload_high_warning_in_reconcile_and_revalidate():
    master = _sample_master()

    # Above threshold (upper_sum = 600 > 500) -> WORKLOAD_HIGH_WARNING emitted
    rec_high = reconcile_extracted_sheet(
        _clean_extracted_sheet(300, 300),
        master,
        workload_high_warning_threshold=500.0,
    )
    high_codes = {f.code for f in rec_high.sheet_flags}
    assert "WORKLOAD_HIGH_WARNING" in high_codes
    assert rec_high.triage_status == "yellow"

    val_high = revalidate_sheet_state(
        _clean_editable_sheet(300, 300),
        master,
        workload_high_warning_threshold=500.0,
    )
    assert "WORKLOAD_HIGH_WARNING" in {f.code for f in val_high.sheet_flags}
    assert val_high.triage_status == "yellow"

    # Below or equal threshold (upper_sum = 400 <= 500) -> WORKLOAD_HIGH_WARNING absent
    rec_ok = reconcile_extracted_sheet(
        _clean_extracted_sheet(200, 200),
        master,
        workload_high_warning_threshold=500.0,
    )
    assert "WORKLOAD_HIGH_WARNING" not in {f.code for f in rec_ok.sheet_flags}
    assert rec_ok.triage_status == "green"

    val_ok = revalidate_sheet_state(
        _clean_editable_sheet(200, 200),
        master,
        workload_high_warning_threshold=500.0,
    )
    assert "WORKLOAD_HIGH_WARNING" not in {f.code for f in val_ok.sheet_flags}
    assert val_ok.triage_status == "green"


def test_auto_verify_green_false_disables_auto_verify():
    master = _sample_master()

    rec_true = reconcile_extracted_sheet(
        _clean_extracted_sheet(100, 100),
        master,
        workload_high_warning_threshold=500.0,
        auto_verify_green=True,
    )
    assert rec_true.triage_status == "green"
    assert rec_true.auto_verify_eligible is True

    rec_false = reconcile_extracted_sheet(
        _clean_extracted_sheet(100, 100),
        master,
        workload_high_warning_threshold=500.0,
        auto_verify_green=False,
    )
    assert rec_false.triage_status == "green"
    assert rec_false.auto_verify_eligible is False

    val_false = revalidate_sheet_state(
        _clean_editable_sheet(100, 100),
        master,
        workload_high_warning_threshold=500.0,
        auto_verify_green=False,
    )
    assert val_false.triage_status == "green"
    assert val_false.auto_verify_eligible is False


def test_unknown_ocr_provider_raises_value_error():
    cfg = EffectiveConfig(ocr_provider="nonexistent_engine")
    with pytest.raises(ValueError, match="Unsupported OCR provider"):
        get_ocr_provider(config=cfg)


@pytest.fixture()
def pipeline_image(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "pipeline_test.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(config_module.settings, "DATABASE_URL", f"sqlite:///{db_file}")
    monkeypatch.setattr(config_module.settings, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(config_module.settings, "OCR_PROVIDER", "mock")

    engine = db_module._make_engine(f"sqlite:///{db_file}")
    SessionLocal = db_module.sessionmaker(
        bind=engine, autocommit=False, autoflush=False, expire_on_commit=False
    )
    db_module.Base.metadata.create_all(bind=engine)
    SettingsService.invalidate_cache()

    monkeypatch.setattr(
        ocr_pipeline, "get_ocr_provider", lambda config=None: MockOCRProvider(delay_seconds=0)
    )

    try:
        with SessionLocal() as db:
            seed_default_users(db)
            seed_default_master_data(db)
            admin = db.scalar(select(User).where(User.username == "admin"))
            finance = db.scalar(select(User).where(User.username == "finance1"))
            assert admin is not None and finance is not None

            secret_key = "sk-pipeline-secret-must-not-be-in-snapshot"
            SettingsService.update_many(
                db,
                [
                    {"key": "ocr.api_key", "value": secret_key},
                    {"key": "validation.workload_high_warning_threshold", "value": 888.0},
                    {"key": "reconcile.auto_verify_green", "value": False},
                ],
                actor_id=admin.id,
            )

            img_bytes = _make_png_bytes()
            orig_rel = "orig/test_sheet.png"
            proc_rel = "proc/test_sheet.png"
            (upload_dir / "orig").mkdir(parents=True, exist_ok=True)
            (upload_dir / "proc").mkdir(parents=True, exist_ok=True)
            (upload_dir / orig_rel).write_bytes(img_bytes)
            (upload_dir / proc_rel).write_bytes(img_bytes)

            sub = Submission(
                submission_no="SUB-20261219-0001",
                uploader_id=finance.id,
                work_date=date(2026, 12, 19),
                status="draft",
            )
            db.add(sub)
            db.flush()
            img = SubmissionImage(
                submission_id=sub.id,
                orig_file_path=orig_rel,
                proc_file_path=proc_rel,
                original_filename="sample_0018537.png",
                sort_order=0,
                ocr_status="pending",
            )
            db.add(img)
            db.commit()
            image_id = img.id

        yield SessionLocal, image_id, secret_key
    finally:
        SettingsService.invalidate_cache()
        engine.dispose()


def test_ocr_pipeline_writes_snapshot_without_api_key_and_creates_ocr_call(pipeline_image):
    SessionLocal, image_id, secret_key = pipeline_image
    asyncio.run(ocr_pipeline.run_image_ocr_pipeline(image_id, session_factory=SessionLocal))

    with SessionLocal() as db:
        img = db.get(SubmissionImage, image_id)
        assert img is not None
        assert img.ocr_status == "completed"
        assert img.config_snapshot_json is not None
        assert secret_key not in img.config_snapshot_json
        snap = json.loads(img.config_snapshot_json)
        assert "ocr.api_key" not in snap
        assert snap["validation.workload_high_warning_threshold"] == 888.0
        assert snap["reconcile.auto_verify_green"] is False

        ocr_calls = db.scalars(select(OcrCall).where(OcrCall.image_id == image_id)).all()
        assert len(ocr_calls) == 1
        assert ocr_calls[0].provider == "mock"
        assert ocr_calls[0].status == "ok"
        assert ocr_calls[0].latency_ms >= 0
        assert ocr_calls[0].prompt_tokens is None
        assert ocr_calls[0].completion_tokens is None
        assert ocr_calls[0].retry_count == 0


@pytest.mark.parametrize(
    ("failure_stage", "expected"),
    [
        (None, (220, 50, 4)),
        ("preprocess_image", (100, 20, 1)),
        ("extract", (220, 50, 4)),
        ("reconcile_extracted_sheet", (220, 50, 4)),
    ],
)
def test_orientation_retry_sums_tokens(pipeline_image, monkeypatch, failure_stage, expected):
    SessionLocal, image_id, _ = pipeline_image
    attempts = iter([(90, 100, 20, 1), (0, 120, 30, 2)])

    async def fake_extract(self, image_path, vocab_terms=None):
        orientation, pt, ct, retries = next(attempts)
        self.last_usage = {"prompt_tokens": pt, "completion_tokens": ct}
        self.last_retry_count = retries
        if orientation == 0 and failure_stage == "extract":
            raise RuntimeError("orientation retry failed")
        sheet = _clean_extracted_sheet(100, 100)
        sheet.image_orientation_deg = orientation
        return sheet, {"usage": self.last_usage, "retry_count": retries}

    def fail(*args, **kwargs):
        raise RuntimeError(failure_stage)

    monkeypatch.setattr(MockOCRProvider, "extract", fake_extract)
    if failure_stage in {"preprocess_image", "reconcile_extracted_sheet"}:
        monkeypatch.setattr(ocr_pipeline, failure_stage, fail)
    asyncio.run(ocr_pipeline.run_image_ocr_pipeline(image_id, session_factory=SessionLocal))
    with SessionLocal() as db:
        call = db.scalars(select(OcrCall).where(OcrCall.image_id == image_id)).one()
        assert call.status == ("failed" if failure_stage else "ok")
        assert call.error_code == ("RuntimeError" if failure_stage else None)
        assert (call.prompt_tokens, call.completion_tokens, call.retry_count) == expected


def test_approved_submission_detail_does_not_drift_on_threshold_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    db_file = tmp_path / "approved_drift_test.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(config_module.settings, "DATABASE_URL", f"sqlite:///{db_file}")
    monkeypatch.setattr(config_module.settings, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(config_module.settings, "OCR_PROVIDER", "mock")

    test_engine = db_module._make_engine(f"sqlite:///{db_file}")
    TestSessionLocal = db_module.sessionmaker(
        bind=test_engine, autocommit=False, autoflush=False, expire_on_commit=False
    )

    monkeypatch.setattr(db_module, "engine", test_engine)
    monkeypatch.setattr(db_module, "SessionLocal", TestSessionLocal)

    from app import main as main_module

    monkeypatch.setattr(main_module, "engine", test_engine)
    monkeypatch.setattr(main_module, "SessionLocal", TestSessionLocal)

    class _CleanProvider(MockOCRProvider):
        async def extract(self, image_path: Path, vocab_terms=None):
            return _clean_extracted_sheet(150, 150), {
                "provider": "mock",
                "model": "mock-v1",
                "prompt_version": "test-v1",
            }

    monkeypatch.setattr(
        ocr_pipeline, "get_ocr_provider", lambda config=None: _CleanProvider(delay_seconds=0)
    )

    db_module.Base.metadata.create_all(bind=test_engine)
    with TestSessionLocal() as db:
        seed_default_users(db)
        seed_default_master_data(db)

    SettingsService.invalidate_cache()

    def override_get_db():
        db = TestSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[db_module.get_db] = override_get_db
    try:
        with TestClient(app) as client:
            f_token = client.post(
                "/api/auth/login", json={"username": "finance1", "password": "finance123"}
            ).json()["access_token"]
            a_token = client.post(
                "/api/auth/login", json={"username": "admin", "password": "admin123"}
            ).json()["access_token"]
            f_headers = {"Authorization": f"Bearer {f_token}"}
            a_headers = {"Authorization": f"Bearer {a_token}"}

            # Create submission & upload image under default thresholds (low_conf=0.85, workload=500)
            sub_resp = client.post(
                "/api/finance/submissions",
                json={"work_date": "2026-12-19", "remark": "drift-check"},
                headers=f_headers,
            )
            assert sub_resp.status_code == 201, sub_resp.text
            sub_id = sub_resp.json()["id"]

            up_resp = client.post(
                f"/api/finance/submissions/{sub_id}/images",
                files={"files": ("clean_sheet.png", _make_png_bytes(), "image/png")},
                headers=f_headers,
            )
            assert up_resp.status_code == 200, up_resp.text

            # Submit & approve
            detail = client.get(f"/api/finance/submissions/{sub_id}", headers=f_headers).json()
            submit_resp = client.post(
                f"/api/finance/submissions/{sub_id}/submit",
                json={"version": detail["version"]},
                headers=f_headers,
            )
            assert submit_resp.status_code == 200, submit_resp.text

            approve_resp = client.post(
                f"/api/admin/submissions/{sub_id}/review",
                json={"action": "approve", "comment": "ok", "version": submit_resp.json()["version"]},
                headers=a_headers,
            )
            assert approve_resp.status_code == 200, approve_resp.text

            detail_before = client.get(
                f"/api/admin/submissions/{sub_id}", headers=a_headers
            ).json()
            assert detail_before["status"] == "approved"
            assert detail_before["validation"]["warning_count"] == 0
            assert detail_before["validation"]["thresholds"]["ocr_low_confidence"] == 0.85
            assert detail_before["validation"]["thresholds"]["workload_high_warning"] == 500.0
            assert detail_before["images"][0]["flags"] == []
            assert all(r["flags"] == [] for r in detail_before["records"])

            # Dramatically tighten both thresholds so live recomputation would trigger warnings:
            # record confidence is 0.96 (< 0.99) and upper_sum is 300 (> 100)
            put_resp = client.put(
                "/api/admin/settings",
                json={
                    "items": [
                        {"key": "validation.ocr_low_confidence_threshold", "value": 0.99},
                        {"key": "validation.workload_high_warning_threshold", "value": 100.0},
                    ]
                },
                headers=a_headers,
            )
            assert put_resp.status_code == 200, put_resp.text

            # Approved submission detail must NOT drift (uses persisted flags & config snapshot)
            detail_after = client.get(
                f"/api/admin/submissions/{sub_id}", headers=a_headers
            ).json()
            assert detail_after["validation"]["warning_count"] == 0
            assert detail_after["validation"]["error_count"] == 0
            assert detail_after["validation"]["thresholds"] == detail_before["validation"]["thresholds"]
            assert detail_after["images"][0]["flags"] == []
            assert detail_after["images"][0]["triage_status"] == "green"
            assert all(r["flags"] == [] for r in detail_after["records"])
    finally:
        SettingsService.invalidate_cache()
        app.dependency_overrides.clear()
        test_engine.dispose()
