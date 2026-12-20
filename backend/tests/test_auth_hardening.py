from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.core import config as config_module
from app.core import database as db_module
from app.core import seed as seed_module
from app.core.config import DEFAULT_SECRET_KEY, Settings
from app.core.security import hash_password
from app.core.seed import seed_default_master_data, seed_default_users
from app.main import app
from app.models import AuditLog, User
from app.services.settings_service import SettingsService


@pytest.fixture()
def auth_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "auth_hardening_test.db"
    upload_dir = tmp_path / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(config_module.settings, "DATABASE_URL", f"sqlite:///{db_file}")
    monkeypatch.setattr(config_module.settings, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(config_module.settings, "SEED_DEMO", False)

    test_engine = db_module._make_engine(f"sqlite:///{db_file}")
    TestSessionLocal = db_module.sessionmaker(
        bind=test_engine, autocommit=False, autoflush=False, expire_on_commit=False
    )

    monkeypatch.setattr(db_module, "engine", test_engine)
    monkeypatch.setattr(db_module, "SessionLocal", TestSessionLocal)

    from app import main as main_module

    monkeypatch.setattr(main_module, "engine", test_engine)
    monkeypatch.setattr(main_module, "SessionLocal", TestSessionLocal)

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
        with TestClient(app) as c:
            yield c, TestSessionLocal
    finally:
        SettingsService.invalidate_cache()
        app.dependency_overrides.clear()
        test_engine.dispose()


def _login(client: TestClient, username: str, password: str) -> dict:
    resp = client.post("/api/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    return resp.json()


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def test_login_updates_last_login_at_and_writes_audit_log(auth_env):
    client, SessionLocal = auth_env

    with SessionLocal() as db:
        user = db.scalar(select(User).where(User.username == "finance1"))
        assert user is not None
        assert user.last_login_at is None

    login_data = _login(client, "finance1", "finance123")
    assert login_data["user"]["last_login_at"] is not None

    with SessionLocal() as db:
        user = db.scalar(select(User).where(User.username == "finance1"))
        assert user is not None
        assert user.last_login_at is not None

        audit = db.scalar(
            select(AuditLog)
            .where(AuditLog.action == "auth.login", AuditLog.actor_id == user.id)
            .order_by(AuditLog.id.desc())
        )
        assert audit is not None
        assert audit.resource_type == "user"
        assert audit.resource_id == str(user.id)


def test_change_password_validation_and_immediate_jwt_invalidation(auth_env):
    client, SessionLocal = auth_env

    old_token = _login(client, "finance1", "finance123")["access_token"]
    assert client.get("/api/auth/me", headers=_auth(old_token)).status_code == 200

    # Wrong current password -> 400
    resp_wrong = client.post(
        "/api/auth/change-password",
        json={"current_password": "wrong-password", "new_password": "newpassword1"},
        headers=_auth(old_token),
    )
    assert resp_wrong.status_code == 400

    # Same password as current -> 400
    resp_same = client.post(
        "/api/auth/change-password",
        json={"current_password": "finance123", "new_password": "finance123"},
        headers=_auth(old_token),
    )
    assert resp_same.status_code == 400

    # Valid change succeeds and returns new token
    resp_ok = client.post(
        "/api/auth/change-password",
        json={"current_password": "finance123", "new_password": "newpassword123"},
        headers=_auth(old_token),
    )
    assert resp_ok.status_code == 200, resp_ok.text
    new_token = resp_ok.json()["access_token"]
    assert new_token != old_token

    # Old JWT is immediately rejected with 401
    assert client.get("/api/auth/me", headers=_auth(old_token)).status_code == 401
    # New JWT works
    assert client.get("/api/auth/me", headers=_auth(new_token)).status_code == 200

    # Old password fails login; new password succeeds
    assert (
        client.post(
            "/api/auth/login", json={"username": "finance1", "password": "finance123"}
        ).status_code
        == 401
    )
    _login(client, "finance1", "newpassword123")

    with SessionLocal() as db:
        user = db.scalar(select(User).where(User.username == "finance1"))
        assert user is not None
        assert user.token_version == 1


def test_admin_reset_password_deactivation_and_role_change_invalidate_jwt(auth_env):
    client, SessionLocal = auth_env
    admin_token = _login(client, "admin", "admin123")["access_token"]

    with SessionLocal() as db:
        f1 = db.scalar(select(User).where(User.username == "finance1"))
        assert f1 is not None
        f1_id = f1.id
        assert f1.token_version == 0

    # 1. Admin password reset increments token_version and invalidates old JWT immediately
    token_v0 = _login(client, "finance1", "finance123")["access_token"]
    assert client.get("/api/auth/me", headers=_auth(token_v0)).status_code == 200

    r_reset = client.patch(
        f"/api/admin/users/{f1_id}",
        json={"password": "resetPassword99"},
        headers=_auth(admin_token),
    )
    assert r_reset.status_code == 200, r_reset.text
    assert client.get("/api/auth/me", headers=_auth(token_v0)).status_code == 401
    with SessionLocal() as db:
        assert db.get(User, f1_id).token_version == 1

    # 2. Admin role change increments token_version and invalidates old JWT immediately
    token_v1 = _login(client, "finance1", "resetPassword99")["access_token"]
    assert client.get("/api/auth/me", headers=_auth(token_v1)).status_code == 200

    r_role = client.patch(
        f"/api/admin/users/{f1_id}",
        json={"role": "admin"},
        headers=_auth(admin_token),
    )
    assert r_role.status_code == 200, r_role.text
    assert client.get("/api/auth/me", headers=_auth(token_v1)).status_code == 401
    with SessionLocal() as db:
        assert db.get(User, f1_id).token_version == 2

    # 3. Admin deactivation increments token_version and invalidates old JWT immediately
    token_v2 = _login(client, "finance1", "resetPassword99")["access_token"]
    assert client.get("/api/auth/me", headers=_auth(token_v2)).status_code == 200

    r_deact = client.patch(
        f"/api/admin/users/{f1_id}",
        json={"is_active": False},
        headers=_auth(admin_token),
    )
    assert r_deact.status_code == 200, r_deact.text
    assert client.get("/api/auth/me", headers=_auth(token_v2)).status_code == 401
    with SessionLocal() as db:
        assert db.get(User, f1_id).token_version == 3


def test_validate_secret_key_rules():
    # Production with default secret -> raises RuntimeError
    with pytest.raises(RuntimeError):
        Settings(_env_file=None, APP_ENV="production", SECRET_KEY=DEFAULT_SECRET_KEY).validate_secret_key()

    # Production with empty secret -> raises RuntimeError
    with pytest.raises(RuntimeError):
        Settings(_env_file=None, APP_ENV="production", SECRET_KEY="").validate_secret_key()

    # Production with whitespace-only secret -> raises RuntimeError
    with pytest.raises(RuntimeError):
        Settings(_env_file=None, APP_ENV="production", SECRET_KEY="   ").validate_secret_key()

    # Production with strong non-default key -> passes
    Settings(
        _env_file=None,
        APP_ENV="production",
        SECRET_KEY="a-strong-random-production-secret-key-2026",
    ).validate_secret_key()

    # Development with default or empty key -> passes
    Settings(_env_file=None, APP_ENV="development", SECRET_KEY=DEFAULT_SECRET_KEY).validate_secret_key()
    Settings(_env_file=None, APP_ENV="development", SECRET_KEY="").validate_secret_key()


def test_seed_default_users_respects_existing_users_and_seed_demo_flag(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    # Case 1: Empty users table + SEED_DEMO=False -> seeds default users
    db_empty = tmp_path / "empty.db"
    eng1 = db_module._make_engine(f"sqlite:///{db_empty}")
    Session1 = db_module.sessionmaker(bind=eng1, autocommit=False, autoflush=False)
    db_module.Base.metadata.create_all(bind=eng1)
    monkeypatch.setattr(seed_module.settings, "SEED_DEMO", False)

    try:
        with Session1() as db:
            seed_default_users(db)
            usernames = set(db.scalars(select(User.username)).all())
            assert {"admin", "finance1", "finance2"}.issubset(usernames)
    finally:
        eng1.dispose()

    # Case 2: Non-empty users table + SEED_DEMO=False -> does NOT recreate demo users
    db_nonempty = tmp_path / "nonempty.db"
    eng2 = db_module._make_engine(f"sqlite:///{db_nonempty}")
    Session2 = db_module.sessionmaker(bind=eng2, autocommit=False, autoflush=False)
    db_module.Base.metadata.create_all(bind=eng2)

    try:
        with Session2() as db:
            db.add(
                User(
                    username="custom_admin",
                    display_name="自定义管理员",
                    password_hash=hash_password("custom123"),
                    role="admin",
                    is_active=True,
                )
            )
            db.commit()

            monkeypatch.setattr(seed_module.settings, "SEED_DEMO", False)
            seed_default_users(db)
            usernames = set(db.scalars(select(User.username)).all())
            assert usernames == {"custom_admin"}

            # Case 3: Non-empty users table + SEED_DEMO=True -> DOES create demo users
            monkeypatch.setattr(seed_module.settings, "SEED_DEMO", True)
            seed_default_users(db)
            usernames_after = set(db.scalars(select(User.username)).all())
            assert usernames_after == {"custom_admin", "admin", "finance1", "finance2"}
    finally:
        eng2.dispose()
