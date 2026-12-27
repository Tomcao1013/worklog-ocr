from decimal import Decimal

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

from app import main
from app.core.config import Settings
from app.core.database import Base
from app.core.seed import seed_default_master_data, seed_default_users
from app.models import (
    AppSetting,
    Employee,
    PieceRate,
    SpecVocabulary,
    Submission,
    SubmissionImage,
    SubmissionReviewEvent,
    User,
    UserGuideProgress,
    WorkRecord,
    WorkRecordDailyCell,
    utc_now,
)


def test_settings_new_ocr_defaults():
    cfg = Settings(_env_file=None)
    assert cfg.OCR_IMAGE_MAX_EDGE == 2560
    assert cfg.OCR_STRUCTURED_MODE == "auto"
    assert cfg.OCR_MAX_RETRIES == 1
    assert cfg.OCR_DEFAULT_UNIT == "条"


def test_deleted_master_data_stays_deleted_after_restart():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    Session = sessionmaker(engine)
    with Session() as db:
        seed_default_master_data(db)
        for model in (Employee, PieceRate, SpecVocabulary):
            assert db.query(model).delete() > 0
        db.commit()

    with Session() as db:
        assert db.get(AppSetting, "master_data_seeded_v1") is not None
        seed_default_master_data(db)
        for model in (Employee, PieceRate, SpecVocabulary):
            assert db.scalar(select(model)) is None


@pytest.mark.parametrize("existing_db", [True, False])
def test_startup_seeds_empty_master_tables_only_on_new_db(tmp_path, monkeypatch, existing_db):
    engine = create_engine(f"sqlite:///{tmp_path / 'startup.db'}")
    sessions = sessionmaker(engine)
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "SessionLocal", sessions)
    monkeypatch.setattr(main.settings, "APP_ENV", "development")
    if existing_db:
        Base.metadata.create_all(engine)
        with sessions() as db:
            seed_default_users(db)
            assert db.scalar(select(User)) is not None
            assert db.get(AppSetting, "master_data_seeded_v1") is None

    with TestClient(main.app), sessions() as db:
        assert db.get(AppSetting, "master_data_seeded_v1").value_json == "1"
        for model in (Employee, PieceRate, SpecVocabulary):
            assert (db.scalar(select(model)) is None) == existing_db


def test_guide_upgrade_only_backfills_preexisting_roles_once(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'legacy.db'}")
    sessions = sessionmaker(engine)
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "SessionLocal", sessions)
    monkeypatch.setattr(main.settings, "APP_ENV", "development")
    monkeypatch.setattr(main.settings, "SEED_DEMO", True)
    monkeypatch.setenv("WORKLOG_SHUTDOWN_TOKEN_PATH", str(tmp_path / "shutdown.token"))
    Base.metadata.create_all(engine)
    UserGuideProgress.__table__.drop(engine)
    with sessions.begin() as db:
        for uid in range(1, 6):
            db.add(User(id=uid, username=f"old{uid}", display_name="old", password_hash="unused",
                        role="finance" if uid <= 2 else "admin"))
        db.flush()
        sub = Submission(submission_no="old", uploader_id=1, reviewer_id=3, work_date=utc_now().date())
        db.add(sub)
        db.flush()
        for actor, action in [(4, "reject"), (5, "reopen")]:
            db.add(SubmissionReviewEvent(submission_id=sub.id, actor_id=actor, action=action,
                                         from_status="pending_review", to_status="rejected"))

    with TestClient(main.app), sessions.begin() as db:
        assert db.get(AppSetting, "migration.user_guide_progress_v1") is not None
        assert {(p.user_id, p.role): (p.step, p.skipped) for p in db.scalars(select(UserGuideProgress))} == {
            (1, "finance"): ("completed", False), (2, "finance"): ("started", False),
            (3, "admin"): ("completed", False), (4, "admin"): ("completed", False),
            (5, "admin"): ("started", False),
        }
        progress = db.get(UserGuideProgress, (2, "finance"))
        progress.step, progress.skipped = "uploaded", True
    with TestClient(main.app), sessions() as db:
        progress = db.get(UserGuideProgress, (2, "finance"))
        assert progress.step == "uploaded" and progress.skipped
        assert len(db.scalars(select(UserGuideProgress)).all()) == 5


def test_legacy_master_data_is_not_backfilled():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with sessionmaker(engine)() as db:
        db.add(Employee(emp_code="400", name="正式员工", workshop="生产部"))
        db.commit()
        seed_default_master_data(db)
        assert db.scalars(select(Employee.name)).all() == ["正式员工"]
        assert db.scalar(select(PieceRate)) is None
        assert db.get(AppSetting, "master_data_seeded_v1") is not None


def test_three_tier_models_and_seed_idempotent(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'test.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    Session = sessionmaker(bind=engine)

    with Session() as db:
        seed_default_users(db)
        seed_default_master_data(db)
        # Re-run to verify idempotency
        seed_default_master_data(db)

        emps = db.scalars(select(Employee)).all()
        rates = db.scalars(select(PieceRate)).all()
        vocabs = db.scalars(select(SpecVocabulary)).all()

        emp_by_code = {e.emp_code: e for e in emps}
        assert len(emps) == 73
        # Spot-check real roster entries including 1-digit codes and whitespace-normalized names/workshops
        assert emp_by_code["6"].name == "曹亦民"
        assert emp_by_code["6"].workshop == "生产部"
        assert emp_by_code["7"].name == "曹静"
        assert emp_by_code["71"].name == "王贺芳"
        assert emp_by_code["71"].workshop == "工艺品车间"
        assert emp_by_code["400"].name == "王水芬"
        assert emp_by_code["400"].workshop == "拣毛车间"
        assert emp_by_code["504"].name == "方琴"
        assert emp_by_code["504"].workshop == "毛条车间"
        assert emp_by_code["506"].name == "马玲"
        assert "155" not in emp_by_code  # Not present in employee-db.xls
        assert len(rates) == 7
        rate_map = {(r.product_key, r.process_type, r.workshop): r.unit_price for r in rates}
        assert rate_map[("撕片", "main", "")] == Decimal("2.3000")
        assert rate_map[("撕片", "chemao", "")] == Decimal("0.5700")
        assert rate_map[("撕片", "chengmao", "")] == Decimal("0.0700")
        assert rate_map[("半绒18克加车好1条鸵鸟毛", "main", "")] == Decimal("2.1200")
        assert rate_map[("半绒18克加车好1条鸵鸟毛", "chemao", "")] == Decimal("0.6000")
        assert rate_map[("半绒18克加车好1条鸵鸟毛", "chengmao", "")] == Decimal("0.0700")
        assert rate_map[("55-60支 8-15cm 鸵鸟毛贴边胶带", "main", "")] == Decimal("2.5000")

        assert any(v.vocab_type == "hint_term" and v.raw_pattern == "全绒" for v in vocabs)
        assert any(v.vocab_type == "hint_term" and v.raw_pattern == "撕头尾毛" for v in vocabs)
        assert any(v.vocab_type == "alias_rule" and v.canonical_value == "撕片" for v in vocabs)
        assert any(
            v.vocab_type == "alias_rule" and v.canonical_value == "半绒18克加车好1条鸵鸟毛"
            for v in vocabs
        )
        assert any(
            v.vocab_type == "alias_rule" and v.canonical_value == "55-60支 8-15cm 鸵鸟毛贴边胶带"
            for v in vocabs
        )

        # Verify unique constraint on PieceRate
        db.add(PieceRate(product_key="撕片", process_type="main", unit_price=Decimal("2.50"), workshop=""))
        with pytest.raises(IntegrityError):
            db.flush()
        db.rollback()

        # Verify 3-tier attributes and cascade relationships
        assert hasattr(SubmissionImage, "sheet_no")
        assert hasattr(SubmissionImage, "triage_status")
        assert hasattr(WorkRecord, "daily_cells")
        assert hasattr(WorkRecordDailyCell, "is_red_ink")
        assert callable(utc_now)

        user = db.scalar(select(User).where(User.username == "finance1"))
        sub = Submission(submission_no="SUB-TEST-1", uploader_id=user.id, work_date=utc_now().date())
        db.add(sub)
        db.flush()
        img = SubmissionImage(
            submission_id=sub.id,
            orig_file_path="orig.jpg",
            proc_file_path="proc.jpg",
            original_filename="test.jpg",
        )
        db.add(img)
        db.flush()
        rec = WorkRecord(submission_id=sub.id, image_id=img.id, emp_label_raw="506", staff_code="506")
        rec.daily_cells.append(WorkRecordDailyCell(col_index=1, day_number=10, raw_text="20", value=20.0))
        db.add(rec)
        db.commit()

        assert len(sub.images) == 1
        assert len(sub.records) == 1
        assert len(sub.records[0].daily_cells) == 1
