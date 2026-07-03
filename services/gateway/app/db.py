"""Async SQLAlchemy engine/session for case-management persistence.

Single async engine for the process. SQLite (the standalone default) uses
``NullPool`` so connections aren't reused across event loops — important under
tests where each ASGI client may run on a fresh loop. Postgres (compose) uses
the default pool.

Schema is owned by **Alembic** (``migrations/``, see ADR 0006): the app applies
``alembic upgrade head`` on startup via :func:`run_migrations`. The same
migrations run against SQLite (standalone/test) and Postgres (compose) — the URL
is the only thing that differs.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import AsyncIterator
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import inspect as sa_inspect
from sqlalchemy import text
from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase
from sqlalchemy.pool import NullPool

from .config import settings

log = logging.getLogger("gateway.db")

# The baseline revision (first migration). Used to adopt Alembic on a database
# that predates it without re-running the baseline's CREATE TABLEs.
_BASELINE_REVISION = "0001_baseline"

# services/gateway — holds alembic.ini and migrations/. Resolved absolutely so
# migrations apply no matter the working directory (container WORKDIR=/app,
# local CWD=services/gateway, or pytest from anywhere).
_GATEWAY_DIR = Path(__file__).resolve().parent.parent


class Base(DeclarativeBase):
    """Declarative base for all ORM models."""


def _make_engine():
    kwargs: dict = {"echo": settings.db_echo}
    # NullPool avoids reusing a connection across event loops. SQLite always uses
    # it. Under the TEST suite (GATEWAY_DB_NULLPOOL=1, set by tests/conftest.py)
    # Postgres uses it too: asyncpg binds a connection to its creating loop, but
    # the test harness runs each ASGI client and each seed helper on a fresh loop
    # (via asyncio.run) — a pooled connection from a dead loop then raises
    # "attached to a different loop". Production Postgres keeps the default pool.
    if settings.database_url.startswith("sqlite") or os.environ.get("GATEWAY_DB_NULLPOOL") == "1":
        kwargs["poolclass"] = NullPool
    return create_async_engine(settings.database_url, **kwargs)


engine = _make_engine()
SessionLocal = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)


def alembic_config() -> Config:
    """Alembic Config wired to this package and the live ``DATABASE_URL``.

    Paths are absolute and the URL is taken from :data:`settings` so there is a
    single source of truth — exactly the value the app's engine uses.
    """
    cfg = Config(str(_GATEWAY_DIR / "alembic.ini"))
    cfg.set_main_option("script_location", str(_GATEWAY_DIR / "migrations"))
    cfg.set_main_option("sqlalchemy.url", settings.database_url)
    return cfg


def upgrade_to_head() -> None:
    """Synchronously apply all pending migrations (``alembic upgrade head``).

    Alembic's ``env.py`` runs the migration through its own async engine via
    ``asyncio.run``; call this only from a thread/sync context with no running
    event loop (see :func:`run_migrations` for the async wrapper).
    """
    command.upgrade(alembic_config(), "head")


def _has_legacy_schema(sync_conn) -> bool:
    """True if the DB predates Alembic: ORM tables exist but no ``alembic_version``.

    This is a database created by the old ``create_all`` (pre-ADR-0006). Running
    the baseline migration against it would fail (``CREATE TABLE`` on existing
    tables), so it must be *stamped* at the baseline instead.
    """
    names = set(sa_inspect(sync_conn).get_table_names())
    return "alembic_version" not in names and "cases" in names


async def _is_legacy_schema() -> bool:
    eng = create_async_engine(settings.database_url, poolclass=NullPool)
    try:
        async with eng.connect() as conn:
            return await conn.run_sync(_has_legacy_schema)
    finally:
        await eng.dispose()


def migrate_to_head() -> None:
    """Bring the schema to head, **adopting Alembic on a pre-Alembic database**.

    Three cases, all idempotent:
    - **Fresh DB** (no tables): ``upgrade head`` creates everything.
    - **Already migrated** (``alembic_version`` present): ``upgrade head`` is a no-op.
    - **Legacy ``create_all`` DB** (tables exist, no ``alembic_version``): stamp the
      baseline as already-applied, *then* upgrade — otherwise the baseline's
      CREATE TABLEs collide with the existing schema (DuplicateTable).

    Sync, and must run with **no active event loop** (Alembic's ``env.py`` drives
    its own async engine via ``asyncio.run``). :func:`run_migrations` wraps it in a
    worker thread for use from the async app lifespan.
    """
    cfg = alembic_config()
    # Inspect on its own short-lived loop, which closes before any command.* call
    # (whose env.py runs asyncio.run and must not be nested inside a live loop).
    if asyncio.run(_is_legacy_schema()):
        log.info("adopting Alembic on a pre-existing schema: stamping %s", _BASELINE_REVISION)
        command.stamp(cfg, _BASELINE_REVISION)
    command.upgrade(cfg, "head")


async def run_migrations() -> None:
    """Bring the schema up to head on startup (idempotent).

    Replaces the pilot's ``create_all`` stand-in (ADR 0004 → 0006). Runs in a
    worker thread so Alembic's ``asyncio.run`` gets a clean event loop and never
    collides with the app's running loop.
    """
    await asyncio.to_thread(migrate_to_head)


async def get_session() -> AsyncIterator[AsyncSession]:
    """FastAPI dependency yielding a request-scoped session."""
    async with SessionLocal() as session:
        yield session


def head_revision() -> str | None:
    """The migration revision the code ships (Alembic ``head``).

    Read from the on-disk migration scripts — no DB access — so it is the
    *expected* schema version. ``None`` if the script directory can't be read."""
    try:
        return ScriptDirectory.from_config(alembic_config()).get_current_head()
    except Exception:  # noqa: BLE001 — never let a health probe raise
        return None


async def current_revision() -> str | None:
    """The migration revision the **live database** is stamped at
    (``alembic_version.version_num``).

    ``None`` if the table is absent (a pre-Alembic / un-migrated DB). Used by the
    system-health check to detect schema drift (live behind code → "degraded")."""
    async with SessionLocal() as session:
        try:
            result = await session.execute(text("SELECT version_num FROM alembic_version"))
            return result.scalar_one_or_none()
        except Exception:  # noqa: BLE001 — missing table / DB down → unknown
            return None
