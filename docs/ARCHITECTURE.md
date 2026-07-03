# ARCHITECTURE

Event-driven microservices, polyglot persistence, **all backend services in Python/FastAPI**.
This document describes the target and what the current slice implements.

## Current slice (screening) — data flow

```mermaid
flowchart LR
    UI[Analyst UI\nReact PKCE\n16-screen console] -->|login| KC[(Keycloak\naml-demo)]
    UI -->|"/screen /cases /watchlist + Bearer"| GW[Gateway\nFastAPI]
    GW -->|validate JWT via JWKS| KC
    GW -->|POST /match/all| Y[yente\nFastAPI]
    Y -->|index/query| ES[(Elasticsearch)]
    Y -. loads .-> OS[(OpenSanctions\nfree data)]
    Y -. loads .-> BL[(Local blacklist\nstatic FtM)]
    GW -->|cases/history/audit/watchlist| PG[(Postgres)]
    GW -->|raw CSV provenance| MIN[(MinIO\nobject store)]
    GW -. ranked hits .-> UI
```

The gateway screens against the `all` collection, which yente assembles from the OpenSanctions
`default` collection **plus** the locally-mounted `demo_local_blacklist` — so global watchlists
and the bank's own list are matched in a single call. Cases, screening history, the immutable audit
trail and the **managed watchlist** persist to Postgres; bulk-uploaded watchlist CSVs are archived to
MinIO. The managed watchlist is **seeded** from the static `local_blacklist.json` on first run; until
the M2 reindex lands, managed edits do not yet change what yente screens against
([ADR 0005](architecture/decisions/0005-minio-object-storage-and-managed-watchlist.md)).

## Target component map (full system)

| Layer | Component | Tech | Status in repo |
|---|---|---|---|
| Identity | Keycloak (SSO/RBAC) | Keycloak + Postgres | 🟢 realm + PKCE client + roles; gateway JWT validation |
| Screening | **yente + OpenSanctions** | yente + Elasticsearch | ✅ working (free data) |
| Watchlist mgmt | Managed local list | FastAPI + Postgres + MinIO | 🟡 CRUD + bulk CSV upload (manager-gated, audited); not yet pushed to the live index (M2) |
| Gateway | Integration Hub | **FastAPI** | 🟡 `/health` + `/me` + JWT-protected `/screen`, `/cases*`, `/history`, `/analytics*`, `/watchlist*` |
| Operational DB | PostgreSQL | Postgres 17 | 🟢 in use — cases, history, audit, watchlist, **client/KYC document metadata (`documents`, ADR 0014)** (SQLAlchemy async; SQLite standalone) |
| Object storage | MinIO (S3-compatible) | MinIO | 🟡 watchlist CSV upload provenance + **client/KYC documents (`client-documents` bucket, streamed through the gateway, ADR 0014)** + reserved `watchlist-published` (M2) |
| Graph DB | ArangoDB | ArangoDB 3.12 CE | defined, stub |
| Analytics DB | ClickHouse | ClickHouse 25.x | defined, stub |
| Bus / queue | Redis + ARQ | Redis 7 | running (ARQ wired later) |
| Monitoring | Typology engine | FastAPI + ARQ | not in this slice |
| Case mgmt | Workflow API | FastAPI + python-statemachine | 🟢 state machine + maker-checker + immutable audit |
| Reporting | KPIs / STR-CTR | FastAPI | 🟡 in-app analytics (`/analytics/summary`); STR/CTR generator not started (needs regulator schema) |
| Analyst UI | React + Tailwind, RTL | Vite + React + TS | 🟢 PKCE login + 16-screen console (dashboard, customers, screening, batch, watchlist, alerts, cases, transactions, analytics, history, assistant, admin, …) en/ar RTL |
| Observability | Metrics / logs / dashboards | Prometheus + Loki + Alloy + Grafana | 🟢 structured JSON logs + request-IDs, token-gated `/metrics`, `/health/ready`, provisioned gateway dashboard (`obs` profile, [ADR 0010](architecture/decisions/0010-observability-structured-logs-metrics-readiness.md)); tracing deferred |

## Open risks (track these)

- **Arabic name matching is unverified.** yente offers tunable algorithms/weights (`/algorithms`),
  but matching quality on **real Arabic customer data must be benchmarked** before relying on it.
  This is the single hardest screening sub-problem.
- **OpenSanctions is non-commercial / Wikidata-derived PEPs.** Production needs a commercial feed
  and a compliance sign-off on coverage. See [LICENSING.md](LICENSING.md).
- **supervisory authority / FIU report schema is outstanding.** The STR/CTR generator can't be built until the
  exact XML schema is obtained — get it in Phase 1, not Phase 3.
- **Four-database operational burden.** PostgreSQL + ArangoDB + ClickHouse + Elasticsearch each
  need backup/HA/patching/tuning competencies, on-prem, owned by the pilot institution.
- **Client volume / scalability numbers are missing.** Index sizing and ES heap are guesses until
  real transaction/customer volumes are known.
- **Model duplication.** Backend contracts will live in `packages/shared_py` (Pydantic); the React
  UI keeps its own TS types mirroring them — a known, accepted duplication to manage.
- **Version drift.** `yente` ↔ Elasticsearch major versions are coupled; pin them together from
  yente's own published compose and re-confirm at every build (CLAUDE.md rule 5).
