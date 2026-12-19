# Worklog OCR — 四层混合手写工资单识别系统 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 `worklog-ocr` 从扁平单日 MVP 升级为面向真实手写「车间产量记录」的四层混合识别系统（L1 物理预处理 → L2 模块化 Skill + DeepSeek V4.1 Flash 原样转录 → L3 确定性仲裁与三道校验 + 主数据引擎 → L4 HITL 复核工作台 + 3 页签 `.xlsx` 导出 + Golden Set 离线评测）。

**Architecture:** 后端采用 FastAPI + SQLAlchemy (SQLite) 三层业务表（单据级 `SubmissionImage` / 行级 `WorkRecord` / 日级 `WorkRecordDailyCell`）配 3 张主数据表（`Employee` / `PieceRate` / `SpecVocabulary`）；上传即同步执行 L1（Pillow EXIF 转正 + 4:4:4 护红字压缩）并由 `BackgroundTasks` 异步跑 L2+L3，前端工作台以 L3 校验结果为单一真相源。

**Tech Stack:** Python 3.11+ (FastAPI, SQLAlchemy 2, Pydantic v2, httpx, Pillow, openpyxl, pytest, ruff), React 19, TypeScript 5.7, Tailwind CSS v4, Vite 6.

**Spec:** [docs/superpowers/specs/2026-12-19-four-layer-payroll-ocr-design.md](../specs/2026-12-19-four-layer-payroll-ocr-design.md)

## Global Constraints

- **Python / Backend**: `requires-python >= 3.11`，使用 `uv run pytest` 和 `uv run ruff check` 验证；仅新增 `pillow>=11.0.0` 与 `openpyxl>=3.1.5`，不引入 OpenCV 或重型 CV 依赖。
- **VLM 接口**: 面向 `deepseek v4.1 flash` 的 OpenAI 兼容 Chat Completions 多模态协议（`image_url` base64），支持 `OCR_STRUCTURED_MODE=auto|json_schema|json_object` 自动降级；严禁 VLM 自行算术平账。
- **数据库策略**: 直接重建 SQLite 开发库 `storage/data/worklog.db`，通过 `seed.py` 幂等初始化默认账号与样张示例主数据，不做旧表数据迁移。
- **绿灯分流（方案 A）**: 单据初次识别即全绿（`triage_status == "green"`）时，自动将该单所有记录置 `is_verified = True`，财务可一键提交；依然保留管理员终审复验与导出闭环。
- **金额与数值精度**: 金额严格使用 `Decimal` 四舍五入至 2 位小数（`ROUND_HALF_UP`），前端金额仅做实时预览，入库与导出以后端计算为准。
- **单一校验真相源**: 前端 `frontend/src/api/validation.ts` 不再维护独立业务校验规则，全部红/黄/绿旗标由后端 L3 引擎计算返回。
- **本期不做（阶段 D）**: VLM 单元格级精确 bbox 自动裁图高亮、模型微调、多级审批流。

---

## File Structure & Wave Map

```text
Wave 0 (Foundation)
└── Task 1: backend/pyproject.toml, .env.example, config.py, models/, seed.py, main.py

Wave 1 (Core L1 / L2 / L3 Engines — 可在 Task 1 完成后并行推进)
├── Task 2: backend/app/services/ocr/preprocess.py
├── Task 3: backend/app/services/ocr/{skills/*.md, schema.py, prompt_builder.py, base.py}
├── Task 4: backend/app/services/ocr/{vision_api.py, mock.py, factory.py}
└── Task 5: backend/app/services/reconcile/{types.py, sheet_parser.py, price_arbiter.py, employee_matcher.py, arithmetic_checks.py, engine.py}

Wave 2 (Backend Integration, Master Data, Export & Eval)
├── Task 6: backend/app/schemas/, services/{ocr_pipeline.py, serializers.py, validation.py}, api/{files.py, finance.py}
├── Task 7: backend/app/api/master_data.py, services/exporter.py, api/admin.py, main.py
└── Task 8: .gitignore, backend/eval/{golden/*.json, run_eval.py}

Wave 3 (Frontend Contract & Workbench Components)
├── Task 9: frontend/src/api/{types.ts, endpoints.ts, validation.ts}
└── Task 10: frontend/src/components/workbench/{ImageViewer.tsx, SheetHeaderCard.tsx, RecordTable.tsx, ValidationBar.tsx}

Wave 4 (Frontend Pages & Final Verification)
├── Task 11: frontend/src/pages/{finance/FinanceWorkbenchPage.tsx, admin/AdminReviewPage.tsx, admin/AdminSubmissionsPage.tsx, admin/AdminMasterDataPage.tsx}, App.tsx, AppShell.tsx
└── Task 12: 全栈回归验证、README/CHANGELOG 更新
```

---

### Task 1: Backend Dependencies, Settings, Three-Layer DB Models & Master Data Seed

**Files:**
- Modify: `backend/pyproject.toml`
- Modify: `.env.example`
- Modify: `backend/app/core/config.py`
- Modify: `backend/app/models/models.py`
- Modify: `backend/app/models/__init__.py`
- Modify: `backend/app/core/seed.py`
- Modify: `backend/app/main.py`
- Test: `backend/tests/test_models_and_seed.py`

**Interfaces:**
- Consumes: `backend/app/core/database.py` (`Base`, `SessionLocal`, `engine`), `backend/app/core/security.py` (`hash_password`).
- Produces:
  - Settings fields: `OCR_IMAGE_MAX_EDGE: int`, `OCR_STRUCTURED_MODE: str`, `OCR_MAX_RETRIES: int`, `OCR_DEFAULT_UNIT: str`.
  - ORM models exported from `app.models`: `User`, `Submission`, `SubmissionImage`, `WorkRecord`, `WorkRecordDailyCell`, `Employee`, `PieceRate`, `SpecVocabulary`, `utc_now`.
  - Seed functions: `seed_default_users(db)`, `seed_default_master_data(db)`.

- [ ] **Step 1: Add dependencies to `backend/pyproject.toml` and sync**

Add `"pillow>=11.0.0"` and `"openpyxl>=3.1.5"` to `dependencies` in `backend/pyproject.toml`, then run:

```bash
cd backend && uv sync
```

Expected: `pillow` and `openpyxl` install cleanly into `backend/.venv`.

- [ ] **Step 2: Write the failing test `backend/tests/test_models_and_seed.py`**

```python
from decimal import Decimal

from sqlalchemy import create_engine, select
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
    WorkRecord,
    WorkRecordDailyCell,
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

        emp_codes = {e.emp_code for e in emps}
        assert {"506", "514", "504", "516", "526"}.issubset(emp_codes)
        assert "71" not in emp_codes  # Sample 3 unknown emp codes intentionally absent
        assert any(r.product_key == "撕片" and r.process_type == "main" and r.unit_price == Decimal("2.3000") for r in rates)
        assert any(v.vocab_type == "hint_term" and v.raw_pattern == "全绒" for v in vocabs)
        assert any(v.vocab_type == "alias_rule" and v.canonical_value == "撕片" for v in vocabs)

        # Verify 3-tier cascade relationship exists
        assert hasattr(SubmissionImage, "sheet_no")
        assert hasattr(SubmissionImage, "triage_status")
        assert hasattr(WorkRecord, "daily_cells")
        assert hasattr(WorkRecordDailyCell, "is_red_ink")
```

- [ ] **Step 3: Run test to verify it fails**

Run: `cd backend && uv run pytest tests/test_models_and_seed.py -v`
Expected: FAIL (`ImportError` on `Employee` / `WorkRecordDailyCell` / `seed_default_master_data`).

- [ ] **Step 4: Update `.env.example` and `backend/app/core/config.py`**

In `backend/app/core/config.py`, add inside `Settings`:

```python
    OCR_IMAGE_MAX_EDGE: int = 2560
    OCR_STRUCTURED_MODE: str = "auto"
    OCR_MAX_RETRIES: int = 1
    OCR_DEFAULT_UNIT: str = "条"
```

Mirror these 4 variables (plus DeepSeek V4.1 Flash comment example) in `.env.example`.

- [ ] **Step 5: Implement three-layer business & master data ORM models in `backend/app/models/models.py` and export in `backend/app/models/__init__.py`**

Replace `SubmissionImage` and `WorkRecord` and add `WorkRecordDailyCell`, `Employee`, `PieceRate`, `SpecVocabulary` in `backend/app/models/models.py`:

```python
from datetime import UTC, date, datetime
from decimal import Decimal

from sqlalchemy import (
    Boolean,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.database import Base


def utc_now() -> datetime:
    return datetime.now(UTC)


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    username: Mapped[str] = mapped_column(String(64), unique=True, index=True, nullable=False)
    display_name: Mapped[str] = mapped_column(String(64), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[str] = mapped_column(String(16), nullable=False, default="finance")
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)


class Submission(Base):
    __tablename__ = "submissions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    submission_no: Mapped[str] = mapped_column(String(32), unique=True, index=True, nullable=False)
    uploader_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), index=True, nullable=False)
    work_date: Mapped[date] = mapped_column(Date, index=True, nullable=False)
    remark: Mapped[str | None] = mapped_column(Text, nullable=True, default="")
    status: Mapped[str] = mapped_column(String(24), index=True, nullable=False, default="draft")
    reviewer_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("users.id"), nullable=True)
    review_comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now)

    uploader: Mapped[User] = relationship("User", foreign_keys=[uploader_id])
    reviewer: Mapped[User | None] = relationship("User", foreign_keys=[reviewer_id])
    images: Mapped[list["SubmissionImage"]] = relationship(
        "SubmissionImage", back_populates="submission", cascade="all, delete-orphan",
        order_by="SubmissionImage.sort_order, SubmissionImage.id",
    )
    records: Mapped[list["WorkRecord"]] = relationship(
        "WorkRecord", back_populates="submission", cascade="all, delete-orphan",
        order_by="WorkRecord.row_index, WorkRecord.id",
    )


class SubmissionImage(Base):
    __tablename__ = "submission_images"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    submission_id: Mapped[int] = mapped_column(Integer, ForeignKey("submissions.id", ondelete="CASCADE"), index=True, nullable=False)
    orig_file_path: Mapped[str] = mapped_column(String(255), nullable=False)
    proc_file_path: Mapped[str] = mapped_column(String(255), nullable=False)
    original_filename: Mapped[str] = mapped_column(String(255), nullable=False)
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    preprocess_meta_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    ocr_provider: Mapped[str] = mapped_column(String(32), nullable=False, default="mock")
    prompt_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    ocr_status: Mapped[str] = mapped_column(String(24), nullable=False, default="pending")
    ocr_raw_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Sheet-level header fields
    sheet_no: Mapped[str | None] = mapped_column(String(32), index=True, nullable=True)
    form_title: Mapped[str | None] = mapped_column(String(128), nullable=True)
    product_name_raw: Mapped[str | None] = mapped_column(String(128), nullable=True)
    price_field_text_raw: Mapped[str | None] = mapped_column(String(255), nullable=True)
    extra_spec_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    normalized_product: Mapped[str | None] = mapped_column(String(128), nullable=True)
    main_unit_price: Mapped[Decimal | None] = mapped_column(Numeric(10, 4), nullable=True)
    date_columns_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    upper_grand_total_raw: Mapped[str | None] = mapped_column(String(64), nullable=True)
    upper_grand_total: Mapped[float | None] = mapped_column(Float, nullable=True)
    # Triage & sheet flags
    triage_status: Mapped[str] = mapped_column(String(16), nullable=False, default="yellow")
    sheet_flags_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    resolved_sheet_flags_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)

    submission: Mapped[Submission] = relationship("Submission", back_populates="images")


class WorkRecord(Base):
    __tablename__ = "work_records"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    submission_id: Mapped[int] = mapped_column(Integer, ForeignKey("submissions.id", ondelete="CASCADE"), index=True, nullable=False)
    image_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("submission_images.id", ondelete="CASCADE"), index=True, nullable=True)
    row_index: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    section: Mapped[str] = mapped_column(String(24), nullable=False, default="upper_main")
    block_index: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    emp_label_raw: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    staff_code: Mapped[str] = mapped_column(String(64), index=True, nullable=False, default="")
    staff_name: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    workshop: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    process_type: Mapped[str] = mapped_column(String(24), nullable=False, default="main")
    product_spec: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    quantity: Mapped[float | None] = mapped_column(Float, nullable=True)
    quantity_source: Mapped[str] = mapped_column(String(32), nullable=False, default="row_total")
    unit: Mapped[str] = mapped_column(String(32), nullable=False, default="条")
    unit_price: Mapped[Decimal | None] = mapped_column(Numeric(10, 4), nullable=True)
    amount: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    is_altered: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    flags_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    resolved_flags_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    is_verified: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_manually_edited: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    ocr_snapshot_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now)

    submission: Mapped[Submission] = relationship("Submission", back_populates="records")
    daily_cells: Mapped[list["WorkRecordDailyCell"]] = relationship(
        "WorkRecordDailyCell", back_populates="record", cascade="all, delete-orphan",
        order_by="WorkRecordDailyCell.col_index, WorkRecordDailyCell.id",
    )


class WorkRecordDailyCell(Base):
    __tablename__ = "work_record_daily_cells"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    record_id: Mapped[int] = mapped_column(Integer, ForeignKey("work_records.id", ondelete="CASCADE"), index=True, nullable=False)
    col_index: Mapped[int] = mapped_column(Integer, nullable=False)
    day_number: Mapped[int | None] = mapped_column(Integer, nullable=True)
    date_header_raw: Mapped[str | None] = mapped_column(String(32), nullable=True)
    raw_text: Mapped[str | None] = mapped_column(String(64), nullable=True)
    value: Mapped[float | None] = mapped_column(Float, nullable=True)
    is_altered: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_red_ink: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)

    record: Mapped[WorkRecord] = relationship("WorkRecord", back_populates="daily_cells")


class Employee(Base):
    __tablename__ = "employees"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    emp_code: Mapped[str] = mapped_column(String(32), unique=True, index=True, nullable=False)
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    workshop: Mapped[str] = mapped_column(String(64), nullable=False, default="毛条车间")
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now)


class PieceRate(Base):
    __tablename__ = "piece_rates"
    __table_args__ = (UniqueConstraint("product_key", "process_type", "workshop", name="uq_piece_rate_key"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    product_key: Mapped[str] = mapped_column(String(128), index=True, nullable=False)
    process_type: Mapped[str] = mapped_column(String(24), nullable=False)  # main | chemao | chengmao
    unit_price: Mapped[Decimal] = mapped_column(Numeric(10, 4), nullable=False)
    workshop: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    remark: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now)


class SpecVocabulary(Base):
    __tablename__ = "spec_vocabularies"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    vocab_type: Mapped[str] = mapped_column(String(24), index=True, nullable=False)  # hint_term | alias_rule
    category: Mapped[str] = mapped_column(String(24), nullable=False, default="product")  # product | craft | unit | process
    raw_pattern: Mapped[str] = mapped_column(String(128), nullable=False)
    canonical_value: Mapped[str | None] = mapped_column(String(128), nullable=True)
    priority: Mapped[int] = mapped_column(Integer, nullable=False, default=100)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now)
```

Update `backend/app/models/__init__.py` to export all 8 models + `utc_now`.

- [ ] **Step 6: Implement `seed_default_master_data(db)` in `backend/app/core/seed.py` and call it in `backend/app/main.py` lifespan**

Seed sample roster (`400, 401, 503, 504, 505, 506, 514, 516, 524, 526, 542, 545`, workshop `毛条车间`), sample piece rates (`撕片` main 2.30 / chemao 0.57 / chengmao 0.07; `半绒18克加车好1条鸵鸟毛` main 2.12 / chemao 0.60 / chengmao 0.07; `55-60支 8-15cm 鸵鸟毛贴边胶带` main 2.50), and sample vocabularies (`hint_term` & `alias_rule` covering `全绒`, `半绒`, `平板`, `撕片`, `加车好N条鸵鸟毛`, `加贴好N条鸵鸟毛`, `加一层鸵鸟毛`, `加葱`, `针脚加密`, `撕头尾毛`, `52克/2码 净毛34克 车3道 -> 撕片`, `半绒18克 加车好1条鸵鸟毛 -> 半绒18克加车好1条鸵鸟毛`, `55-60支.*8-15cm.*鸵鸟毛贴边胶带 -> 55-60支 8-15cm 鸵鸟毛贴边胶带`). Also delete the old local dev DB file `storage/data/worklog.db*` so the next startup recreates the clean schema.

- [ ] **Step 7: Run tests and commit**

Run: `cd backend && uv run pytest tests/test_models_and_seed.py -v`
Expected: PASS (2 passed).

```bash
git add backend/pyproject.toml backend/uv.lock .env.example backend/app/core/config.py backend/app/models/ backend/app/core/seed.py backend/app/main.py backend/tests/test_models_and_seed.py
git commit -m "feat(db): add three-tier payroll models, master data tables, and seed"
```

---

### Task 2: L1 Image Preprocessing Pipeline (`preprocess.py`)

**Files:**
- Create: `backend/app/services/ocr/preprocess.py`
- Test: `backend/tests/test_preprocess.py`

**Interfaces:**
- Consumes: `Pillow` (`PIL.Image`, `PIL.ImageOps`), `settings.OCR_IMAGE_MAX_EDGE`.
- Produces:
  - `PreprocessResult(BaseModel)`: `orig_width`, `orig_height`, `proc_width`, `proc_height`, `exif_orientation`, `applied_extra_rotate_cw`, `low_resolution`.
  - `preprocess_image(orig_path: Path, proc_path: Path, max_edge: int = 2560, extra_rotate_cw: int = 0) -> PreprocessResult`.

- [ ] **Step 1: Write the failing test `backend/tests/test_preprocess.py`**

```python
from PIL import Image, ImageDraw

from app.services.ocr.preprocess import preprocess_image


def test_exif_transpose_and_resize_and_444_subsampling(tmp_path):
    # Create 4000x3000 landscape image with EXIF Orientation=6 (90° CW -> should become portrait 3000x4000, scaled to max_edge=2560)
    orig = tmp_path / "sample_orig.jpg"
    proc = tmp_path / "sample_proc.jpg"
    img = Image.new("RGB", (4000, 3000), color=(255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.rectangle([100, 100, 400, 300], fill=(220, 20, 20))
    exif = img.getexif()
    exif[274] = 6  # Orientation=6
    img.save(orig, format="JPEG", exif=exif)

    res = preprocess_image(orig, proc, max_edge=2560)

    assert res.exif_orientation == 6
    assert res.proc_height == 2560
    assert res.proc_width == 1920
    assert res.low_resolution is False
    with Image.open(proc) as out:
        assert out.size == (1920, 2560)
        assert out.getexif().get(274) is None
        # Verify 4:4:4 sampling (all 3 components have 1x1 sampling factors)
        assert all(comp[1:3] == (1, 1) for comp in out.layer)


def test_extra_rotate_and_low_resolution_flag(tmp_path):
    orig = tmp_path / "small_orig.png"
    proc = tmp_path / "small_proc.jpg"
    Image.new("RGBA", (600, 400), color=(255, 255, 255, 255)).save(orig)

    res = preprocess_image(orig, proc, max_edge=2560, extra_rotate_cw=90)
    assert res.applied_extra_rotate_cw == 90
    assert res.proc_width == 400
    assert res.proc_height == 600
    assert res.low_resolution is True
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && uv run pytest tests/test_preprocess.py -v`
Expected: FAIL (`ModuleNotFoundError: No module named 'app.services.ocr.preprocess'`).

- [ ] **Step 3: Implement `backend/app/services/ocr/preprocess.py`**

```python
from pathlib import Path

from PIL import Image, ImageOps
from pydantic import BaseModel

EXIF_ORIENTATION_TAG = 274
LOW_RES_SHORT_EDGE = 800


class PreprocessResult(BaseModel):
    orig_width: int
    orig_height: int
    proc_width: int
    proc_height: int
    exif_orientation: int | None = None
    applied_extra_rotate_cw: int = 0
    low_resolution: bool = False


def preprocess_image(
    orig_path: Path,
    proc_path: Path,
    max_edge: int = 2560,
    extra_rotate_cw: int = 0,
) -> PreprocessResult:
    if extra_rotate_cw not in {0, 90, 180, 270}:
        raise ValueError(f"Unsupported extra_rotate_cw: {extra_rotate_cw}")

    with Image.open(orig_path) as raw:
        orig_w, orig_h = raw.size
        exif_orientation = raw.getexif().get(EXIF_ORIENTATION_TAG)
        img = ImageOps.exif_transpose(raw)

        if extra_rotate_cw:
            img = img.rotate(-extra_rotate_cw, expand=True)

        if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
            rgba = img.convert("RGBA")
            bg = Image.new("RGB", rgba.size, (255, 255, 255))
            bg.paste(rgba, mask=rgba.split()[-1])
            img = bg
        elif img.mode != "RGB":
            img = img.convert("RGB")

        w, h = img.size
        long_edge = max(w, h)
        if max_edge > 0 and long_edge > max_edge:
            scale = max_edge / long_edge
            img = img.resize((round(w * scale), round(h * scale)), Image.Resampling.LANCZOS)

        proc_w, proc_h = img.size
        proc_path.parent.mkdir(parents=True, exist_ok=True)
        img.save(proc_path, format="JPEG", quality=92, subsampling=0, optimize=True)

    return PreprocessResult(
        orig_width=orig_w,
        orig_height=orig_h,
        proc_width=proc_w,
        proc_height=proc_h,
        exif_orientation=int(exif_orientation) if exif_orientation is not None else None,
        applied_extra_rotate_cw=extra_rotate_cw,
        low_resolution=min(proc_w, proc_h) < LOW_RES_SHORT_EDGE,
    )
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && uv run pytest tests/test_preprocess.py -v`
Expected: PASS (2 passed).

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/ocr/preprocess.py backend/tests/test_preprocess.py
git commit -m "feat(ocr): implement L1 EXIF transpose and 4:4:4 red-ink-safe preprocessor"
```

---

### Task 3: L2 Modular Skills, Prompt Builder & Three-Layer Extraction Schema

**Files:**
- Create: `backend/app/services/ocr/skills/01_transcribe_rules.md`
- Create: `backend/app/services/ocr/skills/02_layout_zones.md`
- Create: `backend/app/services/ocr/skills/03_red_ink_rules.md`
- Create: `backend/app/services/ocr/skills/04_output_contract.md`
- Create: `backend/app/services/ocr/schema.py`
- Create: `backend/app/services/ocr/prompt_builder.py`
- Modify: `backend/app/services/ocr/base.py`
- Test: `backend/tests/test_ocr_schema_and_prompt.py`

**Interfaces:**
- Produces:
  - `RawSheetExtraction`, `SheetHeaderExtraction`, `RowExtraction`, `DailyCellExtraction`, `RedInkCandidate`, `DateColumnHeader`, `TextValueField`, `ExtraSpecAnnotation` in `app.services.ocr.schema`.
  - `parse_raw_sheet_extraction(payload: dict) -> RawSheetExtraction` (field-level soft numeric parser; sets `parse_error=True` on unparseable numbers without aborting the sheet).
  - `BuiltPrompt(system_prompt: str, user_prompt: str, prompt_version: str)` and `build_extraction_prompt(vocab_terms: list[str], include_schema_hint: bool = False) -> BuiltPrompt` in `app.services.ocr.prompt_builder`.
  - `OCRProvider.extract(self, image_path: Path, vocab_terms: list[str] | None = None) -> tuple[RawSheetExtraction, dict]` in `app.services.ocr.base`.

- [ ] **Step 1: Write the failing test `backend/tests/test_ocr_schema_and_prompt.py`**

```python
from app.services.ocr.prompt_builder import build_extraction_prompt
from app.services.ocr.schema import RawSheetExtraction, parse_raw_sheet_extraction


def test_prompt_builder_loads_all_skills_and_injects_vocab():
    p1 = build_extraction_prompt(["全绒", "加车好1条鸵鸟毛"], include_schema_hint=False)
    p2 = build_extraction_prompt(["全绒", "加车好1条鸵鸟毛", "针脚加密"], include_schema_hint=True)

    assert "只转录" in p1.system_prompt
    assert "单价" in p1.system_prompt
    assert "大括号" in p1.system_prompt
    assert "全绒" in p1.user_prompt
    assert "RawSheetExtraction" not in p1.user_prompt
    assert "red_ink_candidates" in p2.user_prompt
    assert p1.prompt_version.startswith("skills-v1-")
    assert p1.prompt_version != p2.prompt_version


def test_soft_parse_preserves_raw_text_on_bad_number():
    payload = {
        "image_orientation_deg": 0,
        "sheet_no_raw": "No 0018730",
        "header": {"upper_grand_total": {"raw_text": "1047?", "value": "1047?", "is_altered": True}},
        "red_ink_candidates": [{"text_raw": "2.12", "numeric_value": "2.12", "zone": "header_or_title"}],
        "rows": [
            {
                "row_seq": 1,
                "section": "upper_main",
                "emp_label_raw": "503",
                "daily_cells": [
                    {"col_index": 5, "raw_text": "84->94", "value": "94", "is_altered": True},
                    {"col_index": 6, "raw_text": "??", "value": "??", "is_altered": False},
                ],
                "row_total": {"raw_text": "206", "value": "２０６"},
            }
        ],
    }
    res = parse_raw_sheet_extraction(payload)
    assert isinstance(res, RawSheetExtraction)
    assert res.header.upper_grand_total.value is None
    assert res.header.upper_grand_total.parse_error is True
    assert res.rows[0].row_total.value == 206.0
    assert res.rows[0].daily_cells[0].value == 94.0
    assert res.rows[0].daily_cells[1].value is None
    assert res.rows[0].daily_cells[1].parse_error is True
    assert res.red_ink_candidates[0].numeric_value == 2.12
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && uv run pytest tests/test_ocr_schema_and_prompt.py -v`
Expected: FAIL (`ModuleNotFoundError`).

- [ ] **Step 3: Create the 4 modular Skill Markdown files under `backend/app/services/ocr/skills/`**

- `01_transcribe_rules.md`: 只转录不纠偏、禁止自行重算合计或抹平 1048 vs 1047 差异、涂改填写 `raw_text`（如 `"84->94"`）+ 最终值 + `is_altered: true`、低清晰度降低 `confidence`、检测图片是否需顺时针旋转（`image_orientation_deg: 0|90|180|270`）。
- `02_layout_zones.md`: 抬头锚点、`No` 预印单号、印刷「品名」栏可空、印刷「单价」栏手写的是规格/工艺描述而非单价、姓名列可空、10 个「日」列动态识别（表头第二行小字放 `sub_annotation`）、上表空行递增 `block_index`、底部总计进 `upper_grand_total`、左列 `工号+车/称/挑` 归 `bottom_process`。
- `03_red_ink_rules.md`: 所有红字进 `red_ink_candidates`；区分 `header_or_title`（含 `2` 带上标 `30` → `2.30`）、`in_grid`（格内红价同时在 `daily_cells` 标 `is_red_ink: true`）、`bottom_process`（有大括号必须填 `has_brace: true` 及覆盖的 `linked_row_refs` 如 `["516车","526车","506车"]`）、`spec_or_other`（带单位如 `8-15cm` 或 `No` 单号）。
- `04_output_contract.md`: 严格 JSON 输出契约；空白或「—」日格省略不输出；「合计」列全空时 `row_total` 为 `null` 禁止求和补填。

- [ ] **Step 4: Implement `backend/app/services/ocr/schema.py`, `prompt_builder.py`, and update `base.py`**

In `schema.py`, normalize full-width digits (`str.translate`), safely coerce numeric fields (strings like `"206"` / `"２０６"` → `float`; invalid non-empty strings → `value=None, parse_error=True`), and expose `RawSheetExtraction.model_json_schema()`.

In `prompt_builder.py`:
- Read `sorted((Path(__file__).parent / "skills").glob("*.md"))`, concatenate into `system_prompt`.
- Build `user_prompt` with `## 车间高频词表（仅供参考，仍以图面笔迹为准）` (deduplicated vocab terms) and optional compact schema contract when `include_schema_hint=True`.
- Compute `prompt_version = f"skills-v1-{sha256(system_prompt + '|' + ','.join(vocab_terms)).hexdigest()[:8]}"`.

In `base.py`:
```python
class OCRProvider(ABC):
    name: str

    @abstractmethod
    async def extract(
        self, image_path: Path, vocab_terms: list[str] | None = None
    ) -> tuple[RawSheetExtraction, dict]:
        """Extract three-tier raw sheet data and raw payload from an upright processed image."""
```

- [ ] **Step 5: Run test to verify it passes and commit**

Run: `cd backend && uv run pytest tests/test_ocr_schema_and_prompt.py -v`
Expected: PASS (2 passed).

```bash
git add backend/app/services/ocr/skills/ backend/app/services/ocr/schema.py backend/app/services/ocr/prompt_builder.py backend/app/services/ocr/base.py backend/tests/test_ocr_schema_and_prompt.py
git commit -m "feat(ocr): add L2 modular skills, prompt builder, and soft-parsing 3-tier schema"
```

---

### Task 4: L2 Vision API Client (`deepseek v4.1 flash` Compat) & Upgraded Mock Provider

**Files:**
- Modify: `backend/app/services/ocr/vision_api.py`
- Modify: `backend/app/services/ocr/mock.py`
- Modify: `backend/app/services/ocr/factory.py`
- Modify: `backend/app/services/ocr/__init__.py`
- Test: `backend/tests/test_vision_api.py`

**Interfaces:**
- Consumes: `OCRProvider`, `RawSheetExtraction`, `parse_raw_sheet_extraction`, `build_extraction_prompt`, `settings`.
- Produces:
  - `VisionAPIOCRProvider(OCRProvider)`: `name = "vision_api"`, supports `auto | json_schema | json_object` with 400/422 auto-fallback, JSON repair retry up to `OCR_MAX_RETRIES`.
  - `MockOCRProvider(OCRProvider)`: `name = "mock"`, deterministically selects among 3 real-sample-mirrored `RawSheetExtraction` fixtures (`0018537`, `0018730`, `0017305`) plus a clean green-light fixture when filename contains `"green"`.

- [ ] **Step 1: Write the failing test `backend/tests/test_vision_api.py`**

```python
import asyncio
import json

import httpx

from app.core.config import settings
from app.services.ocr.mock import MockOCRProvider
from app.services.ocr.vision_api import VisionAPIOCRProvider, reset_structured_mode_cache


def test_vision_api_falls_back_from_json_schema_to_json_object(tmp_path, monkeypatch):
    reset_structured_mode_cache()
    img = tmp_path / "sheet.jpg"
    img.write_bytes(b"\xff\xd8\xff\xe0test")

    monkeypatch.setattr(settings, "OCR_API_KEY", "sk-test")
    monkeypatch.setattr(settings, "OCR_API_BASE_URL", "https://api.example.com/v1")
    monkeypatch.setattr(settings, "OCR_MODEL", "deepseek-v4.1-flash")
    monkeypatch.setattr(settings, "OCR_STRUCTURED_MODE", "auto")

    calls = []

    async def fake_post(self, url, headers=None, json_payload=None, **kwargs):
        body = kwargs.get("json", json_payload)
        calls.append(body)
        req = httpx.Request("POST", url)
        if body["response_format"]["type"] == "json_schema":
            return httpx.Response(400, json={"error": {"message": "response_format json_schema is not supported"}}, request=req)
        payload = {
            "sheet_no_raw": "No 0018537",
            "header": {"price_field_text_raw": "52克/2码 净毛34克 车3道"},
            "red_ink_candidates": [{"text_raw": "2.30", "numeric_value": 2.3, "zone": "header_or_title"}],
            "rows": [{"row_seq": 1, "section": "upper_main", "emp_label_raw": "506", "row_total": {"raw_text": "189", "value": 189}}],
        }
        return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps(payload)}}]}, request=req)

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    provider = VisionAPIOCRProvider()
    extracted, raw = asyncio.run(provider.extract(img, vocab_terms=["全绒"]))

    assert len(calls) == 2
    assert calls[0]["response_format"]["type"] == "json_schema"
    assert calls[1]["response_format"]["type"] == "json_object"
    assert extracted.sheet_no_raw == "No 0018537"
    assert raw["structured_mode_used"] == "json_object"
    assert raw["prompt_version"].startswith("skills-v1-")


def test_mock_provider_returns_three_sample_structures(tmp_path):
    provider = MockOCRProvider(delay_seconds=0)
    f1 = tmp_path / "sample_0018537.jpg"
    f1.write_bytes(b"a")
    ext, meta = asyncio.run(provider.extract(f1))
    assert ext.sheet_no_raw is not None
    assert len(ext.rows) >= 5
    assert "prompt_version" in meta
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && uv run pytest tests/test_vision_api.py -v`
Expected: FAIL (`ImportError: cannot import name 'reset_structured_mode_cache'`).

- [ ] **Step 3: Implement `VisionAPIOCRProvider` in `backend/app/services/ocr/vision_api.py`**

Key behaviors:
- Maintain module-level `_fallback_to_json_object: bool = False` + `reset_structured_mode_cache()` for tests.
- In `extract(image_path, vocab_terms)`:
  - Determine mode: `json_object` if `OCR_STRUCTURED_MODE == "json_object"` or (`auto` and `_fallback_to_json_object`), else `json_schema`.
  - Build prompt via `build_extraction_prompt(vocab_terms or [], include_schema_hint=(mode == "json_object"))`.
  - Send OpenAI-compat `/chat/completions` with `system` + `user` (`text` + `image_url`).
  - If HTTP 400/422 in `auto` mode with `json_schema` / `response_format` in body, set `_fallback_to_json_object = True` and retry once with `json_object` + `include_schema_hint=True`.
  - Parse content with `_extract_json_payload`; if `JSONDecodeError`, retry up to `settings.OCR_MAX_RETRIES` times with a short JSON-only repair instruction.
  - Convert dict with `parse_raw_sheet_extraction(parsed)` and return `(extracted, {"provider": self.name, "model": settings.OCR_MODEL, "prompt_version": built.prompt_version, "structured_mode_used": mode, "raw": raw_response})`.

- [ ] **Step 4: Upgrade `backend/app/services/ocr/mock.py`**

Implement 4 deterministic fixtures inside `MockOCRProvider`:
- Sample 1 (`0018537`): 12 upper rows in 2 blocks (506–401, 503–545, sum=3984, header grand total=3984, date col 10 `"3日"`, main price `"2^30"`=2.30, bottom rows `516车=923`, `526车=853`, `506车=2208` with brace `0.57`, `504称=3984` with mismatching daily cells + `0.07`).
- Sample 2 (`0018730`): 7 upper rows (503..545, 503 col 5 `"84->94"` `is_altered=True`, grand total `1047` `is_altered=True`, main price `2.12`, bottom `516车=525`, `526车=523` brace `0.60`, `504称=1047` `0.07` → triggers `CROSS_PROCESS_DIFF` 1048 vs 1047).
- Sample 3 (`0017305`): 12 upper rows (`71..155`, `row_total=None`, daily sums=667, `71` col 3 has red `2.50` `is_red_ink=True`, `extra_spec_annotations=["8-15cm" red]`, `product_name_raw="55-60支"`, `price_field_text_raw="鸵鸟毛贴边胶带 1米/条"`).
- Green fixture (when filename contains `"green"`): clean `0018999`, all roster emp codes, exact matching daily sums, exact grand total, exact master rate, no alterations → tests Option A green-light auto-verify.

Selection rule: match filename hints (`0018537` / `0018730` / `0017305` / `green`) first, else SHA-256 mod 3 across the 3 real samples.

- [ ] **Step 5: Run tests and commit**

Run: `cd backend && uv run pytest tests/test_vision_api.py -v`
Expected: PASS (2 passed).

```bash
git add backend/app/services/ocr/vision_api.py backend/app/services/ocr/mock.py backend/app/services/ocr/factory.py backend/app/services/ocr/__init__.py backend/tests/test_vision_api.py
git commit -m "feat(ocr): upgrade VisionAPI provider with DeepSeek compat fallback and 3-sample mock"
```

---

### Task 5: L3 Deterministic Reconciliation & Validation Engine (`backend/app/services/reconcile/`)

**Files:**
- Create: `backend/app/services/reconcile/__init__.py`
- Create: `backend/app/services/reconcile/types.py`
- Create: `backend/app/services/reconcile/sheet_parser.py`
- Create: `backend/app/services/reconcile/price_arbiter.py`
- Create: `backend/app/services/reconcile/employee_matcher.py`
- Create: `backend/app/services/reconcile/arithmetic_checks.py`
- Create: `backend/app/services/reconcile/engine.py`
- Test: `backend/tests/test_reconcile_engine.py`

**Interfaces:**
- Consumes: `RawSheetExtraction` (`app.services.ocr.schema`), `PreprocessResult` (`app.services.ocr.preprocess`).
- Produces:
  - `FlagItem(code, severity: Literal["error", "warning", "info"], field, message, suggested_value=None, meta=None)`.
  - `MasterDataContext(employees_by_code, piece_rates, alias_rules, existing_sheet_nos, existing_entry_keys)`.
  - `ReconciledSheet`, `ReconciledRecord`, `ReconciledDailyCell`.
  - `reconcile_extracted_sheet(extracted: RawSheetExtraction, master: MasterDataContext, preprocess_meta: dict | None = None, low_conf_threshold: float = 0.85) -> ReconciledSheet`.
  - `revalidate_sheet_state(sheet_input: EditableSheetInput, master: MasterDataContext, low_conf_threshold: float = 0.85) -> SheetValidationResult` (used on `PUT` / `GET` / `submit` so OCR ingest and manual edits share 100% identical L3 rules!).

- [ ] **Step 1: Write the failing test `backend/tests/test_reconcile_engine.py`**

Write tests covering all 4 critical scenarios from the Spec:
1. `test_sample_0018537_reconciliation`: verifies `sheet_no == "0018537"`, `normalized_product == "撕片"`, `main_unit_price == Decimal("2.30")`, `516车/526车/506车` receive `0.57`, `504称` receives `0.07` and `ROW_SUM_MISMATCH`, date col 10 gets `suggested_day == 23` + `DATE_SEQ_ANOMALY`, `506` amount `== Decimal("434.70")`.
2. `test_sample_0018730_altered_and_cross_process_diff`: verifies `503` gets `ALTERED_HANDWRITING`, sheet gets `CROSS_PROCESS_DIFF` (`main=1047, chemao=1048, chengmao=1047`) without mutating `1048` to `1047`.
3. `test_sample_0017305_in_grid_red_price_and_fallback_sum`: verifies `8-15cm` excluded from price, `2.50` excluded from `71` daily sum and assigned as `main_unit_price`, all 12 rows get `quantity_source == "daily_sum_fallback"` + `MISSING_ROW_TOTAL` (total = `667`), unknown emp codes get `UNKNOWN_EMP_ID` (warning, NOT error) and `triage_status == "yellow"`.
4. `test_green_sheet_auto_verified_and_duplicate_and_price_conflict`: verifies zero-issue sheet has `triage_status == "green"` and `auto_verify_eligible == True`; conflicting master rate emits `PRICE_CONFLICT` with `suggested_value`; duplicate `sheet_no` / `(sheet_no, staff_code, process_type, unit_price)` emits `DUPLICATE_SHEET_NO` / `DUPLICATE_ENTRY`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && uv run pytest tests/test_reconcile_engine.py -v`
Expected: FAIL (`ModuleNotFoundError`).

- [ ] **Step 3: Implement `types.py`, `sheet_parser.py`, `price_arbiter.py`, `employee_matcher.py`, `arithmetic_checks.py`, `engine.py`**

Implement each pure module cleanly following Spec Section 5:
- `sheet_parser.py`:
  - `SHEET_NO_RE = re.compile(r"No\.?\s*(\d{6,8})", re.IGNORECASE)` (fallback `\b(\d{6,8})\b` on `sheet_no_raw`).
  - `check_date_sequence(date_columns)`: detect non-monotonic day jumps (e.g., `22 -> 3` suggests `23` when `prev_day >= 20` and `day < 10` and `day + 20 == prev_day + 1`, or general `day + 10/20` monotone fit); returns updated date column dicts + `info` flag `DATE_SEQ_ANOMALY`.
  - `combine_and_normalize_spec(product_name_raw, price_field_text_raw, extra_specs, alias_rules)`: combine non-empty parts; sort active `alias_rules` by `priority` desc; support substring or regex match; collect unique canonical matches (1 match → resolved; 0 or >1 conflicting matches → `SPEC_UNRESOLVED`).
- `price_arbiter.py`:
  - `UNIT_OR_CJK_RE = re.compile(r"(cm|mm|克|支|条|码|股|米|[\u4e00-\u9fff])", re.IGNORECASE)`.
  - Filter out `No\s*\d{6,8}` and `UNIT_OR_CJK_RE`; flag `<= 0` or `> 500` as `SUSPICIOUS_PRICE`.
  - Assign main price from `header_or_title` / `in_grid`; assign bottom prices via normalized `linked_row_refs` first, then single-candidate process-type fallback (`PRICE_INFERRED_BY_PROCESS`).
  - Cross-check against `master.piece_rates` (prefer exact `(product_key, process_type, workshop)` then global `(product_key, process_type, "")`) → `PRICE_CONFLICT` (with `suggested_value`) or `RATE_NOT_IN_MASTER`.
- `employee_matcher.py`:
  - `EMP_LABEL_RE = re.compile(r"^(\d{2,4})\s*([车称挑])?$")`.
  - Suffix `车` → `chemao` (`车毛`), `称`/`挑` → `chengmao` (`称毛`), no suffix → `main`.
  - Lookup `master.employees_by_code` → fill `staff_name` & `workshop`, or emit `UNKNOWN_EMP_ID` warning.
- `arithmetic_checks.py`:
  - `compute_amount(quantity, unit_price) -> Decimal | None` using `Decimal(str(...)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)`.
  - Exclude `is_red_ink=True` cells from `daily_sum`.
  - Authoritative quantity: `row_total` > `daily_sum_fallback` (`MISSING_ROW_TOTAL`) > `MISSING_QUANTITY` error.
  - Emit `ROW_SUM_MISMATCH`, `GRAND_TOTAL_MISMATCH` / `GRAND_TOTAL_MISSING`, `CROSS_PROCESS_DIFF`.
- `engine.py`:
  - `reconcile_extracted_sheet(...)`: orchestrates all 4 modules + duplicate checks + `triage_status` calculation (`red` / `yellow` / `green`) + `auto_verify_eligible = (triage_status == "green")`.
  - `revalidate_sheet_state(...)`: re-runs master data enrichment (filling blank `staff_name`/`workshop` when `staff_code` matches roster), Decimal `amount` calculation, 3 arithmetic checks, piece-rate conflict check, duplicate check, and filters resolved warning codes from `triage_status` (`red` errors cannot be bypassed by `resolved_flags`).

- [ ] **Step 4: Run tests and commit**

Run: `cd backend && uv run pytest tests/test_reconcile_engine.py -v`
Expected: PASS (all 4 tests passed).

```bash
git add backend/app/services/reconcile/ backend/tests/test_reconcile_engine.py
git commit -m "feat(reconcile): implement L3 deterministic arbitration, master-data lookup, and 3-way arithmetic engine"
```

---

### Task 6: Backend Schemas, Serializers, Async OCR Pipeline & Finance/Files APIs

**Files:**
- Modify: `backend/app/schemas/schemas.py`
- Modify: `backend/app/schemas/__init__.py`
- Create: `backend/app/services/ocr_pipeline.py`
- Modify: `backend/app/services/validation.py`
- Modify: `backend/app/services/serializers.py`
- Modify: `backend/app/api/files.py`
- Modify: `backend/app/api/finance.py`
- Test: `backend/tests/test_finance_pipeline.py`

**Interfaces:**
- Consumes: `preprocess_image` (Task 2), `get_ocr_provider` (Task 4), `reconcile_extracted_sheet` & `revalidate_sheet_state` (Task 5), ORM models (Task 1).
- Produces:
  - `run_image_ocr_pipeline(image_id: int, session_factory=SessionLocal) -> None` (safe for FastAPI `BackgroundTasks` and direct test invocation).
  - Updated REST contracts:
    - `GET /api/files/images/{image_id}?variant=proc|orig`
    - `POST /api/finance/submissions/{id}/images` (L1 sync + L2/L3 async via `BackgroundTasks`)
    - `POST /api/finance/submissions/{id}/images/{image_id}/reprocess`
    - `PUT /api/finance/submissions/{id}` (updates `work_date`, `remark`, `images[]`, `records[]` with `daily_cells[]` and `resolved_flags[]`, re-runs L3)
    - `POST /api/finance/submissions/{id}/submit` (blocks on red errors or `OCR_IN_PROGRESS`).

- [ ] **Step 1: Write the failing integration test `backend/tests/test_finance_pipeline.py`**

Test end-to-end finance API flow:
1. Upload a synthetic EXIF-rotated JPEG (`sample_0018730.jpg`) → verify `GET /api/files/images/{id}?variant=proc` returns upright JPEG and `?variant=orig` returns original bytes; verify background OCR completes (`ocr_status == "completed"`), `sheet_no == "0018730"`, `triage_status == "yellow"`, `CROSS_PROCESS_DIFF` present, `amount` computed by Decimal.
2. Upload a `green_sheet.jpg` → verify `triage_status == "green"` and all records auto-initialized with `is_verified == True` (Option A).
3. `PUT /api/finance/submissions/{id}` resolving `CROSS_PROCESS_DIFF` and editing a record → verify `is_manually_edited == True`, `ocr_snapshot` preserved, `amount` recalculated, `POST /submit` succeeds.
4. `POST /api/finance/submissions/{id}/images/{image_id}/reprocess` on a draft → verifies records refresh cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && uv run pytest tests/test_finance_pipeline.py -v`
Expected: FAIL (missing schemas/endpoints).

- [ ] **Step 3: Update `backend/app/schemas/schemas.py` & `__init__.py`**

Define all upgraded Pydantic schemas:
- `FlagItemOut` (`code`, `severity`, `field`, `message`, `suggested_value`, `meta`, `resolved: bool`)
- `DailyCellOut` & `DailyCellUpsert`
- `DateColumnOut`
- `OCRSnapshot` (`staff_code`, `staff_name`, `process_type`, `product_spec`, `quantity`, `unit`, `unit_price`)
- `SubmissionImageOut` (all sheet header fields, `triage_status`, `flags: list[FlagItemOut]`, `resolved_sheet_flags`, `process_totals: dict[str, float]`, `ocr_error`, `preprocess_meta`)
- `SubmissionImageUpdate` (`id`, `sheet_no`, `normalized_product`, `main_unit_price`, `resolved_sheet_flags`)
- `WorkRecordOut` & `WorkRecordUpsert` (with `daily_cells`, `flags`, `resolved_flags`, `amount`, `unit_price`, `quantity`, `process_type`, `product_spec`, `workshop`, `section`, `block_index`, `is_altered`)
- `ValidationSummary` (`can_submit`, `error_count`, `warning_count`, `unresolved_warning_count`, `batch_errors`, `sheet_issues`, `record_issues`, `thresholds`)
- Master data schemas: `EmployeeCreate/Update/Out`, `PieceRateCreate/Update/Out`, `SpecVocabularyCreate/Update/Out`, `MasterDataImportResult`.

- [ ] **Step 4: Implement `backend/app/services/ocr_pipeline.py`**

`async def run_image_ocr_pipeline(image_id: int, session_factory=SessionLocal) -> None`:
1. Open dedicated DB session, load `SubmissionImage` + active `hint_term` vocab terms + `MasterDataContext`.
2. Mark `img.ocr_status = "processing"`, commit.
3. Run `ocr_provider.extract(proc_path, vocab_terms=hint_terms)`.
4. If `extracted.image_orientation_deg in {90, 180, 270}`:
   - Run `preprocess_image(orig_path, proc_path, max_edge=settings.OCR_IMAGE_MAX_EDGE, extra_rotate_cw=extracted.image_orientation_deg)` and update `preprocess_meta_json`.
   - Re-run `ocr_provider.extract(proc_path, vocab_terms=hint_terms)` once.
5. Run `reconcile_extracted_sheet(extracted, master_ctx, preprocess_meta, settings.OCR_LOW_CONFIDENCE_THRESHOLD)`.
6. Delete any prior `WorkRecord` rows for `image_id` (clean reprocess), write sheet header fields + `triage_status` + `sheet_flags_json` + new `WorkRecord` & `WorkRecordDailyCell` rows (setting `is_verified = reconciled.auto_verify_eligible` for Option A), set `img.ocr_status = "completed"`, commit.
7. On any exception: rollback, reload `img`, set `img.ocr_status = "failed"`, `img.triage_status = "red"`, store error JSON in `ocr_raw_json`, commit.

- [ ] **Step 5: Update `validation.py`, `serializers.py`, `files.py`, and `finance.py`**

- `validation.py`: provide `load_master_data_context(db, exclude_submission_id)`, `validate_submission_with_db(db, submission)`, and updated `compute_is_manually_edited` comparing new `OCRSnapshot` fields.
- `serializers.py`: `serialize_submission_detail(db, submission)` builds full 3-tier response including `process_totals` (`main_sum`, `chemao_sum`, `chengmao_sum`) and `ValidationSummary`.
- `files.py`: accept `variant: Literal["proc", "orig"] = Query(default="proc")` and serve `img.proc_file_path` or `img.orig_file_path`.
- `finance.py`:
  - `upload_submission_images`: write `*_orig{ext}`, run `preprocess_image` to `*_proc.jpg`, insert `SubmissionImage(ocr_status="pending")`, enqueue `background_tasks.add_task(run_image_ocr_pipeline, img.id)`.
  - `reprocess_submission_image`: reset `ocr_status="pending"`, enqueue `run_image_ocr_pipeline`.
  - `update_submission`: persist `payload.images` header edits & `resolved_sheet_flags`, upsert `payload.records` + `daily_cells` + `resolved_flags`, recalculate `amount` via `Decimal` and `is_manually_edited`, return revalidated `SubmissionDetail`.
  - `submit_submission`: run `validate_submission_with_db`; block if `not validation["can_submit"]`.

- [ ] **Step 6: Run tests and commit**

Run: `cd backend && uv run pytest tests/test_finance_pipeline.py -v`
Expected: PASS.

```bash
git add backend/app/schemas/ backend/app/services/ocr_pipeline.py backend/app/services/validation.py backend/app/services/serializers.py backend/app/api/files.py backend/app/api/finance.py backend/tests/test_finance_pipeline.py
git commit -m "feat(api): wire async L1-L3 OCR pipeline, reprocess endpoint, and 3-tier finance API"
```

---

### Task 7: Admin Master Data CRUD/Import API & 3-Sheet Excel/CSV Exporter

**Files:**
- Create: `backend/app/api/master_data.py`
- Create: `backend/app/services/exporter.py`
- Modify: `backend/app/api/admin.py`
- Modify: `backend/app/api/__init__.py`
- Modify: `backend/app/main.py`
- Modify: `backend/tests/test_api.py`
- Test: `backend/tests/test_master_data_and_export.py`

**Interfaces:**
- Consumes: `Employee`, `PieceRate`, `SpecVocabulary`, `Submission`, `require_admin`, `openpyxl`.
- Produces:
  - `/api/admin/master-data/{employees|piece-rates|vocabularies}` (GET/POST/PATCH/DELETE + `POST .../import` supporting `.csv` & `.xlsx`).
  - `build_xlsx_response(submissions: list[Submission], filename: str) -> StreamingResponse` and `build_csv_response(submissions: list[Submission], filename: str) -> StreamingResponse` in `app.services.exporter`.
  - `GET /api/admin/submissions/{id}/export?format=xlsx|csv` and `GET /api/admin/export?format=xlsx|csv` (default `xlsx`).

- [ ] **Step 1: Write the failing test `backend/tests/test_master_data_and_export.py`**

Test:
1. Admin CRUD on `employees`, `piece-rates`, `vocabularies` (and verify `finance` user receives 403).
2. Bulk CSV and XLSX import for employees & piece rates (verify upsert idempotency and error row reporting).
3. Single & batch `.xlsx` export: parse returned bytes with `openpyxl.load_workbook`, assert exactly 3 sheets (`工资明细`, `按员工汇总`, `按品名与单价汇总`), verify different unit prices for same product are NOT merged in sheet 3, verify formula-injection prefix `=` is escaped, verify `?format=csv` returns UTF-8 BOM CSV.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && uv run pytest tests/test_master_data_and_export.py -v`
Expected: FAIL (`404` / `ModuleNotFoundError`).

- [ ] **Step 3: Implement `backend/app/api/master_data.py` and mount router in `backend/app/main.py`**

- Endpoints under `APIRouter(prefix="/admin/master-data", tags=["admin-master-data"])` guarded by `require_admin`:
  - Employees: `GET /employees?keyword=&is_active=`, `POST /employees`, `PATCH /employees/{id}`, `DELETE /employees/{id}`, `POST /employees/import`.
  - Piece rates: `GET /piece-rates?keyword=&process_type=`, `POST /piece-rates`, `PATCH /piece-rates/{id}`, `DELETE /piece-rates/{id}`, `POST /piece-rates/import`.
  - Vocabularies: `GET /vocabularies?vocab_type=&category=`, `POST /vocabularies`, `PATCH /vocabularies/{id}`, `DELETE /vocabularies/{id}`, `POST /vocabularies/import`.
- Shared file-table reader supporting UTF-8/UTF-8-SIG `.csv` and `.xlsx` (`openpyxl`), returning `MasterDataImportResult(created, updated, skipped, errors)`.

- [ ] **Step 4: Implement `backend/app/services/exporter.py` and update `backend/app/api/admin.py`**

In `exporter.py`:
- `_safe_excel_text(value)`: escapes leading `= + - @ \t \r` with `'`.
- Sheet 1 `工资明细`: `提交单号 | 单号 | 工号 | 姓名 | 车间 | 品名/工序 | 规格 | 数量 | 单位 | 单价 | 金额 | 备注 | 异常与修正留痕 | 上传人 | 审核人`.
- Sheet 2 `按员工汇总`: aggregate by `(staff_code, staff_name, workshop)` → `工号 | 姓名 | 车间 | 单据数 | 总数量 | 总金额` (using `Decimal`).
- Sheet 3 `按品名与单价汇总`: aggregate by `(product_spec, unit_price)` → `品名/工序 | 单价 | 总数量 | 总金额` (strictly keeping distinct unit prices separate).
- Auto-fit column widths + bold styled headers.

In `admin.py`:
- Update `serialize_submission_detail(db, sub)` calls.
- Update search keyword filter to also match `SubmissionImage.sheet_no` and `WorkRecord.product_spec`.
- Update `/submissions/{id}/export` and `/export` to accept `export_format: Literal["xlsx", "csv"] = Query(default="xlsx", alias="format")`.
- Update `backend/tests/test_api.py` to match the upgraded 3-tier API contracts.

- [ ] **Step 5: Run full backend test suite & lint, then commit**

Run: `cd backend && uv run pytest -v && uv run ruff check app tests`
Expected: All tests PASS, 0 ruff errors.

```bash
git add backend/app/api/master_data.py backend/app/services/exporter.py backend/app/api/admin.py backend/app/api/__init__.py backend/app/main.py backend/tests/test_master_data_and_export.py backend/tests/test_api.py
git commit -m "feat(admin): add master data CRUD/import APIs and 3-sheet Excel payroll exporter"
```

---

### Task 8: Offline Golden Set Evaluation Harness (`backend/eval/`)

**Files:**
- Modify: `.gitignore`
- Create: `backend/eval/__init__.py`
- Create: `backend/eval/golden/0018537.json`
- Create: `backend/eval/golden/0018730.json`
- Create: `backend/eval/golden/0017305.json`
- Create: `backend/eval/run_eval.py`
- Test: `backend/tests/test_eval_runner.py`

**Interfaces:**
- Consumes: `preprocess_image`, `MockOCRProvider`, `VisionAPIOCRProvider`, `reconcile_extracted_sheet`, `seed.py` master data fixtures.
- Produces: CLI `cd backend && uv run python eval/run_eval.py --provider mock|vision_api` outputting JSON + readable table report of accuracy metrics.

- [ ] **Step 1: Add `backend/eval/images/` to `.gitignore`**

Append `backend/eval/images/` so real workshop photos containing staff/payroll info are never accidentally committed.

- [ ] **Step 2: Write the failing test `backend/tests/test_eval_runner.py`**

```python
import asyncio

from eval.run_eval import evaluate_golden_set


def test_golden_eval_passes_on_mock_provider(tmp_path):
    report = asyncio.run(evaluate_golden_set(provider_name="mock", images_dir=tmp_path))
    assert report["total_sheets"] == 3
    assert report["sheet_no_accuracy"] == 1.0
    assert report["quantity_exact_rate"] == 1.0
    assert report["price_exact_rate"] == 1.0
    assert report["expected_flag_recall"] == 1.0
```

- [ ] **Step 3: Create `backend/eval/golden/{0018537,0018730,0017305}.json` and `backend/eval/run_eval.py`**

- Each Golden JSON specifies: `filename_hint`, `expected_sheet_no`, `expected_main_price`, `expected_records` (`[{staff_code, process_type, quantity, unit_price}]`), `expected_sheet_flags`, `expected_record_flags`.
- `run_eval.py`: loads all `eval/golden/*.json`, uses real local image if present in `eval/images/` (or generates a temp dummy JPEG in `mock` mode), runs L1 → L2 → L3 with default master data context, computes per-sheet and overall metrics (`sheet_no_accuracy`, `emp_code_precision`, `emp_code_recall`, `quantity_exact_rate`, `price_exact_rate`, `expected_flag_recall`), and prints a concise summary table.

- [ ] **Step 4: Run test & CLI smoke check, then commit**

Run: `cd backend && uv run pytest tests/test_eval_runner.py -v && uv run python eval/run_eval.py --provider mock`
Expected: PASS and 100% metrics on mock fixtures.

```bash
git add .gitignore backend/eval/ backend/tests/test_eval_runner.py
git commit -m "feat(eval): add 3-sample golden set fixtures and offline L1-L3 evaluation runner"
```

---

### Task 9: Frontend API Types, Endpoints & Thin Client Helpers

**Files:**
- Modify: `frontend/src/api/types.ts`
- Modify: `frontend/src/api/endpoints.ts`
- Modify: `frontend/src/api/validation.ts`

**Interfaces:**
- Consumes: Upgraded backend OpenAPI / Pydantic response contracts from Tasks 6 & 7.
- Produces:
  - TypeScript interfaces in `types.ts`: `FlagSeverity`, `FlagItem`, `TriageStatus`, `ProcessType`, `DailyCell`, `DateColumnHeader`, `SubmissionImage`, `SubmissionImageUpdatePayload`, `WorkRecord`, `WorkRecordUpsertPayload`, `SubmissionDetail`, `Employee`, `PieceRate`, `SpecVocabulary`, `MasterDataImportResult`.
  - API clients in `endpoints.ts`: `financeApi.reprocessImage`, `filesApi.imageUrl(id, variant)`, `adminApi.exportSingle(id, format)`, `adminApi.exportFiltered(params, format)`, `masterDataApi`.
  - Thin UI helpers in `validation.ts`: `computePreviewAmount`, `isCellChanged`, `computeRecordManuallyEdited`, `flattenIssueTargets`.

- [ ] **Step 1: Update `frontend/src/api/types.ts`**

Replace the old flat `WorkRecord` / `SubmissionImage` types with the exact 3-tier structures matching Task 6 & Task 7 backend schemas (`quantity`, `unit_price`, `amount`, `process_type`, `product_spec`, `workshop`, `section`, `block_index`, `is_altered`, `flags`, `resolved_flags`, `daily_cells`, sheet header fields + `triage_status` + `process_totals`, and master data types).

- [ ] **Step 2: Update `frontend/src/api/endpoints.ts`**

- Add `financeApi.reprocessImage(submissionId: number, imageId: number): Promise<SubmissionDetail>`.
- Update `filesApi.imageUrl(imageId: number, variant: 'proc' | 'orig' = 'proc')`.
- Update `adminApi.exportSingle` / `exportFiltered` to pass `format=xlsx|csv` (default `xlsx`) and save `.xlsx` or `.csv`.
- Add `masterDataApi` covering CRUD + `FormData` file import for `employees`, `piece-rates`, `vocabularies`.

- [ ] **Step 3: Refactor `frontend/src/api/validation.ts`**

Remove all duplicated business rule checks (`validateClientSubmission` hardcoding `empty_staff_name` etc.). Keep only:
- `computePreviewAmount(quantity: number | null, unitPrice: number | null): number | null` (rounded to 2 decimals for instant UI feedback while typing)
- `isCellChanged(record, field)` and `computeRecordManuallyEdited(record)` against `ocr_snapshot`
- `collectNavigationIssues(detail: SubmissionDetail)` returning ordered jump targets (`{ kind: 'sheet' | 'record', imageId, recordId?, field, severity, code, message }`) directly from backend `detail.images[].flags` and `detail.records[].flags`.

- [ ] **Step 4: Verify TypeScript compilation (expect downstream component errors until Tasks 10–11, or check syntax) and commit**

```bash
git add frontend/src/api/types.ts frontend/src/api/endpoints.ts frontend/src/api/validation.ts
git commit -m "feat(frontend): update API types, endpoints, and backend-driven validation helpers"
```

---

### Task 10: Workbench Components — ImageViewer, SheetHeaderCard, Grouped RecordTable & ValidationBar

**Files:**
- Modify: `frontend/src/components/workbench/ImageViewer.tsx`
- Create: `frontend/src/components/workbench/SheetHeaderCard.tsx`
- Modify: `frontend/src/components/workbench/RecordTable.tsx`
- Modify: `frontend/src/components/workbench/ValidationBar.tsx`

**Interfaces:**
- Consumes: `types.ts`, `endpoints.ts`, `validation.ts` (Task 9).
- Produces:
  - `ImageViewer`: loads `variant="proc"`, displays `sheet_no` + `triage_status` dot + `processing` spinner on thumbnails, exposes `onReprocessImage(imageId)` and original download button.
  - `SheetHeaderCard`: renders editable `sheet_no`, `normalized_product`, `main_unit_price` (+ 「应用到本单主加工行」 button), 3-way arithmetic totals strip (`上表之和 vs 底部总计` & `主加工 / 车毛 / 称毛`), and sheet-level flag chips with one-click acknowledge.
  - `RecordTable`: renders rows grouped by `main` / `chemao` / `chengmao` with group subtotals, expandable 10-day `DailyCellsDrawer` (showing date header, `suggested_day`, red-ink exclusion badge, daily sum vs row total), yellow flag action chips (`[改用工价库]` / `[确认无误]`), and admin readonly diff view.
  - `ValidationBar`: consumes backend `ValidationSummary`, provides 「仅看异常」 toggle and prev/next issue jump buttons across images.

- [ ] **Step 1: Upgrade `frontend/src/components/workbench/ImageViewer.tsx`**

- Fetch `filesApi.imageUrl(activeImage.id, 'proc')` for main canvas.
- Show `sheet_no || original_filename` + traffic-light dot (`green` emerald / `yellow` amber / `red` rose / `pending|processing` spinning loader) on thumbnail strip.
- Add toolbar buttons: 「重新识别」(visible in edit mode, calls `onReprocessImage`) and 「下载原图」(fetches `?variant=orig` blob).

- [ ] **Step 2: Create `frontend/src/components/workbench/SheetHeaderCard.tsx`**

Compact card above `RecordTable` for the currently active `SubmissionImage`:
- Row 1: `单号` input + `规格原文` (muted tooltip/subtext) + `规范品名/规格` input + `主单价` input + 「同步主单价」 button (updates all `process_type === 'main'` rows on this image).
- Row 2: Three-way reconciliation strip: `上表合计 {main_sum}` vs `底部总计 {upper_grand_total ?? '未写'}` | `车毛 {chemao_sum}` | `称毛 {chengmao_sum}` (highlights amber when `GRAND_TOTAL_MISMATCH` or `CROSS_PROCESS_DIFF` is unresolved).
- Row 3 (only if sheet has flags): Compact chips for each sheet flag with `[确认无误]` / `[撤销确认]` button toggling `code` in `resolved_sheet_flags`.

- [ ] **Step 3: Upgrade `frontend/src/components/workbench/RecordTable.tsx`**

- Group visible records by `process_type` (`main` 主加工 / `chemao` 车毛 / `chengmao` 称毛) with group header & subtotal row (sum quantity & sum amount).
- Columns: `▸` (expand daily cells), `#`, `工号`, `姓名/车间`, `品名/工序`, `数量`, `单价`, `金额`, `状态与快捷操作`, `✓`, `操作`.
- Yellow flag action chips inside the row:
  - `PRICE_CONFLICT` with `suggested_value`: buttons `[改用 ¥{suggested}]` (sets `unit_price`) and `[保留图面]` (adds `PRICE_CONFLICT` to `resolved_flags`).
  - `ALTERED_HANDWRITING`, `ROW_SUM_MISMATCH`, `UNKNOWN_EMP_ID`, `MISSING_ROW_TOTAL`, `LOW_CONFIDENCE`, `RATE_NOT_IN_MASTER`: show concise reason + `[确认]` button toggling flag in `resolved_flags`.
- Expandable **Daily Cells Drawer** under the row: horizontal 10-column grid matching `activeImage.date_columns`, highlighting altered cells, displaying `suggested_day` tooltip (e.g. `3日 → 建议23日`), dimming `is_red_ink` cells with `红字单价(不计产量)` badge, and showing `日格求和 vs 行合计`.
- Support `onlyIssues` filter prop from `ValidationBar`.

- [ ] **Step 4: Upgrade `frontend/src/components/workbench/ValidationBar.tsx`**

- Drive counts strictly from backend `ValidationSummary` (`error_count`, `unresolved_warning_count`).
- Add `仅看异常` toggle pill, `上一处 / 下一处异常` jump buttons, and retain `当前图 / 全部` scope switch + `一键全标`.

- [ ] **Step 5: Commit workbench components**

```bash
git add frontend/src/components/workbench/
git commit -m "feat(workbench): add SheetHeaderCard, grouped RecordTable with daily drawer, and backend-driven ValidationBar"
```

---

### Task 11: Finance Workbench Page, Admin Review/Submissions & Admin Master Data Page

**Files:**
- Modify: `frontend/src/pages/finance/FinanceWorkbenchPage.tsx`
- Modify: `frontend/src/pages/admin/AdminReviewPage.tsx`
- Modify: `frontend/src/pages/admin/AdminSubmissionsPage.tsx`
- Create: `frontend/src/pages/admin/AdminMasterDataPage.tsx`
- Modify: `frontend/src/App.tsx`
- Modify: `frontend/src/components/layout/AppShell.tsx`

**Interfaces:**
- Consumes: Task 9 API clients & Task 10 workbench components.
- Produces: Full end-to-end Finance HITL workbench, Admin review/export UI, and `/admin/master-data` management UI.

- [ ] **Step 1: Upgrade `frontend/src/pages/finance/FinanceWorkbenchPage.tsx`**

- Poll `financeApi.getSubmission(id)` every `1500ms` while any image has `ocr_status === 'pending' || ocr_status === 'processing'` (auto-stop when all settle, with cleanup on unmount).
- Maintain editable state for both `images` (header fields + `resolved_sheet_flags`) and `records` (including `daily_cells` + `resolved_flags`), saving via `PUT /api/finance/submissions/{id}` (1.5s debounce + immediate save on flag resolution / reprocess / submit).
- Wire `SheetHeaderCard` above `RecordTable` when viewing a single image, and pass `onReprocessImage` to `ImageViewer`.
- Update submit confirmation modal: summarize sheet count (green / yellow breakdown), total quantity, total amount, and any remaining unresolved yellow flags; hard-block only when `validation.can_submit === false` (jumping to the first red error).

- [ ] **Step 2: Upgrade `frontend/src/pages/admin/AdminReviewPage.tsx` & `AdminSubmissionsPage.tsx`**

- In `AdminReviewPage.tsx`: render readonly `SheetHeaderCard` + grouped `RecordTable`, filter pills (`全部 / 人工修正 / 异常提醒`), and export buttons (`导出 Excel (.xlsx)` primary + `CSV` secondary).
- In `AdminSubmissionsPage.tsx`: update export action to default `.xlsx` and display sheet numbers / total amount summary where appropriate.

- [ ] **Step 3: Create `frontend/src/pages/admin/AdminMasterDataPage.tsx` and wire route/nav**

- 3 Tabs: **员工花名册** (`emp_code`, `name`, `workshop`, `is_active`), **工价库** (`product_key`, `process_type`, `unit_price`, `workshop`, `remark`, `is_active`), **规格词表与别名** (`vocab_type`, `category`, `raw_pattern`, `canonical_value`, `priority`, `is_active`).
- Each tab provides: search bar, 「新增」 modal, inline edit/enable-disable/delete, and 「批量导入 (.csv/.xlsx)」 file picker showing `created / updated / skipped / errors` summary toast/modal.
- Register `/admin/master-data` in `frontend/src/App.tsx` (guarded by `RequireRole role="admin"`) and add 「主数据」 nav item to admin links in `frontend/src/components/layout/AppShell.tsx`.

- [ ] **Step 4: Build frontend to verify TypeScript and bundle**

Run: `cd frontend && npm run build`
Expected: PASS (`tsc -b && vite build` exits 0 with zero type or bundle errors).

- [ ] **Step 5: Commit**

```bash
git add frontend/src/pages/ frontend/src/App.tsx frontend/src/components/layout/AppShell.tsx
git commit -m "feat(frontend): complete HITL payroll workbench, Excel export buttons, and admin master data UI"
```

---

### Task 12: End-to-End Verification & Documentation Update

**Files:**
- Modify: `README.md`
- Modify: `CHANGELOG.md`

- [ ] **Step 1: Run full backend verification suite**

Run:
```bash
cd backend && uv run pytest -v && uv run ruff check app tests eval && uv run python eval/run_eval.py --provider mock
```
Expected: All unit & integration tests PASS, ruff clean, golden eval passes 100% on mock fixtures.

- [ ] **Step 2: Run full frontend production build**

Run:
```bash
cd frontend && npm run build
```
Expected: Exit code 0, zero TypeScript errors.

- [ ] **Step 3: Update `README.md` and `CHANGELOG.md`**

Document:
- How to configure `deepseek v4.1 flash` in `.env` (`OCR_PROVIDER=vision_api`, `OCR_API_BASE_URL`, `OCR_API_KEY`, `OCR_MODEL`, `OCR_STRUCTURED_MODE=auto`).
- How to import master data (`/admin/master-data`) and run offline golden evaluation (`uv run python eval/run_eval.py --provider vision_api` after placing local sample images in `backend/eval/images/`).
- Add v0.2.0 entry in `CHANGELOG.md`.

- [ ] **Step 4: Final commit**

```bash
git add README.md CHANGELOG.md
git commit -m "docs: document four-layer payroll OCR setup, DeepSeek V4.1 Flash config, and v0.2.0 changelog"
```
