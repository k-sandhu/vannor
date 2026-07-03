# Vannor

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![CI](https://github.com/k-sandhu/vannor/actions/workflows/ci.yml/badge.svg)](https://github.com/k-sandhu/vannor/actions/workflows/ci.yml)
[![Status: alpha](https://img.shields.io/badge/status-alpha-orange.svg)](docs/KNOWN_LIMITATIONS.md)

**[Quickstart](#quickstart) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [License](LICENSE) · [Code of Conduct](CODE_OF_CONDUCT.md)**

**Vannor** is an on-premise, open-source **Anti-Money-Laundering (AML)** platform designed for
regulated financial-institution deployments. Backend is **Python/FastAPI everywhere**; the only
JS/TS is the React analyst UI.

> **Status:** pilot / alpha — a reference implementation, **not production-ready** as-is. Known gaps and the roadmap live in [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md).
>
> **Licensing — read before any non-development use:**
> - **Code:** [Apache-2.0](LICENSE).
> - **Data:** sanctions screening uses **OpenSanctions free data, which is [CC-BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/) — non-commercial only.** A bank or any commercial deployment **must** obtain a commercial OpenSanctions license (or a commercial feed) **first** — details in [docs/LICENSING.md](docs/LICENSING.md).
> - **Bundled infra** (Elasticsearch SSPL/ELv2, ArangoDB BUSL, Metabase/MinIO/Grafana/Loki AGPL, Redis) is fine to **self-host** but restricts resale as a managed service.
> - **Security:** this is a **development template** — every credential in `.env.example`, the Keycloak realm import, and `docker-compose.yml` is a throwaway dev default. **Rotate all of them before any deployment** — see the [pre-production hardening checklist](docs/DEPLOYMENT.md).

This repo implements a **screening + case-management slice** that runs with **zero paid licenses**:
sanctions screening via **yente + OpenSanctions free data**, a **manageable custom local watchlist**
(CRUD + bulk CSV upload), and a server-backed **case workflow, customer master, transaction
monitoring, alerts, history & analytics** layer — behind a
**FastAPI gateway**, fronted by a **multi-screen React analyst console** (en/ar, RTL), all in one
`docker compose` stack. See [docs/SCOPE_COVERAGE.md](docs/SCOPE_COVERAGE.md) for what's built vs
stubbed and [docs/FEATURE_CHECKLIST.md](docs/FEATURE_CHECKLIST.md) for per-feature coverage.

## Quickstart

**Linux / macOS / WSL** (Make):
```bash
cp .env.example .env
make up-all        # screening + identity (Keycloak) + apps (gateway + UI)
make health        # poll until green — first yente index ~15-20 min, Keycloak ~1 min
make smoke         # screening smoke (global + local list)
```

**Windows** (PowerShell):
```powershell
Copy-Item .env.example .env
./scripts/dev.ps1 up full          # screening + identity (Keycloak) + apps (gateway + UI)
./scripts/dev.ps1 health           # poll until green — first yente index ~15-20 min, Keycloak ~1 min
./scripts/dev.ps1 smoke            # 401 without token -> token -> /me -> screened hits
```

Open **http://localhost:5173** and sign in with a demo user (below). The UI redirects to Keycloak
(PKCE), then opens the analyst console (Dashboard, Ad-hoc + Batch screening, Cases, **Watchlist**,
Customers, Transactions, Alerts, Analytics, History, Settings).

| Demo user | Password | Roles |
|---|---|---|
| `analyst1` | `demo1234` | analyst_l1 |
| `manager1` | `demo1234` | manager_l2, analyst_l1 |
| `auditor1` | `demo1234` | auditor |

Then open:
- **Analyst UI → http://localhost:5173** (login-gated Ad-Hoc Screening screen)
- Gateway API docs → http://localhost:8080/docs (`/screen`, `/cases*`, `/watchlist*` require a Bearer token; `/health` open)
- Keycloak admin → http://localhost:8081 (admin / admin_dev_pw)
- yente → http://localhost:8000/match/all · http://localhost:8000/algorithms
- MinIO console → http://localhost:9001 (watchlist CSV upload provenance; user/pass `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD`)

> Port defaults shown above; if any are taken on your machine, set free ones in `.env`. The compose
> project is named `vannor`.

### Analyst UI dev
```powershell
cd apps/analyst_ui; npm install; npm run dev    # http://localhost:5173, proxies /api → gateway
npm test                                        # vitest
```
The dev server expects Keycloak (login-required). To run the UI without Keycloak, set
`VITE_AUTH_ENABLED=false` (and the gateway `AUTH_ENABLED=false`).

On Windows under OneDrive, npm may fail to install native binaries (rollup/tailwind/lightningcss);
build and **run the tests in Docker** instead: `docker build --target test apps/analyst_ui`, or
`docker compose --profile screening --profile identity --profile apps up -d analyst_ui`.

## What works now
- **yente + OpenSanctions** (free, non-commercial data) indexed into Elasticsearch.
- **Custom local watchlist** screened together with global lists via the combined `all` collection,
  now **manageable in-app**: add/edit/deactivate entries + **bulk CSV upload** with a validated
  dry-run preview, an immutable change log, and raw-file provenance stored in **MinIO**. All
  mutations are **manager-gated** (`manager_l2`/`admin`). *(Edits don't yet flow to the live index —
  that's the deferred M2 reindex; see [ADR 0005](docs/architecture/decisions/0005-minio-object-storage-and-managed-watchlist.md).)*
- **Gateway** — `POST /screen` → ranked scored hits; server-backed **cases** (state machine +
  maker-checker + immutable audit), **customer master** (onboarding screening gate), **transaction
  monitoring** (structuring / velocity / high-risk-country typologies → **alerts**), **history**,
  **analytics**, and **watchlist** APIs; `GET /me`; `GET /health` (open). Persists to Postgres
  (SQLite standalone); object storage via MinIO.
- **Identity** — Keycloak realm `aml-demo`: `analyst-ui` public PKCE client, roles
  (analyst_l1 / manager_l2 / auditor / admin), 3 demo users; gateway validates realm JWTs via JWKS.
- **Analyst console** (`apps/analyst_ui`, React + Vite + Tailwind) — Keycloak **login (PKCE)** →
  a workflow-grouped console: Dashboard, Ad-hoc + Batch screening, Cases, **Watchlist**,
  **Customers**, **Transactions**, cross-entity **Query**, **Network** link-analysis, **Alerts**,
  Analytics, Executive BI, History, the **Assistant** workspace, admin surfaces (Users & roles,
  Data integration, Sanctions & System health), in-app Docs/Features, and Settings; **en/ar with
  RTL** toggle. (See [`apps/analyst_ui`](apps/analyst_ui) for the full route list.)
- **Tests** — gateway `pytest` (unit + a few live-integration that need a running stack) and UI `vitest`. Run all four fast-gate stages at once with `scripts/verify.sh` (Linux/macOS/WSL) or `scripts/verify.ps1` (Windows); CI runs the same chain.

## ⚠️ Before production — read [docs/LICENSING.md](docs/LICENSING.md)
Dev uses **free non-commercial** OpenSanctions data. **A bank in production is commercial** and
needs a paid OpenSanctions license or a commercial feed (Dow Jones/Refinitiv). Dow Jones is **not
wired** (license-blocked). Several engines (Elasticsearch, ArangoDB, Metabase, Redis 7.4+) also
have licenses that matter for any *resale* model — see the doc.

See also the **[pre-production hardening checklist](docs/DEPLOYMENT.md)** (rotate every credential,
backups/DR, rate limiting, PII-at-rest, TLS) and the **[known limitations](docs/KNOWN_LIMITATIONS.md)**
before relying on this for anything real.

## Documentation
- [CONTRIBUTING.md](CONTRIBUTING.md) — how to set up a dev environment, run the checks, and open a PR.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — data flow + open risks.
- [docs/RUNBOOK.md](docs/RUNBOOK.md) — ports, first-index wait, WSL `vm.max_map_count`, troubleshooting.
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — pre-production hardening + credential-rotation checklist.
- [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) — maturity, known gaps, roadmap.
- [docs/LICENSING.md](docs/LICENSING.md) · [docs/SCOPE_COVERAGE.md](docs/SCOPE_COVERAGE.md)
