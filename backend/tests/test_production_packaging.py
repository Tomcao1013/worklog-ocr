import re
from pathlib import Path

import pytest
from cryptography.fernet import Fernet
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from app import main
from app.core import config, database
from app.core.config import DEFAULT_SECRET_KEY, Settings, settings
from app.core.security import verify_password
from app.core.seed import seed_default_master_data, seed_default_users
from app.models import AppSetting, Employee, PieceRate, SpecVocabulary, User


@pytest.fixture()
def production_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    url = f"sqlite:///{tmp_path / 'worklog.db'}"
    monkeypatch.setattr(settings, "APP_ENV", "production")
    monkeypatch.setattr(settings, "SEED_DEMO", False)
    monkeypatch.setattr(settings, "SECRET_KEY", "s" * 32)
    monkeypatch.setattr(settings, "APP_CONFIG_ENC_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(settings, "INIT_ADMIN_PASSWORD", "first-login")
    monkeypatch.setattr(settings, "DATABASE_URL", url)
    monkeypatch.setattr(settings, "UPLOAD_DIR", str(tmp_path / "uploads"))
    monkeypatch.setattr(settings, "EMPLOYEE_DB_PATH", str(tmp_path / "missing.xls"))
    engine = database._make_engine(url)
    database.Base.metadata.create_all(engine)
    try:
        with Session(engine) as db:
            yield db
    finally:
        engine.dispose()


@pytest.mark.parametrize(
    "key,value",
    [
        ("SECRET_KEY", DEFAULT_SECRET_KEY),
        ("SECRET_KEY", "change-me-in-production-use-a-long-random-string"),
        ("SECRET_KEY", "x" * 31),
        ("APP_CONFIG_ENC_KEY", ""),
        ("APP_CONFIG_ENC_KEY", "invalid"),
    ],
)
def test_rejects_unsafe_production_keys(key, value):
    values = {"SECRET_KEY": "s" * 32, "APP_CONFIG_ENC_KEY": Fernet.generate_key().decode()}
    values[key] = value
    cfg = Settings(_env_file=None, APP_ENV="production", SEED_DEMO=False, **values)
    with pytest.raises(RuntimeError, match=key):
        cfg.validate_production_security()


@pytest.mark.parametrize("password", ["", " 1234567 "])
def test_empty_production_database_requires_password(production_db, monkeypatch, password):
    monkeypatch.setattr(settings, "INIT_ADMIN_PASSWORD", password)
    with pytest.raises(RuntimeError, match="INIT_ADMIN_PASSWORD"):
        seed_default_users(production_db)
    assert production_db.scalar(select(User)) is None


def test_production_creates_only_admin_once(production_db, monkeypatch):
    settings.validate_production_security()
    seed_default_users(production_db)
    monkeypatch.setattr(settings, "INIT_ADMIN_PASSWORD", "")
    seed_default_users(production_db)
    user = production_db.scalars(select(User)).one()
    assert (user.username, user.role) == ("admin", "admin")
    assert verify_password("first-login", user.password_hash)


@pytest.mark.parametrize(
    "key,value",
    [
        ("SECRET_KEY", DEFAULT_SECRET_KEY),
        ("SECRET_KEY", "change-me-in-production-use-a-long-random-string"),
        ("SECRET_KEY", "x" * 31),
        ("APP_CONFIG_ENC_KEY", ""),
        ("APP_CONFIG_ENC_KEY", "invalid"),
    ],
)
def test_production_seed_demo_still_rejects_unsafe_keys(key, value):
    values = {"SECRET_KEY": "s" * 32, "APP_CONFIG_ENC_KEY": Fernet.generate_key().decode()}
    values[key] = value
    cfg = Settings(_env_file=None, APP_ENV="production", SEED_DEMO=True, **values)
    with pytest.raises(RuntimeError, match=key):
        cfg.validate_production_security()


@pytest.mark.parametrize("env,demo", [("development", False), ("production", True)])
def test_demo_seeding_and_development_security_exception(production_db, monkeypatch, env, demo):
    monkeypatch.setattr(settings, "APP_ENV", env)
    monkeypatch.setattr(settings, "SEED_DEMO", demo)
    monkeypatch.setattr(settings, "INIT_ADMIN_PASSWORD", "")
    if env == "development":
        monkeypatch.setattr(settings, "SECRET_KEY", DEFAULT_SECRET_KEY)
        monkeypatch.setattr(settings, "APP_CONFIG_ENC_KEY", "")
    settings.validate_production_security()
    seed_default_users(production_db)
    seed_default_master_data(production_db)
    assert production_db.scalar(select(Employee)) is not None
    assert production_db.scalar(select(PieceRate)) is not None
    assert set(production_db.scalars(select(User.username))) == {"admin", "finance1", "finance2"}


def test_release_validates_tag_and_packages_root_version():
    workflow = (config.ROOT_DIR / ".github/workflows/release.yml").read_text(encoding="utf-8")
    validation, packaging = workflow.split("- name: Check backend", 1)
    version = (config.ROOT_DIR / "VERSION").read_text().rstrip("\n")
    assert re.fullmatch(r"v[A-Za-z0-9._+-]+", version)
    assert "VERSION=$(cat VERSION)" in validation
    assert "TAG=${TAG:-$VERSION}" in validation
    comparison = validation.index('if [[ "$TAG" != "$VERSION"')
    assert "exit 1" in validation[comparison:].split("fi", 1)[0]
    assert [line.strip() for line in packaging.splitlines() if "release_stage/VERSION" in line] == [
        "cp VERSION release_stage/VERSION"
    ]


def test_external_env_and_static_directory_priority(tmp_path, monkeypatch):
    root = tmp_path / "current"
    backend = root / "backend"
    backend.mkdir(parents=True)
    monkeypatch.setattr(config, "ROOT_DIR", root)
    monkeypatch.setattr(config, "BACKEND_DIR", backend)
    monkeypatch.delenv("FRONTEND_DIST_DIR", raising=False)
    monkeypatch.delenv("APP_ENV", raising=False)
    (root / ".env").write_text("APP_ENV=root")
    (backend / ".env").write_text("APP_ENV=backend")
    external = tmp_path / ".env"
    external.write_text("APP_ENV=production")
    monkeypatch.setenv("WORKLOG_ENV_FILE", str(external))
    cfg = Settings()
    assert cfg.APP_ENV == "production"
    assert cfg.resolved_frontend_dist_dir is None
    for directory in (root / "frontend/dist", root / "frontend_dist", tmp_path / "static"):
        directory.mkdir(parents=True)
        (directory / "index.html").write_text("SPA")
        if directory.name == "static":
            cfg.FRONTEND_DIST_DIR = str(directory)
        assert cfg.resolved_frontend_dist_dir == directory.resolve()
    monkeypatch.delenv("WORKLOG_ENV_FILE")
    assert Settings().APP_ENV == "backend"
    (backend / ".env").unlink()
    assert Settings().APP_ENV == "root"


def test_spa_routes_assets_and_traversal(tmp_path):
    dist = tmp_path / "frontend_dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("SPA")
    (dist / "assets/app.js").write_text("js")
    (dist / "icon.svg").write_text("icon")
    (tmp_path / "outside.txt").write_text("private")
    app = FastAPI()
    main.mount_frontend_static(app, dist)
    with TestClient(app) as client:
        for path in ("/", "/admin/users", "/finance/workbench/123"):
            response = client.get(path)
            assert response.status_code == 200 and response.text == "SPA"
        assert client.get("/assets/app.js").text == "js"
        assert client.get("/icon.svg").text == "icon"
        for path in ("/api", "/api/nonexistent"):
            response = client.get(path)
            assert response.status_code == 404 and response.text != "SPA"
        # Encode the dots to prevent the HTTP client from normalizing them away.
        assert client.get("/%2e%2e/outside.txt").text == "SPA"
        assert client.get("/%2e%2e/%2e%2e/etc/passwd").text == "SPA"
        assert client.get("/assets/%2e%2e/%2e%2e/outside.txt").status_code == 404


@pytest.mark.parametrize("provider", ["mock", "vision_api"])
def test_production_startup_and_health_version(production_db, tmp_path, monkeypatch, provider):
    engine = production_db.get_bind()
    sessions = sessionmaker(engine)
    version = (config.ROOT_DIR / "VERSION").read_text().strip()
    assert main.app.version == settings.resolved_app_version == version
    monkeypatch.setattr(settings, "OCR_PROVIDER", provider)
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "SessionLocal", sessions)
    monkeypatch.setattr(database, "SessionLocal", sessions)
    monkeypatch.setattr(main.SettingsService, "_cache", {})
    with TestClient(main.app) as client:
        assert client.get("/api/health").json() == {
            "status": "ok",
            "version": version,
            "ocr_provider": provider,
            "is_mock_mode": provider == "mock",
            "draining": False,
        }
        assert production_db.get(AppSetting, "master_data_seeded_v1") is not None
        for model in (Employee, PieceRate, SpecVocabulary):
            assert production_db.scalar(select(model)) is None
        monkeypatch.setattr(config, "ROOT_DIR", tmp_path)
        assert client.get("/api/health").json()["version"] == "dev"
        (tmp_path / "VERSION").write_text("v1.2.3\n")
        result = client.get("/api/health").json()
        assert result["status"] == "ok" and result["version"] == "v1.2.3"
    monkeypatch.setattr(settings, "APP_CONFIG_ENC_KEY", "")
    with pytest.raises(RuntimeError, match="APP_CONFIG_ENC_KEY"), TestClient(main.app):
        pass


def test_sqlite_connection_pragmas(production_db):
    conn = production_db.connection()
    assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
    assert conn.exec_driver_sql("PRAGMA journal_mode").scalar() == "wal"
    assert conn.exec_driver_sql("PRAGMA busy_timeout").scalar() == 5000
