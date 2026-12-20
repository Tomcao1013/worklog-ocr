import logging
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.security import hash_password
from app.models import Employee, PieceRate, SpecVocabulary, User
from app.services.employee_import import load_employees_from_file

logger = logging.getLogger(__name__)

DEFAULT_USERS = [
    ("admin", "admin123", "系统管理员", "admin"),
    ("finance1", "finance123", "张敏-财务", "finance"),
    ("finance2", "finance123", "李强-财务", "finance"),
]

# Sample roster covering Sample 1 & Sample 2 3-digit codes.
# Sample 3 codes (71..155) are intentionally excluded to verify UNKNOWN_EMP_ID warning behavior.
DEFAULT_EMPLOYEES = [
    ("400", "员工400", "毛条车间"),
    ("401", "员工401", "毛条车间"),
    ("503", "员工503", "毛条车间"),
    ("504", "员工504", "毛条车间"),
    ("505", "员工505", "毛条车间"),
    ("506", "员工506", "毛条车间"),
    ("514", "员工514", "毛条车间"),
    ("516", "员工516", "毛条车间"),
    ("524", "员工524", "毛条车间"),
    ("526", "员工526", "毛条车间"),
    ("542", "员工542", "毛条车间"),
    ("545", "员工545", "毛条车间"),
]

DEFAULT_PIECE_RATES = [
    ("撕片", "main", Decimal("2.3000"), "", "样张0018537示例主加工价"),
    ("撕片", "chemao", Decimal("0.5700"), "", "样张0018537示例车毛价"),
    ("撕片", "chengmao", Decimal("0.0700"), "", "样张0018537示例称毛价"),
    ("半绒18克加车好1条鸵鸟毛", "main", Decimal("2.1200"), "", "样张0018730示例主加工价"),
    ("半绒18克加车好1条鸵鸟毛", "chemao", Decimal("0.6000"), "", "样张0018730示例车毛价"),
    ("半绒18克加车好1条鸵鸟毛", "chengmao", Decimal("0.0700"), "", "样张0018730示例称毛价"),
    ("55-60支 8-15cm 鸵鸟毛贴边胶带", "main", Decimal("2.5000"), "", "样张0017305示例主加工价"),
]

DEFAULT_VOCABULARIES = [
    # hint_term entries injected into L2 prompt
    ("hint_term", "product", "全绒", None, 100),
    ("hint_term", "product", "半绒", None, 100),
    ("hint_term", "product", "平板", None, 100),
    ("hint_term", "product", "撕片", None, 100),
    ("hint_term", "craft", "加车好N条鸵鸟毛", None, 100),
    ("hint_term", "craft", "加贴好N条鸵鸟毛", None, 100),
    ("hint_term", "craft", "加一层鸵鸟毛", None, 100),
    ("hint_term", "craft", "加葱", None, 100),
    ("hint_term", "craft", "针脚加密", None, 100),
    ("hint_term", "craft", "撕头尾毛", None, 100),
    ("hint_term", "craft", "净毛", None, 100),
    ("hint_term", "craft", "车3道", None, 100),
    # alias_rule entries used by L3 spec normalization
    ("alias_rule", "product", "52克/2码 净毛34克 车3道", "撕片", 120),
    ("alias_rule", "product", "半绒18克 加车好1条鸵鸟毛", "半绒18克加车好1条鸵鸟毛", 120),
    ("alias_rule", "product", "55-60支.*8-15cm.*鸵鸟毛贴边胶带", "55-60支 8-15cm 鸵鸟毛贴边胶带", 120),
]


def seed_default_users(db: Session) -> None:
    has_any_user = db.scalar(select(User.id).limit(1)) is not None
    if has_any_user and not settings.SEED_DEMO:
        return

    users = DEFAULT_USERS
    if settings.requires_production_security and not settings.SEED_DEMO:
        init_password = settings.INIT_ADMIN_PASSWORD.strip()

        if len(init_password) < 8:
            raise RuntimeError(
                "INIT_ADMIN_PASSWORD (min 8 chars) must be set to initialize admin user in production"
            )
        users = [("admin", init_password, "系统管理员", "admin")]

    created = False
    for username, password, display_name, role in users:
        existing = db.scalar(select(User).where(User.username == username))
        if existing is None:
            db.add(
                User(
                    username=username,
                    display_name=display_name,
                    password_hash=hash_password(password),
                    role=role,
                    is_active=True,
                )
            )
            created = True
    if created:
        db.commit()


def _load_seed_employees() -> list[tuple[str, str, str]]:
    db_path = settings.resolved_employee_db_path
    if db_path.is_file():
        try:
            parsed = load_employees_from_file(db_path)
            if parsed:
                return [(row.emp_code, row.name, row.workshop) for row in parsed]
        except (OSError, ValueError, KeyError) as exc:
            logger.warning("Failed to load employee DB from %s, falling back to defaults: %s", db_path, exc)

    return list(DEFAULT_EMPLOYEES)


def seed_default_master_data(db: Session) -> None:
    changed = False

    for emp_code, name, workshop in _load_seed_employees():
        existing = db.scalar(select(Employee).where(Employee.emp_code == emp_code))
        if existing is None:
            db.add(Employee(emp_code=emp_code, name=name, workshop=workshop, is_active=True))
            changed = True
        elif existing.name == f"员工{emp_code}" and (existing.name != name or existing.workshop != workshop):
            existing.name = name
            existing.workshop = workshop
            changed = True


    for product_key, process_type, unit_price, workshop, remark in DEFAULT_PIECE_RATES:
        existing = db.scalar(
            select(PieceRate).where(
                PieceRate.product_key == product_key,
                PieceRate.process_type == process_type,
                PieceRate.workshop == workshop,
            )
        )
        if existing is None:
            db.add(
                PieceRate(
                    product_key=product_key,
                    process_type=process_type,
                    unit_price=unit_price,
                    workshop=workshop,
                    remark=remark,
                    is_active=True,
                )
            )
            changed = True

    for vocab_type, category, raw_pattern, canonical_value, priority in DEFAULT_VOCABULARIES:
        existing = db.scalar(
            select(SpecVocabulary).where(
                SpecVocabulary.vocab_type == vocab_type,
                SpecVocabulary.raw_pattern == raw_pattern,
            )
        )
        if existing is None:
            db.add(
                SpecVocabulary(
                    vocab_type=vocab_type,
                    category=category,
                    raw_pattern=raw_pattern,
                    canonical_value=canonical_value,
                    priority=priority,
                    is_active=True,
                )
            )
            changed = True

    if changed:
        db.commit()
