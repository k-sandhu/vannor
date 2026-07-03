"""Shared test fixtures.

Points the gateway at a throwaway SQLite database (set BEFORE the app is
imported), resets the schema before every test, and provides a TestClient plus a
helper to act as different Keycloak users (for the maker-checker tests).
"""

import asyncio
import hashlib
import os
import pathlib
import tempfile

# Must be set before importing app.config / app.db (engine is built at import).
_WORKSPACE_ID = hashlib.sha1(
    str(pathlib.Path(__file__).resolve().parents[3]).encode("utf-8")
).hexdigest()[:10]
_DB_FILE = pathlib.Path(tempfile.gettempdir()) / f"aml_gateway_test_{_WORKSPACE_ID}.db"
# Default: throwaway SQLite. GATEWAY_TEST_DATABASE_URL points the suite at a real
# engine instead (the CI gateway-postgres job, issue #364) — prod runs Postgres,
# and SQLite alone can't catch asyncpg type coercion, native ILIKE folding,
# VARCHAR length enforcement, or IntegrityError-under-concurrency behavior.
# A dev .env DATABASE_URL is still ignored (tests must never touch a real DB).
os.environ["DATABASE_URL"] = (
    os.environ.get("GATEWAY_TEST_DATABASE_URL") or f"sqlite+aiosqlite:///{_DB_FILE.as_posix()}"
)
# Force NullPool for the whole suite (see app.db._make_engine): the harness runs
# each ASGI client / seed helper on a fresh event loop, and a pooled asyncpg
# connection from a dead loop raises "attached to a different loop" on Postgres.
os.environ["GATEWAY_DB_NULLPOOL"] = "1"
# Unit tests must be deterministic regardless of the developer's shell: never
# inherit a real LLM provider key (ADR 0012). Tests that need an "available"
# assistant monkeypatch settings.openrouter_api_key explicitly.
os.environ.pop("OPENROUTER_API_KEY", None)

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import create_async_engine

from app import storage as storage_mod
from app.auth import require_user
from app.config import settings
from app.db import Base, engine, upgrade_to_head
from app.main import app
from app.storage import StorageUnavailable


class MemoryStorage:
    """In-memory stand-in for ObjectStorage so tests never touch a real MinIO."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.fail = False  # flip to simulate an outage (→ 503 path)

    @property
    def available(self) -> bool:
        return not self.fail

    def reachable(self) -> bool:  # real-probe stand-in (issue #360): down when failing
        return not self.fail

    def ensure_buckets(self) -> None:  # best-effort, mirrors the real one
        return None

    def put_bytes(self, bucket: str, key: str, data: bytes, content_type: str = "") -> str:
        if self.fail:
            raise StorageUnavailable("memory storage down")
        self.objects[f"{bucket}/{key}"] = data
        return f"{bucket}/{key}"

    def get_bytes(self, bucket: str, key: str) -> bytes:
        if self.fail:
            raise StorageUnavailable("memory storage down")
        return self.objects[f"{bucket}/{key}"]


@pytest.fixture(autouse=True)
def reset_db():
    """Clean, isolated schema before each test — built by the real migration.

    We drop every model table *and* Alembic's ``alembic_version`` bookkeeping
    table, then run ``alembic upgrade head``. This exercises the actual migration
    on every test (not ``create_all``), so a broken migration fails the suite —
    and it leaves the version table stamped at head, so the app lifespan's
    ``run_migrations()`` is a no-op when the TestClient starts.
    """

    async def _drop():
        await engine.dispose()
        if settings.database_url.startswith("sqlite") and _DB_FILE.exists():
            _DB_FILE.unlink()
            return
        eng = create_async_engine(settings.database_url)
        async with eng.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)
            await conn.exec_driver_sql("DROP TABLE IF EXISTS alembic_version")
        await eng.dispose()

    asyncio.run(_drop())
    upgrade_to_head()  # env.py runs its own asyncio.run; safe here (no live loop)
    yield


@pytest.fixture(autouse=True)
def memory_storage():
    """Swap the object-storage singleton for an in-memory double (no live MinIO)."""
    mem = MemoryStorage()
    original = storage_mod._storage
    storage_mod._storage = mem
    yield mem
    storage_mod._storage = original


@pytest.fixture
def client(memory_storage):
    # Depends on memory_storage so the swap happens before the app lifespan
    # (which seeds the watchlist and ensures buckets) runs.
    with TestClient(app) as c:
        yield c


@pytest.fixture
def auth_as():
    """Override require_user; returns a setter to switch the acting user/roles.

    Defaults to an L1 analyst. Call e.g. auth_as("manager1", ("manager_l2",)).
    """

    def _set(username: str = "analyst1", roles=("analyst_l1",)) -> None:
        app.dependency_overrides[require_user] = lambda: {
            "preferred_username": username,
            "realm_access": {"roles": list(roles)},
        }

    _set()
    yield _set
    app.dependency_overrides.pop(require_user, None)
