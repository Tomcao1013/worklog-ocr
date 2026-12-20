from collections.abc import Generator
from typing import Any

from sqlalchemy import Engine, create_engine, event, text
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.core.config import settings


def _make_engine(database_url: str):
    is_sqlite = database_url.startswith("sqlite")
    connect_args = {"check_same_thread": False} if is_sqlite else {}
    eng = create_engine(database_url, connect_args=connect_args, future=True)

    if is_sqlite:
        @event.listens_for(eng, "connect")
        def _set_sqlite_pragma(dbapi_connection: Any, _connection_record: Any) -> None:
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA busy_timeout=5000")
            cursor.close()

    return eng


engine = _make_engine(settings.resolved_database_url)
SessionLocal = sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


def ensure_schema_columns(target_engine: Engine) -> None:
    """Idempotently add Phase 1/2 columns & constraints to existing SQLite databases."""
    if not str(target_engine.url).startswith("sqlite"):
        return

    additive_columns: dict[str, list[tuple[str, str]]] = {
        "users": [
            ("token_version", "INTEGER NOT NULL DEFAULT 0"),
            ("last_login_at", "DATETIME"),
        ],
        "submissions": [
            ("version", "INTEGER NOT NULL DEFAULT 1"),
        ],
        "submission_images": [
            ("config_snapshot_json", "TEXT"),
        ],
    }

    with target_engine.begin() as conn:
        existing_tables = {
            row[0]
            for row in conn.execute(
                text("SELECT name FROM sqlite_master WHERE type='table'")
            ).fetchall()
        }
        for table_name, cols in additive_columns.items():
            if table_name not in existing_tables:
                continue
            existing_cols = {
                row[1]
                for row in conn.execute(text(f"PRAGMA table_info({table_name})")).fetchall()
            }
            for col_name, col_ddl in cols:
                if col_name not in existing_cols:
                    conn.execute(
                        text(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_ddl}")
                    )

        # Deduplicate spec_vocabularies and ensure unique index on existing DBs
        if "spec_vocabularies" in existing_tables:
            conn.execute(
                text(
                    """
                    DELETE FROM spec_vocabularies
                    WHERE id NOT IN (
                        SELECT id FROM (
                            SELECT id,
                                   ROW_NUMBER() OVER (
                                       PARTITION BY vocab_type, raw_pattern
                                       ORDER BY priority DESC, id DESC
                                   ) AS rn
                            FROM spec_vocabularies
                        ) WHERE rn = 1
                    )
                    """
                )
            )
            conn.execute(
                text(
                    """
                    CREATE UNIQUE INDEX IF NOT EXISTS uq_spec_vocab_type_pattern
                    ON spec_vocabularies (vocab_type, raw_pattern)
                    """
                )
            )


def get_db() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
