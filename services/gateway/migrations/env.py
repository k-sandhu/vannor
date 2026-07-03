"""Alembic migration environment for the AML gateway.

Async-native: the gateway uses async drivers (``aiosqlite`` standalone/test,
``asyncpg`` in compose), so online migrations run through an async engine and
``connection.run_sync``. The database URL is taken from
``app.config.settings.database_url`` so there is a single source of truth — the
same value the app uses — and SQLite vs Postgres is selected purely by env var.

``render_as_batch`` is enabled on SQLite so future ``ALTER`` migrations work
despite SQLite's limited ALTER support (Alembic rewrites the table in a batch).
"""

from __future__ import annotations

import asyncio

from alembic import context
from sqlalchemy.ext.asyncio import async_engine_from_config
from sqlalchemy.pool import NullPool

# Import the app metadata and register every model on it. The app package is on
# sys.path both in the container (WORKDIR /app) and for local `alembic` runs
# (services/gateway as CWD), and `prepend_sys_path = .` in alembic.ini.
from app.config import settings  # noqa: E402
from app.db import Base  # noqa: E402
from app import models  # noqa: E402,F401  (register mappers on Base.metadata)

config = context.config
# Single source of truth for the URL — never read it from alembic.ini.
config.set_main_option("sqlalchemy.url", settings.database_url)

target_metadata = Base.metadata


def _is_sqlite() -> bool:
    return settings.database_url.startswith("sqlite")


def run_migrations_offline() -> None:
    """Emit SQL without a DBAPI connection (``alembic upgrade --sql``)."""
    context.configure(
        url=settings.database_url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        render_as_batch=_is_sqlite(),
        compare_type=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def _do_run_migrations(connection) -> None:
    context.configure(
        connection=connection,
        target_metadata=target_metadata,
        render_as_batch=_is_sqlite(),
        compare_type=True,
    )
    with context.begin_transaction():
        context.run_migrations()


async def run_migrations_online() -> None:
    """Run migrations against a live connection via an async engine."""
    connectable = async_engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=NullPool,
    )
    async with connectable.connect() as connection:
        await connection.run_sync(_do_run_migrations)
    await connectable.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    asyncio.run(run_migrations_online())
