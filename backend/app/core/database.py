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
        "employees": [("is_sample", "BOOLEAN NOT NULL DEFAULT 0")],
        "piece_rates": [("is_sample", "BOOLEAN NOT NULL DEFAULT 0")],
        "submissions": [
            ("mobile_upload_epoch", "INTEGER NOT NULL DEFAULT 0"),
            ("version", "INTEGER NOT NULL DEFAULT 1"),
            ("export_stale", "BOOLEAN NOT NULL DEFAULT 0"),
        ],
        "audit_logs": [
            ("actor_name_snapshot", "VARCHAR(64)"),
        ],
        "work_records": [("ocr_evidence_json", "TEXT")],
        "submission_images": [
            ("ocr_evidence_json", "TEXT"),
            ("config_snapshot_json", "TEXT"),
            ("ocr_generation", "INTEGER NOT NULL DEFAULT 1"),
            ("ocr_started_at", "DATETIME"),
            ("ocr_original_amount", "NUMERIC(12, 2)"),
            ("image_rev", "INTEGER NOT NULL DEFAULT 1"),
        ],
    }

    with target_engine.begin() as conn:
        # SQLite's legacy transaction mode otherwise commits ALTER before the backfill.
        if not conn.connection.driver_connection.in_transaction:
            conn.exec_driver_sql("BEGIN")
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

                    if col_name != "is_sample" or "audit_logs" not in existing_tables:
                        continue
                    from app.core.seed import (
                        DEFAULT_EMPLOYEES,
                        DEFAULT_PIECE_RATES,
                        _load_seed_employees,
                    )

                    if table_name == "employees":
                        prefix = "master.employee"
                        match = "(emp_code, name, workshop) = (?, ?, ?)"
                        defaults = DEFAULT_EMPLOYEES
                    else:
                        prefix = "master.piece_rate"
                        match = (
                            "remark LIKE '%示例%' AND "
                            "(product_key, process_type, unit_price, workshop, remark) = (?, ?, ?, ?, ?)"
                        )
                        defaults = [
                            (product, process, str(price), workshop, remark)
                            for product, process, price, workshop, remark in DEFAULT_PIECE_RATES
                        ]
                    def seed_window(
                        timestamp: str,
                        *,
                        table_name: str = table_name,
                        prefix: str = prefix,
                    ) -> str:
                        seed_cutoff = "0"
                        if "app_settings" in existing_tables:
                            seed_cutoff = f"""julianday({table_name}.{timestamp}) <= (
                                SELECT julianday(updated_at) FROM app_settings
                                WHERE key = 'master_data_seeded_v1'
                            )"""
                        return f"""CASE
                                WHEN NOT EXISTS (SELECT 1 FROM audit_logs WHERE action = '{prefix}.import')
                                    THEN 1
                                WHEN EXISTS (SELECT 1 FROM audit_logs WHERE action = 'auth.login')
                                    THEN julianday({table_name}.{timestamp}) < (
                                        SELECT MIN(julianday(created_at)) FROM audit_logs WHERE action = 'auth.login'
                                    )
                                ELSE {seed_cutoff}
                            END"""

                    eligible = f"""{seed_window('updated_at')}
                            AND NOT EXISTS (
                                SELECT 1 FROM audit_logs
                                WHERE action IN ('{prefix}.create', '{prefix}.update', '{prefix}.disable')
                                AND resource_id = CAST({table_name}.id AS TEXT)
                            )"""
                    if table_name == "employees":
                        # A hard delete can leave an external roster indistinguishable from the defaults.
                        has_hard_delete = conn.exec_driver_sql(
                            "SELECT 1 FROM audit_logs WHERE action = 'master.employee.delete' LIMIT 1"
                        ).fetchone() is not None
                        if has_hard_delete:
                            continue
                        # Startup seeded either the entire external roster or the defaults, never both.
                        seeded_at_boot = f"""{seed_window('created_at')}
                            AND NOT EXISTS (
                                SELECT 1 FROM audit_logs WHERE action = 'master.employee.create'
                                AND resource_id = CAST(employees.id AS TEXT)
                            )"""
                        roster_rows = conn.exec_driver_sql(
                            f"SELECT emp_code, name, workshop, {eligible} FROM employees WHERE {seeded_at_boot}"
                        ).all()
                        # An edit can make an external roster look identical to the defaults.
                        if (
                            len(roster_rows) != len(DEFAULT_EMPLOYEES)
                            or not all(untouched for *_, untouched in roster_rows)
                            or {(code, name, workshop) for code, name, workshop, _ in roster_rows} != set(DEFAULT_EMPLOYEES)
                        ):
                            continue
                        external = set(_load_seed_employees() or [])
                        defaults = [row for row in DEFAULT_EMPLOYEES if row not in external]
                        if not defaults:
                            continue
                    conn.exec_driver_sql(
                        f"UPDATE {table_name} SET is_sample = 1 WHERE {match} AND {eligible}",
                        defaults,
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
