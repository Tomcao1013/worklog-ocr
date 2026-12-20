import base64
import hashlib
import json
import math
import os
import time
from dataclasses import dataclass
from typing import Any, ClassVar, Literal

from cryptography.fernet import Fernet, InvalidToken
from fastapi import HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings, settings
from app.models import AppSetting
from app.services.audit import log_audit

SettingValueType = Literal["str", "int", "float", "bool", "secret"]


@dataclass(frozen=True)
class SettingSpec:
    key: str
    group: str
    label: str
    description: str
    value_type: SettingValueType
    env_attr: str
    default: Any
    is_secret: bool = False
    min_value: float | int | None = None
    max_value: float | int | None = None
    choices: tuple[str, ...] | None = None


SETTING_SPECS: dict[str, SettingSpec] = {
    s.key: s
    for s in [
        # OCR engine group
        SettingSpec(
            key="ocr.provider",
            group="ocr",
            label="服务商",
            description="识别服务类型",
            value_type="str",
            env_attr="OCR_PROVIDER",
            default="mock",
            choices=("mock", "vision_api"),
        ),
        SettingSpec(
            key="ocr.api_base_url",
            group="ocr",
            label="API Base URL",
            description="兼容 OpenAI 协议的接口地址",
            value_type="str",
            env_attr="OCR_API_BASE_URL",
            default="https://api.openai.com/v1",
        ),
        SettingSpec(
            key="ocr.api_key",
            group="ocr",
            label="API Key",
            description="留空保存则保留原密钥",
            value_type="secret",
            env_attr="OCR_API_KEY",
            default="",
            is_secret=True,
        ),
        SettingSpec(
            key="ocr.model",
            group="ocr",
            label="模型名称",
            description="模型 ID",
            value_type="str",
            env_attr="OCR_MODEL",
            default="gpt-4o-mini",
        ),
        SettingSpec(
            key="ocr.timeout_seconds",
            group="ocr",
            label="请求超时（秒）",
            description="单次请求超时，5–300 秒",
            value_type="int",
            env_attr="OCR_TIMEOUT_SECONDS",
            default=60,
            min_value=5,
            max_value=300,
        ),
        SettingSpec(
            key="ocr.structured_mode",
            group="ocr",
            label="结构化输出模式",
            description="结构化输出方式",
            value_type="str",
            env_attr="OCR_STRUCTURED_MODE",
            default="auto",
            choices=("auto", "json_schema", "json_object"),
        ),
        SettingSpec(
            key="ocr.max_retries",
            group="ocr",
            label="最大重试次数",
            description="解析失败时的重试次数，0–5",
            value_type="int",
            env_attr="OCR_MAX_RETRIES",
            default=1,
            min_value=0,
            max_value=5,
        ),
        SettingSpec(
            key="ocr.image_max_edge",
            group="ocr",
            label="图像最大边长（px）",
            description="识别前图片长边上限，800–4096",
            value_type="int",
            env_attr="OCR_IMAGE_MAX_EDGE",
            default=2560,
            min_value=800,
            max_value=4096,
        ),
        SettingSpec(
            key="ocr.default_unit",
            group="ocr",
            label="默认计量单位",
            description="未识别出单位时使用",
            value_type="str",
            env_attr="OCR_DEFAULT_UNIT",
            default="条",
        ),
        SettingSpec(
            key="ocr.price_input_per_mtok",
            group="ocr",
            label="输入单价（元/百万 token）",
            description="用于估算费用，0 表示未设置",
            value_type="float",
            env_attr="OCR_PRICE_INPUT_PER_MTOK",
            default=0.0,
            min_value=0,
            max_value=10000,
        ),
        SettingSpec(
            key="ocr.price_output_per_mtok",
            group="ocr",
            label="输出单价（元/百万 token）",
            description="用于估算费用，0 表示未设置",
            value_type="float",
            env_attr="OCR_PRICE_OUTPUT_PER_MTOK",
            default=0.0,
            min_value=0,
            max_value=10000,
        ),
        # Validation & reconcile group
        SettingSpec(
            key="validation.ocr_low_confidence_threshold",
            group="validation",
            label="低置信度阈值",
            description="低于此值标记为低置信，0–1",
            value_type="float",
            env_attr="OCR_LOW_CONFIDENCE_THRESHOLD",
            default=0.85,
            min_value=0.0,
            max_value=1.0,
        ),
        SettingSpec(
            key="validation.workload_high_warning_threshold",
            group="validation",
            label="高工作量提醒阈值",
            description="单张合计数量超过此值时提醒",
            value_type="float",
            env_attr="WORKLOAD_HIGH_WARNING_THRESHOLD",
            default=500.0,
            min_value=0.01,
            max_value=1_000_000.0,
        ),
        SettingSpec(
            key="reconcile.max_reasonable_price",
            group="validation",
            label="合理工价上限",
            description="单价超过此值视为异常（元）",
            value_type="float",
            env_attr="MAX_REASONABLE_PRICE",
            default=50.0,
            min_value=0.01,
            max_value=100_000.0,
        ),
        SettingSpec(
            key="reconcile.price_tolerance",
            group="validation",
            label="工价容差",
            description="与工价库比对的允许误差",
            value_type="float",
            env_attr="PRICE_TOLERANCE",
            default=0.01,
            min_value=0.0,
            max_value=10.0,
        ),
        SettingSpec(
            key="reconcile.qty_tolerance",
            group="validation",
            label="数量容差",
            description="日格与合计比对的允许误差",
            value_type="float",
            env_attr="QTY_TOLERANCE",
            default=0.01,
            min_value=0.0,
            max_value=10.0,
        ),
        SettingSpec(
            key="preprocess.low_res_short_edge",
            group="validation",
            label="低分辨率短边阈值（px）",
            description="短边低于此像素时提醒",
            value_type="int",
            env_attr="LOW_RES_SHORT_EDGE",
            default=900,
            min_value=200,
            max_value=4000,
        ),
        SettingSpec(
            key="reconcile.auto_verify_green",
            group="validation",
            label="无问题行自动标记已核对",
            description="无问题的行自动标记已核对",
            value_type="bool",
            env_attr="AUTO_VERIFY_GREEN",
            default=True,
        ),
        # Upload & export group
        SettingSpec(
            key="upload.max_image_bytes",
            group="upload_export",
            label="单图上传大小上限（字节）",
            description="单张图片大小上限",
            value_type="int",
            env_attr="MAX_IMAGE_BYTES",
            default=15 * 1024 * 1024,
            min_value=1024 * 1024,
            max_value=100 * 1024 * 1024,
        ),
        SettingSpec(
            key="export.default_format",
            group="upload_export",
            label="默认导出格式",
            description="默认导出格式",
            value_type="str",
            env_attr="EXPORT_DEFAULT_FORMAT",
            default="xlsx",
            choices=("xlsx", "csv"),
        ),
    ]
}

ENV_ONLY_SETTINGS: list[dict[str, str]] = [
    {"key": "APP_ENV", "label": "运行环境", "description": "通过环境变量设置（development / production）"},
    {"key": "DATABASE_URL", "label": "数据库连接", "description": "SQLite 文件路径，启动时加载"},
    {"key": "UPLOAD_DIR", "label": "上传存储目录", "description": "本地原图与缩略图存储根目录"},
    {"key": "SECRET_KEY", "label": "JWT 签名密钥", "description": "非开发环境必须配置强随机密钥"},
    {"key": "APP_CONFIG_ENC_KEY", "label": "配置加密主密钥", "description": "用于加密数据库中的 OCR API Key，独立于 SECRET_KEY"},
    {"key": "CORS_ORIGINS", "label": "允许跨域来源", "description": "逗号分隔的前端 Origin 白名单"},
]


@dataclass(frozen=True)
class EffectiveConfig:
    ocr_provider: str = "mock"
    ocr_api_base_url: str = "https://api.openai.com/v1"
    ocr_api_key: str = ""
    ocr_model: str = "gpt-4o-mini"
    ocr_timeout_seconds: int = 60
    ocr_structured_mode: str = "auto"
    ocr_max_retries: int = 1
    ocr_image_max_edge: int = 2560
    ocr_default_unit: str = "条"
    ocr_price_input_per_mtok: float = 0.0
    ocr_price_output_per_mtok: float = 0.0

    ocr_low_confidence_threshold: float = 0.85
    workload_high_warning_threshold: float = 500.0
    max_reasonable_price: float = 50.0
    price_tolerance: float = 0.01
    qty_tolerance: float = 0.01
    low_res_short_edge: int = 900
    auto_verify_green: bool = True

    upload_max_image_bytes: int = 15 * 1024 * 1024
    export_default_format: str = "xlsx"

    # Legacy uppercase aliases for smooth compatibility
    @property
    def OCR_PROVIDER(self) -> str:
        return self.ocr_provider

    @property
    def OCR_API_BASE_URL(self) -> str:
        return self.ocr_api_base_url

    @property
    def OCR_API_KEY(self) -> str:
        return self.ocr_api_key

    @property
    def OCR_MODEL(self) -> str:
        return self.ocr_model

    @property
    def OCR_TIMEOUT_SECONDS(self) -> int:
        return self.ocr_timeout_seconds

    @property
    def OCR_STRUCTURED_MODE(self) -> str:
        return self.ocr_structured_mode

    @property
    def OCR_MAX_RETRIES(self) -> int:
        return self.ocr_max_retries

    @property
    def OCR_IMAGE_MAX_EDGE(self) -> int:
        return self.ocr_image_max_edge

    @property
    def OCR_DEFAULT_UNIT(self) -> str:
        return self.ocr_default_unit

    @property
    def OCR_LOW_CONFIDENCE_THRESHOLD(self) -> float:
        return self.ocr_low_confidence_threshold

    @property
    def WORKLOAD_HIGH_WARNING_THRESHOLD(self) -> float:
        return self.workload_high_warning_threshold

    def to_snapshot_dict(self) -> dict[str, Any]:
        """Return non-secret effective configuration for persistence on SubmissionImage."""
        return {
            "ocr.provider": self.ocr_provider,
            "ocr.api_base_url": self.ocr_api_base_url,
            "ocr.model": self.ocr_model,
            "ocr.timeout_seconds": self.ocr_timeout_seconds,
            "ocr.structured_mode": self.ocr_structured_mode,
            "ocr.max_retries": self.ocr_max_retries,
            "ocr.image_max_edge": self.ocr_image_max_edge,
            "ocr.default_unit": self.ocr_default_unit,
            "validation.ocr_low_confidence_threshold": self.ocr_low_confidence_threshold,
            "validation.workload_high_warning_threshold": self.workload_high_warning_threshold,
            "reconcile.max_reasonable_price": self.max_reasonable_price,
            "reconcile.price_tolerance": self.price_tolerance,
            "reconcile.qty_tolerance": self.qty_tolerance,
            "preprocess.low_res_short_edge": self.low_res_short_edge,
            "reconcile.auto_verify_green": self.auto_verify_green,
            "upload.max_image_bytes": self.upload_max_image_bytes,
            "export.default_format": self.export_default_format,
        }


def mask_secret(value: str | None) -> str:
    if not value:
        return ""
    s = str(value)
    if len(s) <= 8:
        return "***"
    return f"{s[:3]}***{s[-4:]}"


def _get_fernet(cfg: Settings = settings) -> Fernet:
    raw_key = (cfg.APP_CONFIG_ENC_KEY or "").strip()
    if raw_key:
        try:
            return Fernet(raw_key.encode("utf-8"))
        except Exception as exc:
            raise RuntimeError("APP_CONFIG_ENC_KEY must be a valid 32-byte url-safe base64 Fernet key") from exc
    if cfg.APP_ENV.strip().lower() == "development":
        derived = base64.urlsafe_b64encode(
            hashlib.sha256(b"worklog-ocr-dev-config-enc-key-v1").digest()
        )
        return Fernet(derived)
    raise RuntimeError("APP_CONFIG_ENC_KEY must be set when APP_ENV != 'development'")


def encrypt_secret(plaintext: str, cfg: Settings = settings) -> str:
    return _get_fernet(cfg).encrypt(plaintext.encode("utf-8")).decode("utf-8")


def decrypt_secret(ciphertext: str, cfg: Settings = settings) -> str:
    try:
        return _get_fernet(cfg).decrypt(ciphertext.encode("utf-8")).decode("utf-8")
    except InvalidToken as exc:
        raise RuntimeError("Failed to decrypt stored secret; check APP_CONFIG_ENC_KEY") from exc


def _coerce_and_validate(spec: SettingSpec, raw_value: Any) -> Any:
    if spec.value_type in ("str", "secret"):
        val = "" if raw_value is None else str(raw_value).strip()
        if spec.choices and val not in spec.choices:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"{spec.key} 必须为以下值之一: {', '.join(spec.choices)}",
            )
        return val
    if spec.value_type == "bool":
        if isinstance(raw_value, bool):
            return raw_value
        if isinstance(raw_value, str):
            low = raw_value.strip().lower()
            if low in ("true", "1", "yes", "on"):
                return True
            if low in ("false", "0", "no", "off"):
                return False
        if isinstance(raw_value, (int, float)) and raw_value in (0, 1):
            return bool(raw_value)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{spec.key} 必须为布尔值",
        )
    if spec.value_type == "int":
        if isinstance(raw_value, bool):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"{spec.key} 必须为整数")
        try:
            val = int(raw_value)
        except (TypeError, ValueError) as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"{spec.key} 必须为整数",
            ) from exc
        if spec.min_value is not None and val < spec.min_value:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"{spec.key} 不能小于 {spec.min_value}",
            )
        if spec.max_value is not None and val > spec.max_value:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"{spec.key} 不能大于 {spec.max_value}",
            )
        return val
    if spec.value_type == "float":
        if isinstance(raw_value, bool):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"{spec.key} 必须为数值")
        try:
            val = float(raw_value)
            if not math.isfinite(val):
                raise ValueError
        except (TypeError, ValueError, OverflowError) as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"{spec.key} 必须为数值",
            ) from exc
        if spec.min_value is not None and val < spec.min_value:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"{spec.key} 不能小于 {spec.min_value}",
            )
        if spec.max_value is not None and val > spec.max_value:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"{spec.key} 不能大于 {spec.max_value}",
            )
        return val
    return raw_value


def _env_override_present(spec: SettingSpec, cfg: Settings = settings) -> bool:
    if spec.env_attr in os.environ:
        return True
    env_val = getattr(cfg, spec.env_attr)
    return env_val != spec.default


class SettingsService:
    TTL_SECONDS: float = 5.0
    _cache: ClassVar[dict[int, tuple[float, EffectiveConfig]]] = {}

    @classmethod
    def invalidate_cache(cls) -> None:
        cls._cache.clear()
        from app.services.ocr import vision_api

        clear_fn = getattr(vision_api, "clear_structured_mode_cache", None)
        if callable(clear_fn):
            clear_fn()

    @classmethod
    def _bind_key(cls, db: Session | None) -> int:
        if db is None:
            return 0
        bind = db.get_bind()
        return id(bind) if bind is not None else 0

    @classmethod
    def from_env_only(cls, cfg: Settings = settings) -> EffectiveConfig:
        return EffectiveConfig(
            ocr_provider=cfg.OCR_PROVIDER,
            ocr_api_base_url=cfg.OCR_API_BASE_URL,
            ocr_api_key=cfg.OCR_API_KEY,
            ocr_model=cfg.OCR_MODEL,
            ocr_timeout_seconds=cfg.OCR_TIMEOUT_SECONDS,
            ocr_structured_mode=cfg.OCR_STRUCTURED_MODE,
            ocr_max_retries=cfg.OCR_MAX_RETRIES,
            ocr_image_max_edge=cfg.OCR_IMAGE_MAX_EDGE,
            ocr_default_unit=cfg.OCR_DEFAULT_UNIT,
            ocr_price_input_per_mtok=cfg.OCR_PRICE_INPUT_PER_MTOK,
            ocr_price_output_per_mtok=cfg.OCR_PRICE_OUTPUT_PER_MTOK,
            ocr_low_confidence_threshold=cfg.OCR_LOW_CONFIDENCE_THRESHOLD,
            workload_high_warning_threshold=cfg.WORKLOAD_HIGH_WARNING_THRESHOLD,
            max_reasonable_price=cfg.MAX_REASONABLE_PRICE,
            price_tolerance=cfg.PRICE_TOLERANCE,
            qty_tolerance=cfg.QTY_TOLERANCE,
            low_res_short_edge=cfg.LOW_RES_SHORT_EDGE,
            auto_verify_green=cfg.AUTO_VERIFY_GREEN,
            upload_max_image_bytes=cfg.MAX_IMAGE_BYTES,
            export_default_format=cfg.EXPORT_DEFAULT_FORMAT,
        )

    @classmethod
    def _resolve_value_and_source(
        cls,
        spec: SettingSpec,
        db_row: AppSetting | None,
        cfg: Settings = settings,
    ) -> tuple[Any, Literal["db", "env", "default"]]:
        if db_row is not None:
            if spec.is_secret:
                if db_row.encrypted_value:
                    return decrypt_secret(db_row.encrypted_value, cfg), "db"
            elif db_row.value_json is not None:
                return json.loads(db_row.value_json), "db"

        env_val = getattr(cfg, spec.env_attr, spec.default)
        if _env_override_present(spec, cfg):
            return env_val, "env"
        return spec.default, "default"

    @classmethod
    def get_effective(cls, db: Session | None = None, cfg: Settings = settings) -> EffectiveConfig:
        if db is None:
            return cls.from_env_only(cfg)

        bkey = cls._bind_key(db)
        now = time.monotonic()
        cached = cls._cache.get(bkey)
        if cached is not None and (now - cached[0]) < cls.TTL_SECONDS:
            return cached[1]

        rows = {row.key: row for row in db.scalars(select(AppSetting)).all()}
        resolved: dict[str, Any] = {}
        for key, spec in SETTING_SPECS.items():
            val, _ = cls._resolve_value_and_source(spec, rows.get(key), cfg)
            resolved[key] = val

        eff = EffectiveConfig(
            ocr_provider=str(resolved["ocr.provider"]),
            ocr_api_base_url=str(resolved["ocr.api_base_url"]),
            ocr_api_key=str(resolved["ocr.api_key"] or ""),
            ocr_model=str(resolved["ocr.model"]),
            ocr_timeout_seconds=int(resolved["ocr.timeout_seconds"]),
            ocr_structured_mode=str(resolved["ocr.structured_mode"]),
            ocr_max_retries=int(resolved["ocr.max_retries"]),
            ocr_image_max_edge=int(resolved["ocr.image_max_edge"]),
            ocr_default_unit=str(resolved["ocr.default_unit"]),
            ocr_price_input_per_mtok=float(resolved["ocr.price_input_per_mtok"]),
            ocr_price_output_per_mtok=float(resolved["ocr.price_output_per_mtok"]),
            ocr_low_confidence_threshold=float(resolved["validation.ocr_low_confidence_threshold"]),
            workload_high_warning_threshold=float(resolved["validation.workload_high_warning_threshold"]),
            max_reasonable_price=float(resolved["reconcile.max_reasonable_price"]),
            price_tolerance=float(resolved["reconcile.price_tolerance"]),
            qty_tolerance=float(resolved["reconcile.qty_tolerance"]),
            low_res_short_edge=int(resolved["preprocess.low_res_short_edge"]),
            auto_verify_green=bool(resolved["reconcile.auto_verify_green"]),
            upload_max_image_bytes=int(resolved["upload.max_image_bytes"]),
            export_default_format=str(resolved["export.default_format"]),
        )
        cls._cache[bkey] = (now, eff)
        return eff

    @classmethod
    def get_public_items(cls, db: Session, cfg: Settings = settings) -> list[dict[str, Any]]:
        rows = {row.key: row for row in db.scalars(select(AppSetting)).all()}
        items: list[dict[str, Any]] = []
        for spec in SETTING_SPECS.values():
            row = rows.get(spec.key)
            val, source = cls._resolve_value_and_source(spec, row, cfg)
            has_value = bool(val) if spec.is_secret else (val is not None)
            public_val = mask_secret(val) if spec.is_secret else val
            constraints: dict[str, Any] = {}
            if spec.min_value is not None:
                constraints["min"] = spec.min_value
            if spec.max_value is not None:
                constraints["max"] = spec.max_value
            if spec.choices is not None:
                constraints["choices"] = list(spec.choices)
            items.append(
                {
                    "key": spec.key,
                    "group": spec.group,
                    "label": spec.label,
                    "description": spec.description,
                    "value_type": spec.value_type,
                    "value": public_val,
                    "source": source,
                    "is_secret": spec.is_secret,
                    "has_value": has_value,
                    "version": row.version if row else 0,
                    "updated_at": row.updated_at if row else None,
                    "constraints": constraints,
                }
            )
        return items

    @classmethod
    def update_many(
        cls,
        db: Session,
        updates: list[dict[str, Any]],
        *,
        actor_id: int,
        request: Request | None = None,
        cfg: Settings = settings,
    ) -> list[dict[str, Any]]:
        changed_diff: dict[str, Any] = {}
        for item in updates:
            key = item["key"]
            if key not in SETTING_SPECS:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"未知配置项: {key}",
                )
            spec = SETTING_SPECS[key]
            existing = db.get(AppSetting, key)
            expected_version = item.get("version")
            if expected_version is not None:
                current_version = existing.version if existing else 0
                if int(expected_version) != current_version:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail=f"配置项 {key} 已被其他管理员修改，请刷新后重试",
                    )

            clear = bool(item.get("clear", False))
            raw_val = item.get("value")

            if spec.is_secret:
                if clear:
                    if existing is not None:
                        db.delete(existing)
                    changed_diff[key] = {"action": "cleared"}
                    continue
                if raw_val is None or str(raw_val).strip() == "":
                    # Blank secret preserves existing DB/env value
                    continue
                secret_str = _coerce_and_validate(spec, raw_val)
                enc = encrypt_secret(secret_str, cfg)
                if existing is None:
                    db.add(
                        AppSetting(
                            key=key,
                            value_json=None,
                            is_secret=True,
                            encrypted_value=enc,
                            version=1,
                            updated_by=actor_id,
                        )
                    )
                else:
                    existing.encrypted_value = enc
                    existing.value_json = None
                    existing.is_secret = True
                    existing.version += 1
                    existing.updated_by = actor_id
                changed_diff[key] = {"action": "updated", "masked": mask_secret(secret_str)}
            else:
                if clear:
                    if existing is not None:
                        db.delete(existing)
                    changed_diff[key] = {"action": "reset_to_default"}
                    continue
                old_val, _ = cls._resolve_value_and_source(spec, existing, cfg)
                coerced = _coerce_and_validate(spec, raw_val)
                serialized = json.dumps(coerced, ensure_ascii=False)
                if existing is None:
                    db.add(
                        AppSetting(
                            key=key,
                            value_json=serialized,
                            is_secret=False,
                            encrypted_value=None,
                            version=1,
                            updated_by=actor_id,
                        )
                    )
                else:
                    existing.value_json = serialized
                    existing.encrypted_value = None
                    existing.is_secret = False
                    existing.version += 1
                    existing.updated_by = actor_id
                if old_val != coerced:
                    changed_diff[key] = {"from": old_val, "to": coerced}

        if changed_diff:
            log_audit(
                db,
                actor_id=actor_id,
                action="settings.update",
                resource_type="app_setting",
                resource_id=",".join(sorted(changed_diff.keys()))[:64],
                summary=f"更新系统配置: {', '.join(sorted(changed_diff.keys()))}",
                diff=changed_diff,
                request=request,
            )

        db.commit()
        cls.invalidate_cache()
        return cls.get_public_items(db, cfg)
