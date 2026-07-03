"""Data-access for the managed local watchlist (Module B) + bulk CSV import.

Postgres is the source of truth; MinIO holds the raw uploaded files. Every
mutation writes an append-only ``WatchlistChange`` audit row. Pure CSV parsing
lives in ``watchlist_csv``; this module adds DB-aware dedup, persistence and the
mapping to API schemas.
"""

from __future__ import annotations

import json

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from . import watchlist_csv
from .config import settings
from .models import WatchlistChange, WatchlistEntry, WatchlistImport, new_id, now_ms
from .schemas import (
    ImportResult,
    ImportRowResult,
    WatchlistEntryCreate,
    WatchlistEntryOut,
    WatchlistEntryUpdate,
    WatchlistImportOut,
)
from .seed_data import WATCHLIST_SEED
from .storage import ObjectStorage


class WatchlistImportError(ValueError):
    """The uploaded file could not be parsed at all (bad header / encoding)."""


class WatchlistImportTooLarge(WatchlistImportError):
    """The uploaded file exceeds the configured row cap (endpoint → 413)."""


# Fields that may be explicitly cleared (set to NULL) via PATCH. Non-nullable
# fields (name, schema_, aliases, topics) ignore a stray null instead of wiping.
_NULLABLE_FIELDS = {
    "birth_date",
    "nationality",
    "notes",
    "id_number",
    "passport_number",
    "registration_number",
    "address",
}


# --- mapping -----------------------------------------------------------------


def to_entry_out(e: WatchlistEntry) -> WatchlistEntryOut:
    return WatchlistEntryOut(
        id=e.id,
        schema=e.schema_,
        name=e.name,
        aliases=list(e.aliases or []),
        birth_date=e.birth_date,
        nationality=e.nationality,
        id_number=e.id_number,
        passport_number=e.passport_number,
        registration_number=e.registration_number,
        address=e.address,
        topics=list(e.topics or []),
        notes=e.notes,
        status=e.status,
        source=e.source,
        created_ts=e.created_ts,
        created_by=e.created_by,
        updated_ts=e.updated_ts,
        updated_by=e.updated_by,
    )


def _audit(entry_id: str, actor: str, type_: str, detail: dict, batch_id: str | None = None) -> WatchlistChange:
    return WatchlistChange(
        id=new_id(),
        entry_id=entry_id,
        ts=now_ms(),
        actor=actor,
        type=type_,
        batch_id=batch_id,
        detail=detail,
    )


# --- seed --------------------------------------------------------------------


async def seed_if_empty(session: AsyncSession) -> int:
    """Populate the managed list from the static demo data if the table is empty.

    Idempotent: does nothing once entries exist. Returns the number seeded.
    """
    existing = await session.scalar(select(WatchlistEntry.id).limit(1))
    if existing:
        return 0
    now = now_ms()
    count = 0
    for item in WATCHLIST_SEED:
        entry = WatchlistEntry(
            id=item["id"],
            schema_=item.get("schema", "Person"),
            name=item["name"],
            aliases=list(item.get("aliases") or []),
            birth_date=item.get("birth_date"),
            nationality=item.get("nationality"),
            topics=list(item.get("topics") or []),
            notes=item.get("notes"),
            status="active",
            source="seed",
            created_ts=now,
            created_by="system",
            updated_ts=now,
            updated_by="system",
        )
        session.add(entry)
        session.add(_audit(entry.id, "system", "created", {"source": "seed"}))
        count += 1
    await session.commit()
    return count


# --- queries -----------------------------------------------------------------


async def get_entry(session: AsyncSession, entry_id: str) -> WatchlistEntry | None:
    return await session.get(WatchlistEntry, entry_id)


async def count_entries(session: AsyncSession, status: str | None = "active") -> int:
    """Count managed watchlist entries (default: active only).

    Used by the admin sanctions-status surface (issue #270). Active managed
    entries are the M2 "pending publication" set — they live in Postgres but
    are not yet in the yente screening index."""
    stmt = select(func.count(WatchlistEntry.id))
    if status and status != "all":
        stmt = stmt.where(WatchlistEntry.status == status)
    return int(await session.scalar(stmt) or 0)


async def list_entries(
    session: AsyncSession,
    status: str | None = "active",
    q: str | None = None,
    limit: int = 200,
    offset: int = 0,
) -> list[WatchlistEntry]:
    stmt = select(WatchlistEntry).order_by(WatchlistEntry.created_ts.desc())
    if status and status != "all":
        stmt = stmt.where(WatchlistEntry.status == status)
    if q:
        like = f"%{q.lower()}%"
        stmt = stmt.where(
            or_(
                WatchlistEntry.name.ilike(like),
                WatchlistEntry.id.ilike(like),
            )
        )
    stmt = stmt.limit(limit).offset(offset)
    return list((await session.scalars(stmt)).all())


# --- single-entry mutations --------------------------------------------------


async def create_entry(
    session: AsyncSession,
    data: WatchlistEntryCreate,
    actor: str,
    *,
    source: str = "manual",
    batch_id: str | None = None,
) -> WatchlistEntry:
    now = now_ms()
    entry = WatchlistEntry(
        id=data.id or new_id(),
        schema_=data.schema_,
        name=data.name,
        aliases=list(data.aliases or []),
        birth_date=data.birth_date,
        nationality=data.nationality,
        id_number=data.id_number,
        passport_number=data.passport_number,
        registration_number=data.registration_number,
        address=data.address,
        topics=list(data.topics or []),
        notes=data.notes,
        status="active",
        source=source,
        created_ts=now,
        created_by=actor,
        updated_ts=now,
        updated_by=actor,
    )
    session.add(entry)
    session.add(_audit(entry.id, actor, "created", {"name": entry.name}, batch_id))
    await session.commit()
    await session.refresh(entry)
    return entry


async def update_entry(
    session: AsyncSession, entry: WatchlistEntry, patch: WatchlistEntryUpdate, actor: str
) -> WatchlistEntry:
    changed: dict[str, list] = {}
    # exclude_unset distinguishes "field omitted" from "field explicitly null".
    # `schema_` is exposed as alias `schema`; model_dump(by_alias=False) gives schema_.
    fields = patch.model_dump(exclude_unset=True, by_alias=False)
    for attr, value in fields.items():
        # An explicit null clears a nullable field; for non-nullable fields a
        # stray null is ignored (you can't wipe name/schema/aliases/topics).
        if value is None and attr not in _NULLABLE_FIELDS:
            continue
        before = getattr(entry, attr)
        if before != value:
            changed[attr] = [before, value]
            setattr(entry, attr, value)
    if changed:
        entry.updated_ts = now_ms()
        entry.updated_by = actor
        session.add(_audit(entry.id, actor, "updated", {"changed": list(changed.keys())}))
        await session.commit()
        await session.refresh(entry)
    return entry


async def deactivate_entry(session: AsyncSession, entry: WatchlistEntry, actor: str) -> WatchlistEntry:
    if entry.status != "inactive":
        entry.status = "inactive"
        entry.updated_ts = now_ms()
        entry.updated_by = actor
        session.add(_audit(entry.id, actor, "deactivated", {}))
        await session.commit()
        await session.refresh(entry)
    return entry


# --- bulk CSV import ---------------------------------------------------------


async def import_csv(
    session: AsyncSession,
    storage: ObjectStorage,
    *,
    filename: str,
    data: bytes,
    actor: str,
    commit: bool,
) -> ImportResult:
    """Store the raw file, validate rows, optionally commit. See ADR 0005 / spec.

    Raises ``WatchlistImportError`` on an unparseable file (endpoint → 422) and
    ``StorageUnavailable`` if the raw file cannot be persisted (endpoint → 503).
    """
    batch_id = new_id()
    # Archive the raw upload BEFORE parsing (provenance even for rejected files).
    # The MinIO SDK is blocking, so run it off the event loop.
    file_key = await run_in_threadpool(
        storage.put_bytes,
        settings.minio_bucket_imports,
        f"{batch_id}/original.csv",
        data,
        "text/csv",
    )

    outcome = watchlist_csv.parse_csv(data)
    if outcome.header_error:
        # Provenance is kept (file stored) but the batch is unusable.
        raise WatchlistImportError(outcome.header_error)
    if outcome.total > settings.watchlist_import_max_rows:
        raise WatchlistImportTooLarge(
            f"too many rows: {outcome.total} (max {settings.watchlist_import_max_rows})"
        )

    # Dedup: by id against existing active entries + within the file.
    ids_in_file = [r.entry["id"] for r in outcome.valid if r.entry and r.entry.get("id")]
    existing_ids: set[str] = set()
    if ids_in_file:
        rows = await session.scalars(
            select(WatchlistEntry.id).where(WatchlistEntry.id.in_(ids_in_file))
        )
        existing_ids = set(rows.all())

    seen: set[str] = set()
    preview: list[ImportRowResult] = []
    duplicates = 0
    to_commit: list[tuple[ImportRowResult, dict]] = []

    for r in outcome.rows:
        if not r.ok or r.entry is None:
            preview.append(
                ImportRowResult(row=r.row, ok=False, errors=r.errors)
            )
            continue
        eid = r.entry.get("id")
        is_dup = bool(eid) and (eid in existing_ids or eid in seen)
        if eid:
            seen.add(eid)
        if is_dup:
            duplicates += 1
        item = ImportRowResult(
            row=r.row,
            name=r.entry["name"],
            schema=r.entry["schema"],
            ok=True,
            duplicate=is_dup,
        )
        preview.append(item)
        to_commit.append((item, r.entry))

    valid = len(to_commit)
    rejected = sum(1 for p in preview if not p.ok)

    if commit:
        for _item, entry in to_commit:
            eid = entry.get("id")
            existing = await session.get(WatchlistEntry, eid) if eid else None
            now = now_ms()
            if existing is not None:
                existing.schema_ = entry["schema"]
                existing.name = entry["name"]
                existing.aliases = entry["aliases"]
                existing.birth_date = entry["birth_date"]
                existing.nationality = entry["nationality"]
                existing.id_number = entry.get("id_number")
                existing.passport_number = entry.get("passport_number")
                existing.registration_number = entry.get("registration_number")
                existing.address = entry.get("address")
                existing.topics = entry["topics"]
                existing.notes = entry["notes"]
                existing.status = "active"
                existing.source = f"csv:{batch_id}"
                existing.updated_ts = now
                existing.updated_by = actor
                session.add(
                    _audit(existing.id, actor, "imported", {"action": "update"}, batch_id)
                )
            else:
                new_entry = WatchlistEntry(
                    id=eid or new_id(),
                    schema_=entry["schema"],
                    name=entry["name"],
                    aliases=entry["aliases"],
                    birth_date=entry["birth_date"],
                    nationality=entry["nationality"],
                    id_number=entry.get("id_number"),
                    passport_number=entry.get("passport_number"),
                    registration_number=entry.get("registration_number"),
                    address=entry.get("address"),
                    topics=entry["topics"],
                    notes=entry["notes"],
                    status="active",
                    source=f"csv:{batch_id}",
                    created_ts=now,
                    created_by=actor,
                    updated_ts=now,
                    updated_by=actor,
                )
                session.add(new_entry)
                session.add(
                    _audit(new_entry.id, actor, "imported", {"action": "insert"}, batch_id)
                )

    # Record the batch (committed flag tells dry-run from commit).
    session.add(
        WatchlistImport(
            id=batch_id,
            ts=now_ms(),
            actor=actor,
            filename=filename,
            file_key=file_key,
            committed=commit,
            total_rows=outcome.total,
            valid=valid,
            rejected=rejected,
            duplicates=duplicates,
        )
    )

    # Store a normalized result manifest alongside the raw file (best-effort).
    result = ImportResult(
        batch_id=batch_id,
        committed=commit,
        file_key=file_key,
        filename=filename,
        total_rows=outcome.total,
        valid=valid,
        rejected=rejected,
        duplicates=duplicates,
        preview=preview,
    )
    try:
        await run_in_threadpool(
            storage.put_bytes,
            settings.minio_bucket_imports,
            f"{batch_id}/result.json",
            json.dumps(result.model_dump(by_alias=True)).encode("utf-8"),
            "application/json",
        )
    except Exception:  # noqa: BLE001 — manifest is a nicety, never fail the import for it
        pass

    await session.commit()
    return result


async def list_imports(session: AsyncSession, limit: int = 100) -> list[WatchlistImportOut]:
    rows = (
        await session.scalars(
            select(WatchlistImport).order_by(WatchlistImport.ts.desc()).limit(limit)
        )
    ).all()
    return [
        WatchlistImportOut(
            id=r.id,
            ts=r.ts,
            actor=r.actor,
            filename=r.filename,
            file_key=r.file_key,
            committed=r.committed,
            total_rows=r.total_rows,
            valid=r.valid,
            rejected=r.rejected,
            duplicates=r.duplicates,
        )
        for r in rows
    ]
