# RUNBOOK

Last reviewed: 2026-06-19

Operational notes for the screening slice. Windows + PowerShell assumed (no `make` installed);
Linux/mac/WSL users substitute the `make` targets shown in [Makefile](../Makefile).

## Quickstart (screening slice)

```powershell
Copy-Item .env.example .env          # adjust ports/passwords if needed
./scripts/dev.ps1 up screening       # ES + yente + redis + gateway
./scripts/dev.ps1 health             # poll until green (yente needs the first index)
./scripts/dev.ps1 smoke              # screening smoke test (global + local list)
```

Raw equivalents (no script):
```powershell
docker compose --profile screening --profile apps up -d
docker compose ps
docker compose logs -f yente
```

## ⏳ First yente index takes ~15–20 minutes (measured)

On first boot yente downloads and indexes the OpenSanctions `default` scope into Elasticsearch.
**Measured on this box: ~4.9M entities, ~18 minutes** (the brief's "5–10 min" assumes a smaller
scope / faster SSD). **This is not a hang.** While it runs:
- yente reports `Index: N entities…` (climbing) in its logs.
- `yente` is **healthy quickly** (the app starts in ~40s) but `/match` returns **0 hits** until
  indexing finishes and the index alias is swapped — so the real readiness signal is `/match`
  returning hits, not the container healthcheck.

Watch progress: `./scripts/dev.ps1 logs yente`. To speed up dev iteration, narrow the `scope` in
`infra/yente/manifest.yml` (e.g. a single sanctions dataset instead of the full `default`).

## Port conflicts on a shared machine

If 9200 / 8000 / 8080 / 6379 are already taken (other dev servers or a parallel compose stack),
pick free ports and set them in `.env` — `scripts/dev.ps1` reads `YENTE_PORT` / `GATEWAY_PORT`
from `.env` automatically. Verify a port is free first:
```powershell
netstat -ano -p tcp | Select-String ":<port>\s" | Select-String "LISTENING"   # empty = free
```
This repo's compose project name is **`vannor`** (set via `name:` in docker-compose.yml)
so it won't collide with other `aml-platform`-named stacks on the same Docker daemon.

## Ports (defaults — override in `.env`)

| Service | Host port | URL |
|---|---|---|
| Elasticsearch (index) | 9200 | http://localhost:9200/_cluster/health |
| yente | 8000 | http://localhost:8000/healthz · /match/all · /algorithms |
| gateway | 8080 | http://localhost:8080/health · /health/ready · /screen · /docs |
| analyst UI | 5173 | http://localhost:5173 (apps profile; nginx proxies /api → gateway) |
| Redis | 6379 | — |
| Postgres (operational) | 5432 | — (core profile) |
| Keycloak | 8081 | http://localhost:8081 (identity profile) |
| ArangoDB | 8529 | http://localhost:8529 (core profile) |
| ClickHouse | 8123 | http://localhost:8123/ping (core profile) |
| Metabase | 3000 | http://localhost:3000 — login `METABASE_ADMIN_EMAIL`/`METABASE_ADMIN_PASSWORD` (bi profile) |
| MinIO (object store) | 9000 / 9001 | http://localhost:9001 console — user/pass `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD` (apps profile) |
| Prometheus | 9090 | http://localhost:9090 (obs profile) |
| Grafana | 3001 | http://localhost:3001 — user/pass `GRAFANA_ADMIN_USER`/`GRAFANA_ADMIN_PASSWORD` (obs profile) |
| Loki | 3100 | http://localhost:3100/ready (obs profile; queried via Grafana) |
| Alloy | 12345 | http://localhost:12345/-/ready (obs profile; log collector UI) |

MinIO backs the **Watchlist manager**'s bulk CSV upload (raw files land in the `watchlist-imports`
bucket) **and client/KYC document uploads** (the `client-documents` bucket — PDF/JPEG/PNG streamed
through the gateway, [ADR 0014](architecture/decisions/0014-client-document-uploads.md)); the gateway
creates the buckets on startup. If MinIO is down, single-entry watchlist CRUD still works but bulk
import (and document upload) returns **503** until it's back. The managed list is **seeded** from
`infra/yente/local_blacklist.json` on a fresh DB; until the M2 dynamic-feed work lands, edits do not
yet change what yente screens against.

Metabase (`bi`/`all` profiles) is **provisioned on first boot** by the one-shot `metabase-init`
sidecar (ADR 0011): it completes the setup wizard with the `METABASE_ADMIN_*` admin login (DEV ONLY
defaults `admin@vannor.local` / `Metabase_dev_pw1`), registers the operational Postgres (`aml`)
as a data source, **and authors 4 starter questions (screening volume, open cases by status, alerts
by typology & severity, customer risk) + an "AML Executive Overview" dashboard** (ADR 0013, issue
#34) — so dashboards are live with no manual steps. Re-runs are no-ops (questions/dashboard looked
up by name); check `docker compose logs metabase-init` if the datasource or dashboard is missing.
The analyst UI surfaces these via the **admin-only "Executive BI"** page (Reference group), which
**links out** to Metabase in a new tab (base URL `VITE_METABASE_URL`, DEV ONLY default
`http://localhost:3000`) — it does **not** embed Metabase (embedding is a paid feature; AGPL OSS).

## Observability (compose profile `obs`, ADR 0010)

```powershell
./scripts/dev.ps1 up full       # the app stack
./scripts/dev.ps1 up obs        # + prometheus, loki, alloy, grafana
```

- **Dashboards:** Grafana at http://localhost:3001 (`GRAFANA_ADMIN_USER`/`GRAFANA_ADMIN_PASSWORD`,
  DEV ONLY defaults `admin`/`grafana_dev_pw`). The provisioned **"AML Gateway — Overview"**
  dashboard shows RPS, error rate, latency p95, upstream yente latency, screening throughput,
  DB-pool usage and live gateway logs.
- **Metrics:** the gateway exposes Prometheus metrics on `GET /metrics`, gated by a static scrape
  token. `METRICS_TOKEN` (gateway env) and the `credentials:` in
  `infra/observability/prometheus/prometheus.yml` are a **pair — rotate together**. Empty
  `METRICS_TOKEN` disables the endpoint (404). Manual scrape:
  `curl.exe -s -H "Authorization: Bearer metrics_dev_token" http://localhost:8080/metrics`
- **Logs:** the gateway writes structured JSON lines (`GATEWAY_LOG_FORMAT=json`; set `console` for
  human-readable local runs). Alloy tails every container of this compose project from the Docker
  socket and ships to Loki; entries older than 24 hours are dropped to avoid stale Docker-log
  backfill on long-lived dev stacks. Query in Grafana → Explore → Loki, e.g. `{service="gateway"}`.
- **Request correlation:** every gateway response carries an `X-Request-ID` header (inbound values
  are honored if well-formed). Every log line emitted while handling that request carries the same
  `request_id` field — paste it into a Loki query (`{service="gateway"} |= "<id>"`) to see one
  request end-to-end. Access logs never include query strings (subject PII — invariant 4);
  uvicorn's own access log is disabled for the same reason.
- **Readiness vs liveness:** `GET /health` = process up; `GET /health/ready` = DB **and** yente
  reachable (503 otherwise). The compose healthcheck uses readiness, so `docker compose ps` shows
  the gateway `unhealthy` while yente is still indexing — expected during first boot.

## Smoke tests

**1. yente directly — a known global hit:**
```powershell
curl.exe -s -X POST "http://localhost:8000/match/all" `
  -H "Content-Type: application/json" `
  -d '{\"queries\":{\"q1\":{\"schema\":\"Person\",\"properties\":{\"name\":[\"Vladimir Putin\"],\"birthDate\":[\"1952\"]}}}}'
```
Expect scored candidates under `responses.q1.results`.

**2. yente — the custom local list (proves Module B):**
```powershell
curl.exe -s -X POST "http://localhost:8000/match/demo_local_blacklist" `
  -H "Content-Type: application/json" `
  -d '{\"queries\":{\"q1\":{\"schema\":\"Person\",\"properties\":{\"name\":[\"Demo Watchlist Person\"]}}}}'
```
Expect `demo-bl-001` as a high-scoring hit.

**3. gateway `/screen` — global + local together:**
```powershell
curl.exe -s -X POST "http://localhost:8080/screen" `
  -H "Content-Type: application/json" `
  -d '{\"name\":\"Vladimir Putin\",\"birth_date\":\"1952\"}'
```
Then screen `"Demo Watchlist Person"` and confirm a hit with `datasets` containing
`demo_local_blacklist`. Both global and custom lists screen in one call (`dataset=all`).

## Seed demo data (populate the console)

With the stack up (gateway + Keycloak + yente), fill every screen with **fictional**
demo data — screening history, customers across the onboarding gate, transactions that
trip each monitoring typology, alerts, cases across the state machine, and watchlist
entries:

```powershell
uv run --project services/gateway python scripts/seed_demo_data.py
```

It targets `http://localhost:$GATEWAY_PORT` (default 8080; override with `GATEWAY_URL`)
and is re-runnable (transaction refs / watchlist ids are stable; case opening is
idempotent). **All seeded subjects are fictional** — nothing is a real AML determination.

## Auth (Keycloak)

The gateway `/screen` and `/me` require a valid realm JWT; the UI logs in via Keycloak (PKCE).
Demo users (realm `aml-demo`, all password `demo1234`):

| User | Roles |
|---|---|
| `analyst1` | analyst_l1 |
| `manager1` | manager_l2, analyst_l1 |
| `auditor1` | auditor |
| `admin1` | admin (Users & Roles + Data Integration screens, `/admin/*` API) |

Get a token from the host (direct grant) and call the gateway:
```powershell
./scripts/dev.ps1 token            # prints an analyst1 access token
# or manually:
$tok = (Invoke-RestMethod "http://localhost:8081/realms/aml-demo/protocol/openid-connect/token" `
  -Method Post -Body @{grant_type="password";client_id="analyst-ui";username="analyst1";password="demo1234";scope="openid"}).access_token
Invoke-RestMethod "http://localhost:8090/me" -Headers @{Authorization="Bearer $tok"}
```
To run without Keycloak: `AUTH_ENABLED=false` (gateway) and `VITE_AUTH_ENABLED=false` (UI).

### User lifecycle + service accounts (ADR 0008)

Admins onboard/offboard users from the console (**Administration → Users & roles**) or via the
gateway's `/admin/users` API; the gateway talks to Keycloak through the `gateway-admin`
service-account client (`KEYCLOAK_ADMIN_CLIENT_ID`/`KEYCLOAK_ADMIN_CLIENT_SECRET` — an empty
secret disables the surface with 503). Offboarding **disables** the account and revokes its
sessions; accounts are never deleted. Every action lands in the append-only `admin_events` table.

External data feeds authenticate with the `core-ingest` service-account client
(client-credentials, realm role `ingest`, scoped to `POST /screen|/customers|/transactions`) —
see [INTEGRATION.md](INTEGRATION.md). Both client secrets in the realm import are **DEV ONLY**;
rotate them for any real deployment.

**Realm re-import gotcha:** Keycloak only imports `infra/keycloak/aml-demo-realm.json` when the
realm does **not** already exist in its database. After editing the realm file, recreate the
Keycloak DB volume to pick it up (wipes realm-local users created at runtime):

```powershell
docker compose rm -sf keycloak postgres-keycloak
docker volume rm vannor_kc_pg_data
docker compose --profile identity up -d
```

## Database migrations (Alembic)

The gateway schema is owned by **Alembic** ([ADR 0006](architecture/decisions/0006-adopt-alembic-migrations.md)),
not `create_all`. The app runs `alembic upgrade head` automatically on startup, so a normal bring-up
needs no manual step — the same migrations apply to Postgres (compose) and SQLite (standalone). Run
from `services/gateway` (uses the gateway's `DATABASE_URL`):

```powershell
uv run alembic current                       # what revision the DB is at
uv run alembic upgrade head                  # apply pending migrations (also done on startup)
uv run alembic downgrade -1                   # roll back one revision
# After editing app/models.py — generate, REVIEW, then commit the migration:
uv run alembic revision --autogenerate -m "describe the change"
```

`tests/test_migrations.py` fails the fast gate if `models.py` and `migrations/` drift, so a model
change without a matching migration cannot merge. To migrate the compose Postgres explicitly:
`docker compose exec gateway alembic upgrade head` (the assets ship in the image).

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| ES container restarts / exits 78 | `vm.max_map_count` too low (WSL2) | `wsl -d <distro> -u root sysctl -w vm.max_map_count=262144` (persist in `/etc/sysctl.conf`). Single-node usually tolerates it, but check this first. |
| ES OOM / killed | heap too small for full dataset | raise `ES_JAVA_OPTS=-Xms4g -Xmx4g` in `.env`; give Docker Desktop ≥12–16 GB |
| yente stuck "unhealthy" >10 min | still indexing, or ES not reachable | `logs yente`; confirm `curl localhost:9200/_cluster/health` is green/yellow |
| `/match/all` 404 / errors | combined collection didn't resolve on this yente version | set `YENTE_DATASET=default` in `.env`, screen `default` + `demo_local_blacklist` separately |
| gateway `/screen` → 502 | yente not ready or wrong `YENTE_BASE_URL` | wait for yente healthy; check env |
| local list never matches | `local_blacklist.json` not line-delimited FtM, or not mounted | one JSON entity per line; confirm mount `./infra/yente:/app/manifests:ro` |
| UI `npm install`/`vite build` fails: `Cannot find module @rollup/…` / `lightningcss` / `oxide` | npm didn't install platform-native binaries (OneDrive interferes on Windows) | build the UI in Docker (`docker compose --profile screening --profile apps up -d analyst_ui`); or `rm -rf node_modules package-lock.json; npm install`; last resort `npm i --no-save @rollup/rollup-win32-x64-msvc @tailwindcss/oxide-win32-x64-msvc lightningcss-win32-x64-msvc` |
| UI loads but screening errors | gateway down or `/api` proxy target wrong | ensure `--profile apps`; dev server proxies to `VITE_GATEWAY_URL` (default :8090); container nginx → `gateway:8080` |
| `/screen` 401 even with a valid login | issuer/JWKS misconfig | `KEYCLOAK_ISSUER` must equal the token's `iss` (browser-facing `localhost:KEYCLOAK_PORT`); `JWKS_URL` is the internal `keycloak:8080` certs URL. Keep `KEYCLOAK_ISSUER` in sync with `KEYCLOAK_PORT`. |
| login loops / "Invalid parameter: redirect_uri" | UI origin not whitelisted | add the UI origin (default `http://localhost:5173`) to `redirectUris`/`webOrigins` in `infra/keycloak/aml-demo-realm.json` |
| Keycloak slow to accept logins on first boot | realm still importing | wait ~1 min; poll `…/realms/aml-demo/.well-known/openid-configuration` (or `dev.ps1 health`) |
| gateway exits on boot: `Can't locate revision` / `Target database is not up to date` | DB volume predates the baseline, or a half-applied migration | from `services/gateway`: `uv run alembic current`; bring it to head (`alembic upgrade head`). A throwaway dev DB can be reset (`docker compose down -v postgres` or delete `gateway.db`) — the schema rebuilds from migrations on next start. |

## Next-phase hardening (NOT done here)
Secrets management, TLS everywhere, ES security (`xpack.security`), network policy, HA/replication,
Keycloak `start` (not `start-dev`), and resource limits. Tracked as a later phase.
