from decimal import Decimal

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

from app.core.config import Settings
from app.core.database import Base
from app.core.seed import seed_default_master_data, seed_default_users
from app.models import (
    Employee,
    PieceRate,
    SpecVocabulary,
    Submission,
    SubmissionImage,
    User,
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
