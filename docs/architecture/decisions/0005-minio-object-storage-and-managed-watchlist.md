# 0005. MinIO object storage + managed local watchlist (CRUD/CSV now, yente reindex later)

- Status: Accepted
- Date: 2026-06-03
- Deciders: Pilot team

## Context

The custom local watchlist (proposal Module B, "The Shield") is today a **static file**,
`infra/yente/local_blacklist.json` — line-delimited FollowTheMoney (FtM) entities mounted read-only
into yente. Editing it means hand-writing JSON and rebuilding the index. The proposal calls for a
**Custom Watchlist Manager UI**: add/edit/remove entries and **bulk CSV/Excel upload**. This is the
single highest-value remaining gap in Phase 1 ("Compliance Shield").

Two questions had to be settled before building:

1. **Where do managed entries live, and how do they reach yente?** Options ranged from "keep writing
   the file" to "make the gateway the source of truth and feed yente a live/published dataset."
2. **Where do uploaded CSVs and published artifacts get stored?** The proposal's polyglot stack does
   not include an object store; bulk upload needs one for provenance (keep the exact file an analyst
   uploaded) and for versioned published snapshots.

## Decision

**Postgres is the source of truth** for watchlist entries. The gateway owns two new tables —
`watchlist_entries` (the managed list) and `watchlist_changes` (an append-only audit log, mirroring
the `CaseEvent` pattern). On first startup the existing 3 demo entries from
`infra/yente/local_blacklist.json` are **seeded** so the managed list and the screening index start
consistent.

**MinIO is the object store** (new compose service, S3-compatible, self-hosted — honours the
on-premise constraint). It holds two buckets:
- `watchlist-imports` — the raw uploaded CSV for every bulk import (provenance) + a normalized
  result manifest.
- `watchlist-published` — versioned FtM snapshots produced when the list is published (future M2).

**Scope is staged. This ADR delivers M1 + M3 only:**
- **M1 — CRUD core:** managed entries + audit + Watchlist UI (add/edit/deactivate).
- **M3 — Bulk CSV + MinIO:** upload → MinIO → validate → dry-run preview → commit, with import
  history.
- **M2 — dynamic yente feed + reindex is explicitly deferred** (fast-follow). Until M2 lands, edits
  to the managed list do **not** change what yente screens against; yente keeps reading the static
  file. This limitation is called out in the UI ("changes apply to screening after the next publish")
  and tracked in SCOPE_COVERAGE / WORK_TRACKING.

**RBAC:** viewing the watchlist is open to any authenticated realm user; **all mutations — add, edit,
deactivate and bulk upload — require `manager_l2` or `admin`** (enforced server-side via the existing
`require_role` dependency, mirrored in the UI, exactly like the case maker-checker gate).

**Soft delete only:** entries are deactivated (`status = inactive`), never hard-deleted, so the audit
trail and historical screening references stay intact.

## Consequences

- **Demonstrable on its own:** an analyst manager can manage the list and bulk-import a CSV with full
  provenance and audit — independent of the reindex wiring.
- **Known M1+M3 gap:** the managed list and the live screening index can diverge until M2. We seed
  from the static file to start them aligned and surface the caveat in the UI; we do **not** silently
  imply edits affect screening.
- **New dependency + service:** the `minio` Python SDK on the gateway and a `minio` container in
  compose (`apps`/`all` profiles). Tests mock the storage layer so pytest stays offline (no live
  MinIO required to run the suite).
- **Deepens the `create_all` debt** (ADR 0004): two more tables created on startup. This is a strong
  prompt to land Alembic next; noted as a dependency in WORK_TRACKING.
- **M2 decision deferred, not lost:** the reindex-trigger choice (scheduled + version bump vs. ARQ
  async job vs. scripted `yente reindex`) is recorded as an open decision for the M2 ADR.
- When M2 lands (gateway serves `entities.ftm.json` / publishes to `watchlist-published`, manifest
  points at it, reindex is triggered), extend — not supersede — this ADR.

## M2 status — publish bridge landed (issue #291, A5, 2026-06-23)

The **publish** half of M2 is now built (`POST /admin/sanctions/publish`, audit §5 item 4 / A5):

- `app/watchlist_publish.py` maps the **active** `watchlist_entries` rows to line-delimited FollowTheMoney
  entities (the `demo_local_blacklist` shape — `entries_to_ftm` / `serialize_ftm`, pure) and writes a
  **versioned snapshot** to the `watchlist-published` MinIO bucket (key `v<version>/local_blacklist.json`
  + a stable `latest.json` alias).
- Publish state is tracked **without a migration**: an immutable `AdminEvent` (`action=watchlist_published`,
  `detail={version,key,entry_count}`, `ts==version`) carries it, read back by `GET /admin/sanctions/status`
  (`lastPublishedTs`/`lastPublishedBy`/`lastPublishedVersion`/`publishedEntryCount` + a `pendingPublish`
  gap). This mirrors the sanctions-refresh stamp (issue #271) and respects the parallel R1 migration owner.
- **The reindex half is still deferred (honest scope).** yente 5.3.0 has no live HTTP reindex and reads its
  static manifest file at start-up. Publishing snapshots the list and records the version; yente picks the
  snapshot up only on its **next reindex/restart** — a future change must point the manifest's
  `demo_local_blacklist` `entities_url` at the published object (or an ARQ-driven reindex, #26). Until then
  the managed list and the live index can still diverge between a publish and a yente restart; the publish
  UI/API copy says so. The reindex-trigger choice from the "Consequences" open decision remains open.
