from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core import config as config_module
from app.core import database as db_module
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import Submission, SubmissionImage, User, WorkRecord
from app.services.settings_service import SettingsService


@pytest.fixture()
def test_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    SettingsService.invalidate_cache()
    db_file = tmp_path / "test_finance_summary.db"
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
        with TestingSession() as db:
            yield db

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


def test_finance_summary_queues_and_month_totals(test_env):
    client, Session = test_env
    finance_h = _login(client, "finance1", "finance123")
    admin_h = _login(client, "admin", "admin123")
    assert client.get("/api/finance/summary", headers=admin_h).status_code == 403

    with Session() as db:
        owner = db.query(User).filter(User.username == "finance1").one()
        other = db.query(User).filter(User.username == "finance2").one()

        def add(number, status, *, user=owner, work_date=date(2026, 12, 1), **fields):
            sub = Submission(
                submission_no=number,
                uploader_id=user.id,
                work_date=work_date,
                status=status,
                **fields,
            )
            db.add(sub)
            return sub

        for i, day in enumerate((2, 4, 1, 5, 3, 5)):
            add(
                f"R{i}",
                "rejected",
                reviewed_at=datetime(2026, 12, day, tzinfo=UTC),
                review_comment=f"退回原因 {i}",
            )
        add("R-other", "rejected", user=other, reviewed_at=datetime(2026, 12, 7, tzinfo=UTC))
        add(
            "D1",
            "draft",
            images=[
                SubmissionImage(
                    orig_file_path="d.jpg",
                    proc_file_path="p.jpg",
                    original_filename="d.jpg",
                )
            ],
            records=[WorkRecord(), WorkRecord()],
        )
        add("P2", "pending_review", submitted_at=datetime(2026, 12, 8, tzinfo=UTC))
        add("P1", "pending_review", submitted_at=datetime(2026, 12, 6, tzinfo=UTC))
        exported = add(
            "A1",
            "approved",
            records=[WorkRecord(amount=Decimal("10.05")), WorkRecord(amount=Decimal("0.05"))],
        )
        add(
            "A2",
            "approved",
            work_date=date(2026, 12, 31),
            records=[WorkRecord(amount=Decimal("20.20"))],
        )
        add(
            "A-prev",
            "approved",
            work_date=date(2026, 11, 30),
            records=[WorkRecord(amount=Decimal(100))],
        )
        add("A-next", "approved", work_date=date(2027, 1, 1))
        add("A-other", "approved", user=other, records=[WorkRecord(amount=Decimal(99))])
        db.commit()

    resp = client.get(
        f"/api/finance/submissions/{exported.id}/export",
        params={"format": "csv"},
        headers=finance_h,
    )
    assert resp.status_code == 200, resp.text
    resp = client.get("/api/finance/summary", params={"month": "2026-12"}, headers=finance_h)
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["rejected_count"] == 6
    assert [s["submission_no"] for s in data["rejected"]] == ["R5", "R3", "R1", "R4", "R0"]
    assert data["rejected"][0]["review_comment"] == "退回原因 5"
    assert data["draft_count"] == 1
    assert [s["submission_no"] for s in data["drafts"]] == ["D1"]
    assert data["drafts"][0]["image_count"] == 1
    assert data["drafts"][0]["record_count"] == 2
    assert data["pending_review_count"] == 2
    assert [s["submission_no"] for s in data["pending"]] == ["P1", "P2"]
    assert data["month"] == {
        "month": "2026-12",
        "approved_count": 2,
        "approved_amount": 30.30,
        "unexported_count": 1,
    }

    prev = client.get("/api/finance/summary", params={"month": "2026-11"}, headers=finance_h)
    assert prev.json()["rejected"] == data["rejected"]
    assert prev.json()["month"]["approved_amount"] == 100


def test_finance_summary_empty_and_invalid_month(test_env):
    client, _ = test_env
    headers = _login(client, "finance1", "finance123")
    resp = client.get("/api/finance/summary", headers=headers)
    assert resp.status_code == 200, resp.text
    assert resp.json() == {
        "rejected_count": 0,
        "draft_count": 0,
        "pending_review_count": 0,
        "rejected": [],
        "drafts": [],
        "pending": [],
        "month": {
            "month": datetime.now().astimezone().strftime("%Y-%m"),
            "approved_count": 0,
            "approved_amount": 0,
            "unexported_count": 0,
        },
    }
    for month in ("2026-13", "2026-00", "2026-1"):
        invalid = client.get("/api/finance/summary", params={"month": month}, headers=headers)
        assert invalid.status_code == 422
