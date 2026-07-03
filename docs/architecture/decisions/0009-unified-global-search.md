# 0009. Unified global search across all gateway entities

- Status: Accepted
- Date: 2026-06-09
- Deciders: Pilot team

## Context

The analyst console's topbar search (⌘K) is the natural "find anything" entry point, but today it
only sees three sources — customers (the gateway's `?q=` list filter), cases (a client-side filter
over whatever the store has loaded), and entities present in already-loaded screening history.
Alerts, transactions, watchlist entries and screening runs are not reachable from the search box at
all, and the client-side matching silently misses any record not yet loaded. Enterprise compliance
users expect one search box that finds **any record in the system** by name, reference or id.

Options considered:

1. **Per-entity `?q=` filters, fanned out from the client** — N parallel requests per keystroke,
   N round-trips, and each new entity type silently widens the client. Inconsistent matching rules
   per endpoint.
2. **A search index (Elasticsearch — already in the stack for yente)** — real relevance ranking,
   but adds an indexing pipeline (sync on every write), a second source of truth to drift, and
   operational weight far beyond pilot scale. The ES instance in compose is yente's; sharing it
   couples screening to console search.
3. **One server-side `GET /search` over Postgres** — a single endpoint doing case-insensitive
   `ILIKE` contains-matches over the columns users actually identify records by, grouped per entity
   type with true totals. Boring, observable, one source of truth, no new infra.

## Decision

Option 3 — a unified, server-side search endpoint.

### API

`GET /search?q=<text>&limit=<per-group, default 5, max 20>` — requires a valid JWT **and a known
business role** (`analyst_l1`/`manager_l2`/`auditor`/`admin`), like every data route (the [ADR 0008](0008-admin-user-lifecycle-and-service-account-ingest.md)
role floor). The `ingest` service account is **rejected with 403** — it may only POST to the feeds,
never read or enumerate the operational data through search. `q` must be ≥ 2 characters (422 below
that). Responses are camelCase (`CamelModel`), like the case API.

```
SearchResponse { query, groups: [SearchGroup] }
SearchGroup    { type, total, hits: [SearchHit] }      # all six groups, fixed order, even when empty
SearchHit      { type, id, ref?, title, status?, risk?, severity?, typology?,
                 amount?, currency?, channel?, total?, ts }
```

`total` on the group is the **true match count** (so the UI can say "+N more"); `hits` is capped at
`limit`. `SearchHit` is a flat lightweight projection — deep-linking happens client-side off
`type` + `id`; the heavyweight detail models stay on their own routes.

### What is searched (per type, case-insensitive contains)

| Group (order) | Columns matched |
|---|---|
| `customer` | `name`, `ref`, `id_number`, `passport_number`, `registration_number`, `address` |
| `case` | `ref`, `subject_name`, `entity_caption`, `entity_id` |
| `alert` | `ref`, `subject_name`, `typology` |
| `watchlist` | `id`, `name`, `notes`, `id_number`, `passport_number`, `registration_number`, `address` (active **and** inactive entries) |
| `transaction` | `ref`, `counterparty_name`, `description` |
| `screening` (runs) | `subject_name` |

(The identifier columns are the bank-grade identifiers added end-to-end by PR #89 — an analyst
quoting a national-ID or passport number must land on the record.)

### Implementation shape

- `app/search_repo.py` owns the queries (one `select` + one `count` per type), mirroring the
  existing per-entity repo modules; the route in `main.py` stays thin.
- Matching uses SQLAlchemy `ilike` on a `%q%` pattern — identical semantics on SQLite (tests) and
  Postgres (compose). No schema change, no new dependency, no migration.
- **PII discipline:** the query string is subject PII by definition (names are what analysts
  search). It is never logged and never persisted — search leaves no audit row (it is a read, like
  the list endpoints).

### UI

The topbar `GlobalSearch` calls only this endpoint (debounced, stale-response-guarded) and renders
the six groups with counts and keyboard navigation (arrows + Enter; ⌘K focus unchanged). Every hit
deep-links to its record through the existing one-shot `lib/jump.ts` hand-off — `watchlist` and
`transactions` become new jump targets; customers/cases/alerts/history reuse theirs. A trailing
"Screen “q” as a new subject" action keeps a zero-hit search from dead-ending.

## Consequences

- One predictable place to extend when an entity type is added; the contract is the table above.
- Leading-wildcard `ILIKE` cannot use a btree index — acceptable at pilot scale (same trade-off
  already accepted for the customer/watchlist `?q=` filters; see issue #51). The escape hatches,
  in order, are `pg_trgm` GIN indexes and only then a real search index (option 2) — both drop in
  behind the same API contract without touching the UI.
- Search results respect no row-level scoping because the gateway has none yet (issue #8); when
  data-scoping lands, `/search` must inherit it in the same change.
- Group totals cost one `COUNT` per entity type per request (12 small queries, debounced client
  side) — measured as negligible at pilot volumes; revisit alongside issue #6 if
  analytics-scale tables arrive.
