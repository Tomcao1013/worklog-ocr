from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api import auth
from app.core import rate_limit
from app.core.config import settings
from app.core.database import Base, _make_engine, get_db
from app.core.security import hash_password
from app.models import User

IP = "192.0.2.1"
OTHER_IP = "192.0.2.2"
PASSWORD = "correct-password"


@pytest.fixture()
def login(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "SECRET_KEY", "s" * 32)
    monkeypatch.setattr(settings, "LOGIN_RATE_LIMIT_MAX_ATTEMPTS", 2)
    monkeypatch.setattr(settings, "LOGIN_RATE_LIMIT_WINDOW_SECONDS", 30)
    monkeypatch.setattr(settings, "LOGIN_RATE_LIMIT_LOCKOUT_SECONDS", 90)
    monkeypatch.setattr(settings, "TRUST_PROXY_HEADERS", False)
    monkeypatch.setattr(auth, "login_rate_limiter", rate_limit.LoginRateLimiter())
    engine = _make_engine(f"sqlite:///{tmp_path / 'login.db'}")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        for name in ("admin", "disabled"):
            db.add(User(username=name, display_name=name, password_hash=hash_password(PASSWORD),
                        is_active=name != "disabled"))
        db.commit()

    def get_session():
        with Session(engine) as db:
            yield db

    app = FastAPI()
    app.include_router(auth.router, prefix="/api")
    app.dependency_overrides[get_db] = get_session

    def request(password="wrong", *, name="admin", ip=IP, xff=None):
        with TestClient(app, client=(ip, 50000)) as client:
            return client.post(
                "/api/auth/login",
                headers={"X-Forwarded-For": xff} if xff else {},
                json={"username": name, "password": password},
            )

    try:
        yield request
    finally:
        engine.dispose()


def test_threshold_blocks_even_correct_password_but_not_other_ips(login):
    first = login()
    assert first.status_code == 401 and first.json()["detail"] == "账号或密码错误"
    locked = login()
    assert locked.status_code == 429 and locked.headers["Retry-After"] == "90"
    assert "登录失败次数过多" in locked.json()["detail"]
    assert login(PASSWORD).status_code == 429
    assert login(PASSWORD, ip=OTHER_IP).status_code == 200


def test_success_clears_normalized_account_but_retains_ip_failures(login):
    assert login(name=" ADMIN ").status_code == 401
    limiter = auth.login_rate_limiter
    assert (IP, "admin") in limiter._buckets
    assert login(PASSWORD).status_code == 200
    assert (IP, "admin") not in limiter._buckets
    assert login(name="another-user").status_code == 429


def test_disabled_user_is_not_counted_as_bad_password(login):
    for _ in range(2):
        assert login(PASSWORD, name="disabled").status_code == 403
    assert login(PASSWORD).status_code == 200


def test_spoofed_forwarding_headers_do_not_bypass_limit(login):
    assert login(xff=IP).status_code == 401
    assert login(xff=OTHER_IP).status_code == 429


def test_trusted_proxy_uses_first_address(login, monkeypatch):
    monkeypatch.setattr(settings, "TRUST_PROXY_HEADERS", True)
    assert login(xff=f"{IP}, 10.0.0.1").status_code == 401
    assert login(xff=f"{IP}, 10.0.0.2").status_code == 429
    assert login(PASSWORD, xff=f"{OTHER_IP}, 10.0.0.1").status_code == 200


def test_sliding_window_lock_expiry_and_cleanup(monkeypatch):
    now = 0.0
    monkeypatch.setattr(rate_limit, "time", SimpleNamespace(monotonic=lambda: now))
    limiter = rate_limit.LoginRateLimiter()

    def fail():
        return limiter.record_failure(IP, "admin", max_attempts=2, window_seconds=30, lockout_seconds=10)

    assert fail() is None
    now = 31
    assert fail() is None
    assert fail() == 10
    now = 40.5
    assert limiter.check(IP, "admin") == 1
    now = 41
    assert limiter.check(IP, "admin") is None
    assert fail() is None
    now = 120
    assert limiter.check(OTHER_IP, "other") is None
    assert not limiter._buckets
