"""Admin: sanctions data-source sync status (issue #270, audit §5.1).

Read-only visibility into the OpenSanctions / sanctions data the platform
screens against. yente exposes dataset metadata at ``GET /catalog`` (datasets,
entity counts, last export); the gateway only ever called ``/match`` and
``/healthz`` before this. This router composes that catalog metadata with the
active dataset, the yente index status, and the managed-watchlist publication
gap into a single admin status payload. (UI + a Refresh action are A2.)

Admin-only (ADR 0008 role floor): analyst/manager/auditor and the ``ingest``
service account all get 403; only ``admin`` reaches it. A yente that cannot be
reached maps to 503 with an actionable message, never a 500.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from .. import admin_repo, watchlist_publish, watchlist_repo, yente_client
from ..auth import require_role
from ..config import settings
from ..db import get_session
from ..schemas import (
    DatasetMetaOut,
    SanctionsRefreshOut,
    SanctionsStatusOut,
    WatchlistPublishOut,
)
from ..storage import ObjectStorage, StorageUnavailable, get_storage

router = APIRouter(prefix="/admin/sanctions", tags=["admin"])

_admin_only = require_role("admin")

# The datasets the manifest defines (infra/yente/manifest.yml) — surfaced in a
# stable order even when yente has not indexed one yet.
_DATASETS = ("default", "demo_local_blacklist", "all")

# The audit action recorded by POST /refresh and read back by GET /status. yente
# 5.3.0 has no HTTP reindex endpoint — a real reindex happens on container
# restart / auto-reindex — so a refresh records the *request* and the status
# endpoint reflects it from this append-only event (issue #271).
_REFRESH_ACTION = "sanctions_refresh_requested"

# The audit action carrying the managed-watchlist publish state (issue #291).
_PUBLISH_ACTION = watchlist_publish.PUBLISH_ACTION


def _dataset_meta(name: str, catalog: dict[str, dict]) -> DatasetMetaOut:
    """Project one catalog entry into the API model; unknown/not-yet-indexed
    datasets still appear (with empty metadata) so the admin sees the gap."""
    meta = catalog.get(name) or {}
    return DatasetMetaOut(
        name=name,
        title=meta.get("title") or name,
        entity_count=meta.get("entity_count"),
        last_export=meta.get("last_export"),
        source_url=meta.get("source_url"),
        composed_of=list(meta.get("composed_of") or []),
    )


def _yente_version(payload: dict) -> str | None:
    """Best-effort yente/catalog version — the catalog reports it under a couple
    of keys depending on the version; fall back to None."""
    for key in ("yente_version", "version", "app_version"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


@router.get("/status", response_model=SanctionsStatusOut)
async def sanctions_status(
    request: Request,
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
) -> SanctionsStatusOut:
    """Admin-only sanctions data-source status.

    Composes per-dataset metadata (``default`` / ``demo_local_blacklist`` /
    ``all``) from yente's catalog with the active dataset, the index status, and
    the managed-watchlist publication gap. yente unreachable → 503 (actionable),
    never a 500."""
    http = request.app.state.http
    try:
        payload = await yente_client.get_catalog(http)
    except yente_client.YenteUnavailable as e:
        # 502/503 from the client → a 503 the admin UI can act on. Both mean
        # "the sanctions source is unreachable; status is unavailable".
        raise HTTPException(
            status_code=503,
            detail=(
                f"sanctions data source (yente) is unreachable — {e}. "
                "Check the yente service / Elasticsearch index and retry."
            ),
        ) from e

    catalog = yente_client.parse_catalog(payload)
    datasets = [_dataset_meta(name, catalog) for name in _DATASETS]
    index_status = await yente_client.get_index_status(http)

    # Managed local-watchlist rows live in Postgres but are not yet pushed into
    # the yente index (M2 deferred) — surface the whole active set as "pending
    # publication" so the gap is visible (audit 3.1 / BROKEN_FLOWS BF-2026-18).
    managed_count = await watchlist_repo.count_entries(session, status="active")

    # The last refresh *request* (issue #271). The audit log is the source of
    # truth — no separate stored value — so the most recent matching AdminEvent
    # carries the stamp the UI shows. None until an admin has requested one.
    last_refresh = await admin_repo.latest_event(session, action=_REFRESH_ACTION)

    # The last managed-watchlist *publish* (issue #291). Same pattern: the most
    # recent ``watchlist_published`` AdminEvent carries the version/key/count, so
    # the publish state survives without a new table (migration-free).
    last_publish = await admin_repo.latest_event(session, action=_PUBLISH_ACTION)
    published_detail = (last_publish.detail or {}) if last_publish else {}
    published_version = published_detail.get("version")
    published_entry_count = published_detail.get("entry_count")

    # Pending-publish gap: active managed entries vs. what the last snapshot held.
    # No publish yet → the whole active set is pending. We never report negative
    # (a smaller active set than the snapshot still means there's a change to push).
    if last_publish is None:
        pending_publish = managed_count
    else:
        pending_publish = abs(managed_count - int(published_entry_count or 0))

    return SanctionsStatusOut(
        datasets=datasets,
        active_dataset=settings.yente_dataset,
        index_status=index_status,
        yente_version=_yente_version(payload),
        managed_watchlist_count=managed_count,
        managed_watchlist_pending_publish=managed_count,
        last_refresh_requested_ts=last_refresh.ts if last_refresh else None,
        last_refresh_requested_by=last_refresh.actor if last_refresh else None,
        last_published_ts=last_publish.ts if last_publish else None,
        last_published_by=last_publish.actor if last_publish else None,
        last_published_version=published_version,
        published_entry_count=published_entry_count,
        pending_publish=pending_publish,
    )


@router.post("/refresh", response_model=SanctionsRefreshOut, status_code=202)
async def request_sanctions_refresh(
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
) -> SanctionsRefreshOut:
    """Request a sanctions-data refresh (admin-only).

    **Honest v1 scope (issue #271):** yente 5.3.0 has **no HTTP reindex
    endpoint** — a full reindex of the OpenSanctions data happens only on the
    yente container start (``YENTE_AUTO_REINDEX=true``). So this route does not
    pull data live; it records an immutable ``AdminEvent`` (``action=
    sanctions_refresh_requested``) and returns ``202`` with a clear status. The
    stamp it writes is surfaced by ``GET /status`` so the UI can reflect the
    request. The real reindex trigger (ARQ worker / sidecar / Docker-API) is
    deferred to A5/M2.

    Managed-watchlist edits are a separate gap: they require *publication* into
    the index (also M2), which a sanctions refresh does not perform.
    """
    actor = user.get("preferred_username") or ""
    event = await admin_repo.record_event(
        session,
        actor=actor,
        action=_REFRESH_ACTION,
        target_username="",
        target_id="sanctions",
        detail={"active_dataset": settings.yente_dataset},
    )
    # Echo the persisted event's own timestamp so the 202 stamp matches exactly
    # what GET /status will read back (no separate now_ms() race).
    return SanctionsRefreshOut(
        status="requested",
        message=(
            "Refresh requested. OpenSanctions data is reindexed when the yente "
            "service restarts (or on its scheduled auto-reindex); there is no "
            "live re-pull. Managed-watchlist changes require publication."
        ),
        requested_ts=event.ts,
        requested_by=actor,
    )


@router.post("/publish", response_model=WatchlistPublishOut)
async def publish_watchlist(
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
    storage: ObjectStorage = Depends(get_storage),
) -> WatchlistPublishOut:
    """Publish the managed local watchlist as a yente FtM snapshot (admin-only).

    The M2 split-brain bridge (issue #291, ADR 0005): the managed list lives in
    Postgres but yente screens a static file. This snapshots the **active**
    managed entries as line-delimited FollowTheMoney entities (the
    ``demo_local_blacklist`` shape) to a versioned key under the
    ``watchlist-published`` MinIO bucket, then records an immutable ``AdminEvent``
    (``action=watchlist_published``) carrying the version / key / entry-count —
    **migration-free**, the audit log is the publish state.

    **Honest reindex scope:** yente 5.3.0 has **no live HTTP reindex** and reads
    its static manifest file at start-up. So publishing snapshots + records the
    version; the actual yente pickup happens on the next yente reindex/restart (or
    a future ARQ-driven reindex, #26). The response says so — entries do **not**
    become instantly screenable.

    Object storage unavailable → 503 (a publish with no durable artifact would be
    a silent no-op; surface it).
    """
    actor = user.get("preferred_username") or ""
    try:
        result = await watchlist_publish.publish_watchlist(
            session, storage, actor=actor
        )
    except StorageUnavailable as e:
        raise HTTPException(
            status_code=503,
            detail=(
                f"object storage is unavailable — {e}. The watchlist snapshot "
                "could not be persisted; check MinIO and retry."
            ),
        ) from e

    return WatchlistPublishOut(
        status="published",
        message=(
            f"Published {result['entry_count']} active watchlist entries as a "
            f"versioned snapshot. yente picks this up on its next reindex/restart "
            "(no live HTTP reindex in yente 5.3.0) — entries are not instantly "
            "screenable."
        ),
        version=result["version"],
        key=result["key"],
        entry_count=result["entry_count"],
        published_ts=result["version"],
        published_by=actor,
    )
