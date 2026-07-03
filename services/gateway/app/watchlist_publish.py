"""Publish the managed watchlist → a yente-shaped FtM snapshot (A5 / M2 bridge).

The managed list lives in Postgres (``watchlist_entries``) but yente screens a
*static file* (``infra/yente/local_blacklist.json``); edits aren't screenable
until "published" — the M2 split-brain gap deferred by
[ADR 0005](../../docs/architecture/decisions/0005-minio-object-storage-and-managed-watchlist.md).

This module is the bridge (issue #291):

* :func:`entries_to_ftm` — a **pure** mapping of active ``WatchlistEntry`` rows to
  line-delimited FollowTheMoney entities, matching the shape yente's
  ``demo_local_blacklist`` dataset expects (mirrors ``local_blacklist.json``).
* :func:`publish_watchlist` — writes that snapshot to MinIO (a versioned key under
  the ``watchlist-published`` bucket) and records an immutable ``AdminEvent`` so
  the publish state survives without a new table/column (migration-free, like the
  sanctions-refresh stamp).

**Honest reindex scope (issue #291):** yente 5.3.0 has no live HTTP reindex and
reads its static manifest file at start-up. So publishing snapshots the list and
records the version — the actual yente pickup happens on the next yente
reindex/restart (or a future ARQ-driven reindex, #26). Publishing does **not**
make entries instantly screenable; callers must say so.
"""

from __future__ import annotations

import json

from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from . import admin_repo, watchlist_repo
from .config import settings
from .models import WatchlistEntry, now_ms
from .storage import ObjectStorage

# The append-only audit action that carries the publish state. ``GET /status``
# reads the most recent one back (no separate stored value — the audit log is the
# source of truth, exactly like the sanctions-refresh stamp).
PUBLISH_ACTION = "watchlist_published"

# Maps an entry's ``schema_`` onto the FtM property holding a non-primary name.
# Both Person and Company use ``alias`` in the FtM model, so the alias list maps
# the same way; kept as a constant for clarity / future divergence.
_ALIAS_PROP = "alias"


def _ftm_properties(entry: WatchlistEntry) -> dict[str, list[str]]:
    """Build the FtM ``properties`` block for one entry.

    FtM properties are multi-valued (lists of strings). We emit only the
    properties present — empty/None fields are dropped so the snapshot mirrors
    the hand-written ``local_blacklist.json`` shape exactly. Identifier fields map
    onto yente's standard FtM vocabulary (``idNumber``/``passportNumber``/
    ``registrationNumber``/``address``) so they screen the same way the live
    ``/screen`` match query does."""
    props: dict[str, list[str]] = {"name": [entry.name]}

    aliases = [a for a in (entry.aliases or []) if a]
    if aliases:
        props[_ALIAS_PROP] = aliases

    if entry.birth_date:
        props["birthDate"] = [entry.birth_date]
    if entry.nationality:
        props["nationality"] = [entry.nationality]

    # Bank-grade identifiers (optional; mirror the FtM property names used by the
    # /screen match query and the watchlist CSV import).
    if entry.id_number:
        props["idNumber"] = [entry.id_number]
    if entry.passport_number:
        props["passportNumber"] = [entry.passport_number]
    if entry.registration_number:
        props["registrationNumber"] = [entry.registration_number]
    if entry.address:
        props["address"] = [entry.address]

    topics = [tp for tp in (entry.topics or []) if tp]
    if topics:
        props["topics"] = topics
    if entry.notes:
        props["notes"] = [entry.notes]

    return props


def entry_to_ftm(entry: WatchlistEntry) -> dict:
    """Map one ``WatchlistEntry`` to a yente FtM entity dict.

    The shape matches ``infra/yente/local_blacklist.json`` —
    ``{"id", "schema", "properties": {...}}`` — so a published snapshot is a
    drop-in replacement for the static file."""
    return {
        "id": entry.id,
        "schema": entry.schema_ or "Person",
        "properties": _ftm_properties(entry),
    }


def entries_to_ftm(entries: list[WatchlistEntry]) -> list[dict]:
    """Map active watchlist entries → FtM entity dicts (pure, order preserved)."""
    return [entry_to_ftm(e) for e in entries]


def serialize_ftm(entries: list[WatchlistEntry]) -> bytes:
    """Render entries to the line-delimited FtM JSON yente ingests (UTF-8 bytes).

    One entity per line (newline-terminated), ``ensure_ascii=False`` so non-Latin
    names survive — yente reads the file as UTF-8."""
    lines = [json.dumps(entry_to_ftm(e), ensure_ascii=False) for e in entries]
    text = "\n".join(lines)
    if text:
        text += "\n"
    return text.encode("utf-8")


def snapshot_key(version: int) -> str:
    """The versioned object key for a published snapshot inside the bucket.

    Versions are monotonic (epoch-ms), so keys sort chronologically and a
    ``latest.json`` alias is updated on every publish for a stable pointer."""
    return f"v{version}/local_blacklist.json"


async def publish_watchlist(
    session: AsyncSession,
    storage: ObjectStorage,
    *,
    actor: str,
) -> dict:
    """Snapshot the active managed list to MinIO + record the publish event.

    Returns a dict carrying the new ``version``, the storage ``key``/``latest_key``
    and the ``entry_count``. Raises ``StorageUnavailable`` if the snapshot can't be
    persisted (endpoint → 503) — a publish with no durable artifact is a no-op we
    must surface, not swallow.
    """
    entries = await watchlist_repo.list_entries(
        session, status="active", limit=settings.watchlist_publish_max_entries
    )
    payload = serialize_ftm(entries)
    version = now_ms()
    key = snapshot_key(version)

    # Persist the versioned snapshot first; the audit event is only written once
    # the artifact is durable (MinIO SDK is blocking → off the event loop).
    stored_key = await run_in_threadpool(
        storage.put_bytes,
        settings.minio_bucket_published,
        key,
        payload,
        "application/json",
    )
    # Update the stable "latest" pointer too (best-effort — the versioned key is
    # the source of truth; a failed alias must not fail the publish).
    latest_key = "latest.json"
    try:
        await run_in_threadpool(
            storage.put_bytes,
            settings.minio_bucket_published,
            latest_key,
            payload,
            "application/json",
        )
    except Exception:  # noqa: BLE001 — the alias is a nicety, never block publish
        latest_key = ""

    entry_count = len(entries)
    # Stamp the event with the same ``version`` so GET /status reads back exactly
    # the value the publish minted (event.ts == version == storage key prefix).
    await admin_repo.record_event(
        session,
        actor=actor,
        action=PUBLISH_ACTION,
        target_username="",
        target_id="watchlist",
        detail={
            "version": version,
            "key": stored_key,
            "entry_count": entry_count,
        },
        ts=version,
    )
    return {
        "version": version,
        "key": stored_key,
        "latest_key": latest_key,
        "entry_count": entry_count,
    }
