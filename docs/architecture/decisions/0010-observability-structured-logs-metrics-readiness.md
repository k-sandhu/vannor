# 0010. Observability: structured logs, Prometheus metrics, readiness probe, and an open-source telemetry stack

- Status: Accepted
- Date: 2026-06-10
- Deciders: Pilot team

## Context

The platform targets enterprise (bank/regulator) operations, but the gateway has no production
observability (issue #49): logging is `logging.basicConfig` plain text with no request correlation,
there is no `/metrics`, no tracing, and `/health` is liveness-only — an orchestrator cannot tell
when an instance can actually serve. Worse, **uvicorn's default access log writes the full request
line including query strings**, and `GET /search?q=<name>` carries screened-subject PII — so the
status quo silently violates the "no subject PII in logs" invariant.

Constraints (mission + AGENTS.md): on-premise, open-source, zero paid licenses, boring and
observable, pinned images, containerized. The gateway is a single FastAPI service today (one
uvicorn worker — issue #45); yente and Postgres are its two hard runtime dependencies.

Options considered for the telemetry backend:

1. **ELK (Elasticsearch + Logstash + Kibana)** — heavyweight; a second Elasticsearch on a 16 GB dev
   host that already runs one for yente; Elastic's stack is no longer plain Apache-2.0.
2. **OpenTelemetry collector + vendor backend (Datadog/New Relic/…)** — managed/paid; violates
   on-premise + zero-paid-license.
3. **Prometheus + Grafana + Loki + Alloy** — the boring self-hosted standard: pull-based metrics,
   log aggregation that reuses container stdout (12-factor), one dashboard UI, every component
   open source and runnable in compose. Promtail (Loki's old shipper) is EOL (deprecated in Loki
   3.x, EOL early 2026) — **Grafana Alloy** is its supported successor.

## Decision

Option 3, plus first-class instrumentation inside the gateway. Everything ships in this repo and
runs under a new compose profile `obs`; nothing is mandatory at dev time (the gateway runs fine
without the stack).

### 1. Structured JSON logs with request correlation (stdlib, no new logging dependency)

- `app/observability.py` owns a `JsonFormatter` (UTC ISO-8601 `ts`, `level`, `logger`, `msg`,
  `request_id`, merged `extra` fields, `exc` for tracebacks) and `setup_logging()`. stdlib
  `logging` + a ~40-line formatter is preferred over structlog/loguru: one fewer dependency, full
  control of the redaction surface, identical API for existing `log.*` call sites.
- `GATEWAY_LOG_FORMAT=json|console` (default `json`; `console` for human-friendly local runs).
- A request-ID middleware accepts a sanitized inbound `X-Request-ID` (≤128 chars,
  `[A-Za-z0-9._-]`; anything else is replaced), else generates one (uuid4 hex), binds it to a
  `contextvar` so **every** log line emitted during the request carries it, and echoes it in the
  response header. Clients/the UI can correlate a failed call to the exact server logs.
- **uvicorn's access log is disabled** and replaced by a gateway access log (`gateway.access`)
  that records method, **path only (never the query string)**, route template, status, duration
  and request-id. This closes the `/search?q=` PII leak by construction. Health/readiness/metrics
  endpoints are excluded from access logs (scrape/probe noise).
- PII discipline is unchanged and now testable: no JWTs, no query strings, no subject name+DoB+
  nationality combinations in any log line. Tests assert the access log of a `/search` request
  does not contain the query.

### 2. Prometheus metrics (`prometheus-client`)

- `GET /metrics` (Prometheus text format) exposing:
  - `http_requests_total{method, route, status}` + `http_request_duration_seconds{method, route}`
    — route label is the **route template** (`/cases/{case_id}`), `unmatched` for 404s, so label
    cardinality stays bounded and no PII/ids enter labels;
  - `yente_request_duration_seconds{outcome}` (`ok|http_error|network_error`) — upstream screening
    latency, measured in the yente adapter;
  - `screenings_total{outcome}` — the domain throughput KPI;
  - `db_pool_*` gauges (size / checked-out) read from the SQLAlchemy engine at scrape time.
- `/metrics` is **gated by a static scrape token** (`METRICS_TOKEN`, `Authorization: Bearer …`,
  constant-time compare). Empty token ⇒ the endpoint is disabled (404), mirroring the
  `KEYCLOAK_ADMIN_CLIENT_SECRET` "empty ⇒ surface off" pattern. This keeps the "auth required on
  all non-health routes" invariant without forcing the Prometheus scraper through Keycloak (it
  authenticates with `bearer_token` in its scrape config). Dev compose sets a DEV ONLY token.
- Single-process registry is correct today because the gateway runs one uvicorn worker. **When
  issue #45 adds workers, `/metrics` must move to `prometheus_client` multiprocess mode** — noted
  there.

### 3. Readiness probe

- `GET /health` stays a pure liveness probe (no dependencies).
- `GET /health/ready` checks the two hard runtime dependencies — Postgres (`SELECT 1`) and yente
  (`GET /healthz`, short timeout) — returning `200 {status: ready}` or
  `503 {status: not_ready, checks: {db, yente}}`. Check values are only `ok|failed` (no error
  detail in the body; details go to the server log) so nothing about internal topology leaks.
- The gateway's compose healthcheck switches from `/health` to `/health/ready`, so `depends_on:
  service_healthy` consumers and any orchestrator gate traffic on actual serviceability.
- Like `/health`, `/health/ready` is unauthenticated: it carries no business data, and probes
  (compose, k8s, load balancers) cannot carry JWTs. The health surface is now the `/health*` pair;
  AGENTS.md invariant 5's wording ("`/health` is the only unauthenticated route") needs a one-line
  amendment to say "the health probes (`/health`, `/health/ready`)" — proposed separately since
  AGENTS.md edits are approval-gated.

### 4. Compose `obs` profile (all open source, pinned)

| Service | Image (pinned, re-confirm at build) | Role | License |
|---|---|---|---|
| `prometheus` | `prom/prometheus:v3.5.0` | scrapes `gateway:8080/metrics` (bearer token) every 15 s; 15 d retention | Apache-2.0 |
| `loki` | `grafana/loki:3.5.0` | log store (single-binary, filesystem storage, schema v13/TSDB) | AGPL-3.0 |
| `alloy` | `grafana/alloy:v1.10.0` | discovers this compose project's containers via the Docker socket and ships their stdout to Loki, labeled by compose service | Apache-2.0 |
| `grafana` | `grafana/grafana-oss:12.1.0` | dashboards; Prometheus + Loki datasources and a "Gateway overview" dashboard are provisioned from `infra/observability/` | AGPL-3.0 |

- AGPL self-hosted is already accepted precedent in this stack (Metabase, see
  [LICENSING.md](../../LICENSING.md)); we run unmodified images on-premise.
- Log collection rides the containers' existing stdout (json-file driver) through Alloy's Docker
  discovery - no per-service logging-driver changes, no host plugin install, and `docker compose
  logs` keeps working unchanged. Alloy filters on the `com.docker.compose.project` label so a
  shared dev host running several stacks only ingests this project's containers.
- Alloy drops Docker log entries older than 24 hours before writing to Loki. This prevents first
  start on a shared dev host from backfilling week-old container logs that Loki rejects as stale,
  while still keeping the live tail and recent troubleshooting window useful.
- Configuration is code: `infra/observability/{prometheus,loki,alloy,grafana}/` (scrape config,
  Loki config, Alloy pipeline, Grafana provisioning + dashboard JSON). Ports are env-parameterized
  (`PROMETHEUS_PORT` 9090, `GRAFANA_PORT` 3001 - 3000 is Metabase, `LOKI_PORT` 3100, `ALLOY_PORT`
  12345).

### 5. Tracing — deferred deliberately

OpenTelemetry distributed tracing earns its weight when a request crosses service boundaries we
own. Today one gateway fans out to yente/Postgres, and the request-id correlates gateway logs,
upstream latency metrics and the audit trail end-to-end. We defer OTel + Tempo until the ARQ
worker (issue #26) or a second backend service lands; the request-ID middleware is where the trace
context will attach, and the `obs` profile is where Tempo will slot in. Tracked as a follow-up on
issue #49's acceptance list.

## Consequences

- Operators get RPS / latency / error-rate / upstream-latency / pool dashboards, centralized
  searchable logs with per-request correlation, and a real readiness signal — the issue #49
  acceptance bar minus tracing (explicitly deferred above).
- A pre-existing PII leak (uvicorn access log × `/search?q=`) is fixed by construction and pinned
  by a regression test.
- New gateway dependency: `prometheus-client` (Apache-2.0). Logging stays stdlib.
- The dev host pays for four more containers (~600 MB RAM total) **only** when the `obs` profile
  is up; the default `full` profile is unchanged.
- `/metrics` token is a static shared secret (DEV ONLY value in compose); production rotates it
  like every other secret. It is not a JWT — acceptable for a network-internal scrape endpoint.
- Compose healthcheck now reflects readiness: a yente outage marks the gateway container
  `unhealthy` (correct — screening is its contract), which is visible in `docker compose ps` but
  does not restart it.
- When the gateway gains multiple workers (issue #45) the metrics registry must switch to
  multiprocess mode, and when a second service appears, OTel tracing (deferred) becomes due.
