from pathlib import Path

import pytest
from cryptography.fernet import Fernet
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.core import database as db_module
from app.core.config import Settings
from app.models import AppSetting, AuditLog, User
from app.services import settings_service as settings_mod
from app.services.settings_service import (
    SETTING_SPECS,
    SettingsService,
    decrypt_secret,
    encrypt_secret,
    mask_secret,
)


@pytest.fixture()
def db_session(tmp_path: Path):
    db_file = tmp_path / "settings_test.db"
    engine = db_module._make_engine(f"sqlite:///{db_file}")
    SessionLocal = db_module.sessionmaker(
        bind=engine, autocommit=False, autoflush=False, expire_on_commit=False
    )
    db_module.Base.metadata.create_all(bind=engine)
    SettingsService.invalidate_cache()
    with SessionLocal() as db:
        admin = User(
            username="admin",
            display_name="管理员",
            password_hash="not-used",
            role="admin",
            is_active=True,
        )
        db.add(admin)
        db.commit()
        db.refresh(admin)
        yield db, admin
    SettingsService.invalidate_cache()
    engine.dispose()


def _make_cfg(**overrides) -> Settings:
    # Build an isolated Settings object independent of repo .env values.
    defaults = {
        "APP_ENV": "development",
        "APP_CONFIG_ENC_KEY": "",
        "OCR_PROVIDER": "mock",
        "OCR_API_BASE_URL": "https://api.openai.com/v1",
        "OCR_API_KEY": "",
        "OCR_MODEL": "gpt-4o-mini",
        "OCR_TIMEOUT_SECONDS": 60,
        "OCR_STRUCTURED_MODE": "auto",
        "OCR_MAX_RETRIES": 1,
        "OCR_IMAGE_MAX_EDGE": 2560,
        "OCR_DEFAULT_UNIT": "条",
        "OCR_PRICE_INPUT_PER_MTOK": 0.0,
        "OCR_PRICE_OUTPUT_PER_MTOK": 0.0,
        "OCR_LOW_CONFIDENCE_THRESHOLD": 0.85,
        "WORKLOAD_HIGH_WARNING_THRESHOLD": 500.0,
        "MAX_REASONABLE_PRICE": 50.0,
        "PRICE_TOLERANCE": 0.01,
        "QTY_TOLERANCE": 0.01,
        "LOW_RES_SHORT_EDGE": 900,
        "AUTO_VERIFY_GREEN": True,
        "MAX_IMAGE_BYTES": 15 * 1024 * 1024,
        "EXPORT_DEFAULT_FORMAT": "xlsx",
    }
    defaults.update(overrides)
    return Settings(_env_file=None, **defaults)


def test_precedence_default_env_db(db_session: tuple[Session, User], monkeypatch: pytest.MonkeyPatch):
    db, admin = db_session
    monkeypatch.delenv("OCR_MODEL", raising=False)
    monkeypatch.delenv("OCR_TIMEOUT_SECONDS", raising=False)

    # 1. Default when neither env nor DB overrides
    cfg_default = _make_cfg()
    SettingsService.invalidate_cache()
    eff_default = SettingsService.get_effective(db, cfg=cfg_default)
    assert eff_default.ocr_model == SETTING_SPECS["ocr.model"].default
    assert eff_default.ocr_timeout_seconds == 60
    items_default = {i["key"]: i for i in SettingsService.get_public_items(db, cfg=cfg_default)}
    assert items_default["ocr.model"]["source"] == "default"
    assert items_default["ocr.timeout_seconds"]["source"] == "default"

    # 2. Env overrides default
    cfg_env = _make_cfg(OCR_MODEL="env-model-v1", OCR_TIMEOUT_SECONDS=90)
    SettingsService.invalidate_cache()
    eff_env = SettingsService.get_effective(db, cfg=cfg_env)
    assert eff_env.ocr_model == "env-model-v1"
    assert eff_env.ocr_timeout_seconds == 90
    items_env = {i["key"]: i for i in SettingsService.get_public_items(db, cfg=cfg_env)}
    assert items_env["ocr.model"]["source"] == "env"
    assert items_env["ocr.timeout_seconds"]["source"] == "env"

    # 3. DB overrides env
    SettingsService.update_many(
        db,
        [
            {"key": "ocr.model", "value": "db-model-v2"},
            {"key": "ocr.timeout_seconds", "value": 120},
        ],
        actor_id=admin.id,
        cfg=cfg_env,
    )
    eff_db = SettingsService.get_effective(db, cfg=cfg_env)
    assert eff_db.ocr_model == "db-model-v2"
    assert eff_db.ocr_timeout_seconds == 120
    items_db = {i["key"]: i for i in SettingsService.get_public_items(db, cfg=cfg_env)}
    assert items_db["ocr.model"]["source"] == "db"
    assert items_db["ocr.model"]["version"] == 1
    assert items_db["ocr.timeout_seconds"]["source"] == "db"


def test_ocr_prices_are_current_settings_only(db_session):
    db, admin = db_session
    cfg = _make_cfg(OCR_PRICE_INPUT_PER_MTOK=1.25, OCR_PRICE_OUTPUT_PER_MTOK=2.5)
    env = SettingsService.from_env_only(cfg)
    assert (env.ocr_price_input_per_mtok, env.ocr_price_output_per_mtok) == (1.25, 2.5)

    items = SettingsService.update_many(
        db,
        [
            {"key": "ocr.price_input_per_mtok", "value": 0},
            {"key": "ocr.price_output_per_mtok", "value": 10000},
        ],
        actor_id=admin.id,
        cfg=cfg,
    )
    eff = SettingsService.get_effective(db, cfg=cfg)
    assert (eff.ocr_price_input_per_mtok, eff.ocr_price_output_per_mtok) == (0, 10000)
    for key in ("ocr.price_input_per_mtok", "ocr.price_output_per_mtok"):
        item = next(i for i in items if i["key"] == key)
        assert item["group"] == "ocr"
        assert item["value_type"] == "float"
        assert item["constraints"] == {"min": 0, "max": 10000}
        assert SETTING_SPECS[key].default == 0.0
        assert key not in eff.to_snapshot_dict()
        for invalid in (-0.01, 10000.01, "NaN"):
            with pytest.raises(HTTPException) as exc:
                SettingsService.update_many(
                    db, [{"key": key, "value": invalid}], actor_id=admin.id, cfg=cfg
                )
            assert exc.value.status_code == 400
            with pytest.raises(ValidationError):
                _make_cfg(**{SETTING_SPECS[key].env_attr: invalid})


def test_ttl_cache_hit_expiry_and_invalidate_on_write(
    db_session: tuple[Session, User], monkeypatch: pytest.MonkeyPatch
):
    db, admin = db_session
    cfg = _make_cfg()

    now = [1000.0]
    monkeypatch.setattr(settings_mod.time, "monotonic", lambda: now[0])

    SettingsService.invalidate_cache()
    eff1 = SettingsService.get_effective(db, cfg=cfg)
    assert eff1.ocr_model == "gpt-4o-mini"

    # Mutate DB directly without going through SettingsService -> within 5s TTL should hit cache
    db.add(
        AppSetting(
            key="ocr.model",
            value_json='"direct-db-edit"',
            is_secret=False,
            version=1,
            updated_by=admin.id,
        )
    )
    db.commit()

    now[0] = 1004.9
    eff_cached = SettingsService.get_effective(db, cfg=cfg)
    assert eff_cached is eff1
    assert eff_cached.ocr_model == "gpt-4o-mini"

    # After 5s TTL expires -> reloads fresh value from DB
    now[0] = 1005.1
    eff_reloaded = SettingsService.get_effective(db, cfg=cfg)
    assert eff_reloaded is not eff1
    assert eff_reloaded.ocr_model == "direct-db-edit"

    # Writing through SettingsService.update_many immediately invalidates cache even within TTL
    now[0] = 1005.5
    SettingsService.update_many(
        db,
        [{"key": "ocr.model", "value": "via-service", "version": 1}],
        actor_id=admin.id,
        cfg=cfg,
    )
    eff_after_write = SettingsService.get_effective(db, cfg=cfg)
    assert eff_after_write.ocr_model == "via-service"


def test_fernet_encrypt_decrypt_and_mask_secret():
    # mask_secret cases: empty, None, short (<= 8), long (> 8)
    assert mask_secret(None) == ""
    assert mask_secret("") == ""
    assert mask_secret("short") == "***"
    assert mask_secret("12345678") == "***"
    assert mask_secret("sk-1234567890abcd") == "sk-***abcd"

    # Dev fallback key round-trip
    dev_cfg = _make_cfg(APP_ENV="development", APP_CONFIG_ENC_KEY="")
    secret = "sk-live-secret-token-987654"
    ct = encrypt_secret(secret, cfg=dev_cfg)
    assert secret not in ct
    assert decrypt_secret(ct, cfg=dev_cfg) == secret

    # Explicit Fernet key round-trip and wrong-key rejection
    fernet_key_1 = Fernet.generate_key().decode("ascii")
    fernet_key_2 = Fernet.generate_key().decode("ascii")
    prod_cfg_1 = _make_cfg(APP_ENV="production", APP_CONFIG_ENC_KEY=fernet_key_1)
    prod_cfg_2 = _make_cfg(APP_ENV="production", APP_CONFIG_ENC_KEY=fernet_key_2)

    ct_prod = encrypt_secret(secret, cfg=prod_cfg_1)
    assert decrypt_secret(ct_prod, cfg=prod_cfg_1) == secret
    with pytest.raises(RuntimeError, match="Failed to decrypt"):
        decrypt_secret(ct_prod, cfg=prod_cfg_2)

    # Non-development without APP_CONFIG_ENC_KEY must raise
    prod_no_key = _make_cfg(APP_ENV="production", APP_CONFIG_ENC_KEY="")
    with pytest.raises(RuntimeError, match="APP_CONFIG_ENC_KEY"):
        encrypt_secret(secret, cfg=prod_no_key)


def test_secret_blank_preserves_and_clear_deletes(db_session: tuple[Session, User]):
    db, admin = db_session
    cfg = _make_cfg(OCR_API_KEY="")

    # Store secret in DB
    items = SettingsService.update_many(
        db,
        [{"key": "ocr.api_key", "value": "sk-secret-value-9999"}],
        actor_id=admin.id,
        cfg=cfg,
    )
    api_key_item = next(i for i in items if i["key"] == "ocr.api_key")
    assert api_key_item["source"] == "db"
    assert api_key_item["has_value"] is True
    assert api_key_item["value"] == "sk-***9999"
    assert api_key_item["version"] == 1
    assert SettingsService.get_effective(db, cfg=cfg).ocr_api_key == "sk-secret-value-9999"

    # Blank update preserves existing secret and does not wipe it
    items = SettingsService.update_many(
        db,
        [{"key": "ocr.api_key", "value": "   ", "version": 1}],
        actor_id=admin.id,
        cfg=cfg,
    )
    api_key_item = next(i for i in items if i["key"] == "ocr.api_key")
    assert api_key_item["source"] == "db"
    assert api_key_item["has_value"] is True
    assert api_key_item["value"] == "sk-***9999"
    assert SettingsService.get_effective(db, cfg=cfg).ocr_api_key == "sk-secret-value-9999"

    # None value also preserves existing secret
    SettingsService.update_many(
        db,
        [{"key": "ocr.api_key", "value": None, "version": 1}],
        actor_id=admin.id,
        cfg=cfg,
    )
    assert SettingsService.get_effective(db, cfg=cfg).ocr_api_key == "sk-secret-value-9999"

    # clear=True removes the DB row
    items = SettingsService.update_many(
        db,
        [{"key": "ocr.api_key", "clear": True, "version": 1}],
        actor_id=admin.id,
        cfg=cfg,
    )
    api_key_item = next(i for i in items if i["key"] == "ocr.api_key")
    assert api_key_item["source"] == "default"
    assert api_key_item["has_value"] is False
    assert api_key_item["value"] == ""
    assert api_key_item["version"] == 0
    assert db.get(AppSetting, "ocr.api_key") is None
    assert SettingsService.get_effective(db, cfg=cfg).ocr_api_key == ""

    # Confirm plaintext secret never leaked into AuditLog
    logs = db.query(AuditLog).all()
    for log in logs:
        assert "sk-secret-value-9999" not in (log.diff_json or "")
        assert "sk-secret-value-9999" not in (log.summary or "")


def test_validation_bounds_choices_and_version_conflict(db_session: tuple[Session, User]):
    db, admin = db_session
    cfg = _make_cfg()

    # Unknown key -> 400
    with pytest.raises(HTTPException) as exc_info:
        SettingsService.update_many(
            db, [{"key": "unknown.key", "value": 1}], actor_id=admin.id, cfg=cfg
        )
    assert exc_info.value.status_code == 400

    # Invalid choice -> 400
    with pytest.raises(HTTPException) as exc_info:
        SettingsService.update_many(
            db, [{"key": "ocr.provider", "value": "tesseract"}], actor_id=admin.id, cfg=cfg
        )
    assert exc_info.value.status_code == 400

    with pytest.raises(HTTPException) as exc_info:
        SettingsService.update_many(
            db, [{"key": "export.default_format", "value": "pdf"}], actor_id=admin.id, cfg=cfg
        )
    assert exc_info.value.status_code == 400

    # Out-of-bounds int (min & max) -> 400
    with pytest.raises(HTTPException) as exc_info:
        SettingsService.update_many(
            db, [{"key": "ocr.timeout_seconds", "value": 4}], actor_id=admin.id, cfg=cfg
        )
    assert exc_info.value.status_code == 400

    with pytest.raises(HTTPException) as exc_info:
        SettingsService.update_many(
            db, [{"key": "ocr.timeout_seconds", "value": 301}], actor_id=admin.id, cfg=cfg
        )
    assert exc_info.value.status_code == 400

    # Out-of-bounds float (min & max) -> 400
    with pytest.raises(HTTPException) as exc_info:
        SettingsService.update_many(
            db,
            [{"key": "validation.ocr_low_confidence_threshold", "value": 1.5}],
            actor_id=admin.id,
            cfg=cfg,
        )
    assert exc_info.value.status_code == 400

    with pytest.raises(HTTPException) as exc_info:
        SettingsService.update_many(
            db,
            [{"key": "validation.workload_high_warning_threshold", "value": 0}],
            actor_id=admin.id,
            cfg=cfg,
        )
    assert exc_info.value.status_code == 400

    # Invalid bool -> 400
    with pytest.raises(HTTPException) as exc_info:
        SettingsService.update_many(
            db,
            [{"key": "reconcile.auto_verify_green", "value": "maybe"}],
            actor_id=admin.id,
            cfg=cfg,
        )
    assert exc_info.value.status_code == 400

    # Version mismatch -> 409
    SettingsService.update_many(
        db,
        [{"key": "ocr.timeout_seconds", "value": 45, "version": 0}],
        actor_id=admin.id,
        cfg=cfg,
    )
    with pytest.raises(HTTPException) as exc_info:
        SettingsService.update_many(
            db,
            [{"key": "ocr.timeout_seconds", "value": 50, "version": 0}],
            actor_id=admin.id,
            cfg=cfg,
        )
    assert exc_info.value.status_code == 409
