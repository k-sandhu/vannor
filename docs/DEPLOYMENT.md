# Pre-Production Hardening Guide

> **⚠️ `docker-compose.yml` is a DEVELOPMENT TEMPLATE.** Every password, secret,
> token, and flag it ships is a well-known default committed to a public
> repository. **Rotate ALL credentials and complete the hardening below before
> any deployment** — even an internal pilot reachable by more than one person.
> Treat the stack as compromised the moment it leaves your laptop with the
> shipped defaults in place.

This guide is the bridge between the laptop bring-up in [RUNBOOK.md](RUNBOOK.md)
and a real deployment. It is **not** a turnkey production manifest — this
project is a pilot / alpha reference implementation, not production-ready
software. Use it as a hardening checklist for the environment you build around
the application.

---

## 1. Rotate every credential

Every secret below ships as a **DEV ONLY** default. None is safe. Generate a
strong, unique value for each and supply it through your secret manager (Vault,
SOPS, Docker/Kubernetes secrets, cloud KMS) — **not** by editing a committed
file. The shipped values live in `.env.example` / `docker-compose.yml`; copy to
a gitignored `.env` (or inject at runtime) and override.

Generate strong values, e.g.:

```bash
openssl rand -base64 36      # passwords / client secrets
openssl rand -hex 32         # opaque tokens (metrics token)
```

| Credential | Default (DEV ONLY) | Where it lives | How to rotate |
|---|---|---|---|
| **Keycloak bootstrap admin password** | `admin_dev_pw` (`KEYCLOAK_ADMIN_PASSWORD`) | `.env` → compose `keycloak` (`KC_BOOTSTRAP_ADMIN_PASSWORD`) | `openssl rand -base64 36`. The bootstrap admin is meant to be temporary — after first boot, create a named admin in Keycloak and disable/remove the bootstrap account. |
| **Keycloak admin username** | `admin` (`KEYCLOAK_ADMIN`) | `.env` → compose `keycloak` | Use a non-default username; never leave it as `admin`. |
| **Realm client secret — `gateway-admin`** | `gateway_admin_dev_secret` | `infra/keycloak/aml-demo-realm.json` (`clients[].secret`) **and** `.env` `KEYCLOAK_ADMIN_CLIENT_SECRET` | Set a new confidential-client secret in Keycloak (or the realm import) and mirror it in `KEYCLOAK_ADMIN_CLIENT_SECRET`. Empty secret disables the `/admin/users` surface (503). |
| **Realm client secret — `core-ingest`** | `core_ingest_dev_secret` | `infra/keycloak/aml-demo-realm.json` (`clients[].secret`) | Rotate in Keycloak; hand the new secret to ingest integrators out-of-band (see [INTEGRATION.md](INTEGRATION.md)). The gateway does not read it. |
| **Demo user passwords** | `demo1234` for `analyst1` / `manager1` / `auditor1` / `admin1` | `infra/keycloak/aml-demo-realm.json` (`users[].credentials`) | **Delete the demo users entirely** for production and provision real accounts via the admin console / your IdP. If you must keep any, set strong, per-user, non-temporary-false credentials. |
| **Operational Postgres password** | `aml_dev_pw` (`POSTGRES_PASSWORD`, user `aml`) | `.env` → compose `postgres`; also embedded in `DATABASE_URL` | `openssl rand -base64 36`. Update `POSTGRES_PASSWORD` **and** `DATABASE_URL` (and the Metabase datasource password — see §4). |
| **MinIO root user / password** | `aml` / `aml_dev_pw` (`MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`) | `.env` → compose `minio` | Set a non-`aml` root user and a strong password. The gateway reads the same values as `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY`. Prefer a scoped MinIO service account over root for the gateway. |
| **Metabase admin password** | `Metabase_dev_pw1` (`METABASE_ADMIN_PASSWORD`, email `admin@vannor.local`) | `.env` → compose `metabase-init` | `openssl rand -base64 36`; set a real admin email. This account is created on first boot by the `metabase-init` sidecar. |
| **Metrics scrape token** | `metrics_dev_token` (`METRICS_TOKEN`) | `.env` → compose `gateway` **and** `infra/observability/prometheus/prometheus.yml` (`credentials:`) | `openssl rand -hex 32`. **Rotate both files together — they are one credential pair.** Prometheus does not expand env vars, so the token is written verbatim in `prometheus.yml`. Empty `METRICS_TOKEN` disables `/metrics` (404). |
| **OpenRouter / LLM API key** | empty (`OPENROUTER_API_KEY`) | `.env` only — **never** in DB or UI | Supply via your secret manager. Env-only by design. Empty key disables the assistant (everything else keeps working). For a fully on-prem deployment, point `OPENROUTER_BASE_URL` at a self-hosted OpenAI-compatible endpoint (vLLM / Ollama / LiteLLM). |
| **Keycloak DB password** | `keycloak_dev_pw` (`KEYCLOAK_DB_PASSWORD`) | `.env` → compose `postgres-keycloak` + `keycloak` (`KC_DB_PASSWORD`) | `openssl rand -base64 36`. Update both the DB and the `keycloak` JDBC env. |
| **Grafana admin password** *(obs profile)* | `grafana_dev_pw` (`GRAFANA_ADMIN_PASSWORD`, user `admin`) | `.env` → compose `grafana` | `openssl rand -base64 36`; set a non-`admin` user. |
| **ArangoDB root password** *(core profile)* | `arango_dev_pw` (`ARANGO_ROOT_PASSWORD`) | `.env` → compose `arangodb` | `openssl rand -base64 36`. Only relevant if you enable the `core` profile. |
| **ClickHouse password** *(core profile)* | `clickhouse_dev_pw` (`CLICKHOUSE_PASSWORD`, user `aml`) | `.env` → compose `clickhouse` | `openssl rand -base64 36`. Only relevant if you enable the `core` profile. |

After rotating realm secrets in `infra/keycloak/aml-demo-realm.json`, remember
Keycloak **only imports the realm when it does not already exist** in its
database — see the realm re-import note in [RUNBOOK.md](RUNBOOK.md). In
production, manage clients/users through the Keycloak admin API rather than
re-importing a checked-in realm file.

---

## 2. Dev-only flags to change

These flags are tuned for a single-laptop developer loop and are unsafe or wrong
for a deployment.

- **Keycloak `start-dev` → production mode.** The `keycloak` service runs
  `start-dev --import-realm` with `KC_HOSTNAME_STRICT=false`. `start-dev`
  enables an embedded dev profile (no TLS expectations, dev caching, relaxed
  hostname checks). For production use `start` with:
  - a real, fixed `KC_HOSTNAME` (your external Keycloak URL),
  - `KC_HOSTNAME_STRICT=true`,
  - TLS terminated for Keycloak (directly or at the edge with the proper
    forwarded-header / proxy settings),
  - a built/optimized image (`kc.sh build` step) instead of import-on-boot.
  Keep `KEYCLOAK_ISSUER` (browser-facing realm URL) consistent with the real
  hostname so issued-token `iss` matches what the gateway validates.

- **Elasticsearch security is disabled → enable it.** The `index` service sets
  `xpack.security.enabled=false` — **no TLS, no auth on the index.** Enable
  `xpack.security`, set credentials/API keys, enable TLS between yente and
  Elasticsearch, and never expose the ES port outside the internal network.

- **The uvicorn `--reload` / debug override is dev-only.** `docker-compose.override.yml`
  bind-mounts host source read-only, runs `uvicorn … --reload`, and sets
  `GATEWAY_LOG_LEVEL=debug`. Compose auto-loads this override file. **Do not
  deploy with it.** Run the base `docker-compose.yml` only (e.g.
  `docker compose -f docker-compose.yml …`, or omit the override entirely on the
  target), so the gateway runs the image's non-reload command at `info` log
  level. Run multiple workers behind the edge proxy for throughput.

- **`AUTH_ENABLED` must stay `true`.** The gateway honours `AUTH_ENABLED`; the UI
  honours `VITE_AUTH_ENABLED`. Setting either to `false` (or running **without
  Keycloak**) **disables authentication entirely** — `/screen`, `/me`, and the
  admin surfaces become open. The no-Keycloak escape hatch in the RUNBOOK is for
  local development only. Verify `AUTH_ENABLED=true` and that a real Keycloak is
  reachable in every non-dev environment.

- **MinIO over plain HTTP → TLS.** `MINIO_SECURE=false` uses unencrypted HTTP in
  dev. Set `MINIO_SECURE=true` and terminate TLS in front of (or on) MinIO.

- **Vite build-time URLs.** `VITE_METABASE_URL` (and any other `VITE_*`) are
  **baked into the UI image at build time**. Rebuild the analyst UI with the
  operator-reachable production origins; the dev default
  `http://localhost:3000` will not work for real users.

---

## 3. Hardening checklist

- [ ] **TLS / HTTPS termination at the edge.** Put a reverse proxy (nginx,
      Traefik, Caddy, or a cloud LB) in front of the analyst UI and gateway and
      terminate TLS there. Every browser-facing URL — UI, gateway, Keycloak
      issuer, Metabase — must be HTTPS. Redirect HTTP→HTTPS. Set HSTS.
- [ ] **Network isolation.** Only the UI and gateway (behind the proxy) should
      be reachable. **Do not publish** the host ports for Postgres, Elasticsearch,
      yente, MinIO (API + console), Redis, ArangoDB, ClickHouse, Prometheus,
      Loki, or Alloy. Keep them on the internal `aml-net` (or a private subnet /
      security group) with no host port mappings. The compose template publishes
      these for convenience — strip those `ports:` for production.
- [ ] **Backups + point-in-time recovery for Postgres.** The operational
      Postgres holds cases, alerts, audit/`admin_events`, history, and customer
      data — the system of record. Enable WAL archiving / continuous archiving
      (or a managed Postgres with PITR), take regular base backups, store them
      off-host and encrypted, and **test restores**. Also back up the MinIO
      buckets (watchlist imports, client/KYC documents) and the Keycloak realm
      DB.
- [ ] **Rate limiting at the edge.** This pilot runs a single gateway worker and
      a single-node Elasticsearch and is not built for high request volume.
      Apply rate limiting and request-size limits at the reverse proxy /
      API-gateway — especially on `/screen`, ingest endpoints, and the assistant
      WebSocket — to protect upstream yente/ES and contain abuse.
- [ ] **PII-at-rest encryption + data-retention policy.** Subject names, customer
      records, transactions, and uploaded KYC documents are sensitive PII.
      Enable encryption at rest for the Postgres and MinIO volumes (LUKS / cloud
      volume encryption / SSE) and for backups. Define and enforce a
      **data-retention / deletion policy** (how long screening history, alerts,
      closed cases, and documents are kept) consistent with your regulatory
      obligations. Note the application already keeps query strings out of access
      logs and the metrics path — preserve that invariant.
- [ ] **Read-only database role for Metabase.** The `metabase-init` sidecar
      registers the operational Postgres using the **`aml` superuser**
      credentials. For production, create a dedicated **read-only** Postgres role
      (e.g. `GRANT CONNECT` + `USAGE` + `SELECT` on the analytics tables/views,
      no write/DDL) and point Metabase at that role instead — BI should never
      hold write access to the operational store. Also move Metabase's own app
      database off the dev H2 file (`MB_DB_FILE`) onto a managed Postgres.
- [ ] **Log & secret hygiene.** Inject all secrets at runtime from a secret
      manager — never commit a populated `.env`, and keep it gitignored. Ship
      structured JSON logs (`GATEWAY_LOG_FORMAT=json`) to your log store with
      access controls and retention. Confirm secrets/tokens never land in logs;
      gate the Grafana/Prometheus/Loki UIs behind auth and the proxy. Rotate
      credentials on a schedule and immediately on suspected exposure.
- [ ] **Resource limits & availability.** Set container CPU/memory limits, run
      multiple gateway workers, and plan HA/replication for Postgres and
      Elasticsearch before relying on the platform — the pilot defaults are
      single-node.

---

## 4. Licensing — production needs a commercial OpenSanctions feed

The development stack screens against the **free, non-commercial** OpenSanctions
data, which is licensed **CC-BY-NC 4.0**. Any production or commercial
deployment requires a **commercial OpenSanctions license and delivery feed**
(`OPENSANCTIONS_DELIVERY_TOKEN` + the commercial manifest). Several bundled
infrastructure components also carry copyleft / source-available licenses
(Elasticsearch SSPL/ELv2, ArangoDB BUSL-1.1, Metabase / MinIO / Grafana / Loki
AGPL-3.0, Redis RSALv2/SSPL on 7.4+) that constrain commercial redistribution.

**Review [LICENSING.md](LICENSING.md) and obtain the required licenses before
deploying.**
