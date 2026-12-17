from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.security import hash_password
from app.models import User

DEFAULT_USERS = [
    ("admin", "admin123", "系统管理员", "admin"),
    ("finance1", "finance123", "张敏-财务", "finance"),
    ("finance2", "finance123", "李强-财务", "finance"),
]


def seed_default_users(db: Session) -> None:
    created = False
    for username, password, display_name, role in DEFAULT_USERS:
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
