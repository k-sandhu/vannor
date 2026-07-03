"""Alembic migration tests — the guard that keeps schema honest (ADR 0006).

These exercise the *real* migration on a throwaway SQLite database (separate from
the shared test DB), independent of the conftest schema reset:

* ``upgrade head`` builds every model table (plus Alembic's bookkeeping table);
* there is **no drift** between the ORM models and the committed migrations —
  i.e. nobody added/removed a model or column without writing a migration;
* ``downgrade base`` cleanly removes the model tables.

The drift check is the important one: it fails the suite the moment ``models.py``
and ``migrations/`` disagree on tables/columns, which is exactly the failure mode
``create_all`` used to hide.
"""

from __future__ import annotations

import asyncio
import hashlib
import pathlib
import tempfile

import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from sqlalchemy import inspect
from sqlalchemy.ext.asyncio import create_async_engine

from app import models  # noqa: F401  (register mappers on Base.metadata)
from app.config import settings
from app.db import Base, alembic_config, migrate_to_head, upgrade_to_head

# The tables the ORM owns (Alembic's own `alembic_version` is intentionally not here).
MODEL_TABLES = {
    "screening_runs",
    "cases",
    "case_events",
    "watchlist_entries",
    "watchlist_changes",
    "watchlist_imports",
    "customers",
    "customer_events",
    "customer_risk_ratings",
    "documents",
    "sar_reports",
    "ctr_reports",
    "ctr_events",
    "transactions",
    "alerts",
    "monitoring_rules",
    "monitoring_rule_changes",
    "assistant_conversations",
    "assistant_messages",
    "assistant_actions",
    "assistant_config",
}

# Diffs that mean a real structural mismatch between models and migrations.
# Type/index/constraint diffs are tolerated: SQLite's loose type reflection makes
# them noisy and they are not what this guard is protecting against.
_CRITICAL_OPS = {"add_table", "remove_table", "add_column", "remove_column"}
_WORKSPACE_ID = hashlib.sha1(
    str(pathlib.Path(__file__).resolve().parents[3]).encode("utf-8")
).hexdigest()[:10]


@pytest.fixture
def fresh_db(monkeypatch):
    """Point the app + Alembic at an empty throwaway SQLite file for this test."""
    path = pathlib.Path(tempfile.gettempdir()) / f"aml_migrations_test_{_WORKSPACE_ID}.db"
    path.unlink(missing_ok=True)
    url = f"sqlite+aiosqlite:///{path.as_posix()}"
    # alembic_config()/env.py both read settings.database_url, so patching it here
    # routes all migration work to this isolated database.
    monkeypatch.setattr(settings, "database_url", url)
    yield url
    path.unlink(missing_ok=True)


def _table_names(url: str) -> set[str]:
    async def _run() -> set[str]:
        eng = create_async_engine(url)
        try:
            async with eng.connect() as conn:
                return await conn.run_sync(lambda c: set(inspect(c).get_table_names()))
        finally:
            await eng.dispose()

    return asyncio.run(_run())


def test_upgrade_head_creates_every_table(fresh_db):
    upgrade_to_head()
    names = _table_names(fresh_db)
    assert MODEL_TABLES <= names, f"missing tables after upgrade: {MODEL_TABLES - names}"
    assert "alembic_version" in names  # Alembic stamped the revision


def test_no_drift_between_models_and_migrations(fresh_db):
    """`models.py` and `migrations/` must agree — no un-migrated schema change."""
    upgrade_to_head()

    def _compare(sync_conn) -> list:
        ctx = MigrationContext.configure(
            sync_conn, opts={"render_as_batch": True, "compare_type": False}
        )
        return compare_metadata(ctx, Base.metadata)

    async def _run() -> list:
        eng = create_async_engine(fresh_db)
        try:
            async with eng.connect() as conn:
                return await conn.run_sync(_compare)
        finally:
            await eng.dispose()

    raw = asyncio.run(_run())
    # compare_metadata groups per-table column diffs into nested lists — flatten one level.
    flat = [d for grp in raw for d in (grp if isinstance(grp, list) else [grp])]
    critical = [d for d in flat if d and d[0] in _CRITICAL_OPS]
    assert critical == [], f"models/migrations drift — write a migration: {critical}"


def test_downgrade_base_removes_model_tables(fresh_db):
    upgrade_to_head()
    command.downgrade(alembic_config(), "base")
    names = _table_names(fresh_db)
    assert MODEL_TABLES.isdisjoint(names), f"tables left after downgrade: {MODEL_TABLES & names}"


def test_adopts_legacy_create_all_database(fresh_db):
    """A DB created by the old create_all (tables, no alembic_version) must be
    adopted by stamping the baseline — not crash with DuplicateTable.

    This reproduces the live failure where a pre-Alembic Postgres volume already
    had the tables; migrate_to_head() must bring it under Alembic cleanly.
    """

    # Simulate a real pre-Alembic DB: only the baseline-era tables exist, with no
    # alembic_version stamp. (A legacy create_all volume predates later migrations,
    # so it holds the baseline schema, not today's full set.) Build it from the
    # baseline migration, then strip the version table so it looks un-stamped.
    command.upgrade(alembic_config(), "0001_baseline")

    async def _strip_version_stamp():
        eng = create_async_engine(fresh_db)
        async with eng.begin() as conn:
            await conn.exec_driver_sql("DROP TABLE alembic_version")
        await eng.dispose()

    asyncio.run(_strip_version_stamp())
    before = _table_names(fresh_db)
    assert "cases" in before and "alembic_version" not in before

    # Adopt Alembic — must NOT raise DuplicateTable: stamps the baseline for the
    # existing tables, then upgrades, applying newer migrations (e.g. 0002).
    migrate_to_head()

    after = _table_names(fresh_db)
    assert "alembic_version" in after, "baseline was not stamped"
    assert MODEL_TABLES <= after, "schema not fully migrated to head after adoption"

    # Idempotent: a second run is a clean no-op.
    migrate_to_head()
