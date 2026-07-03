# 0011. Metabase first-boot provisioning via a one-shot REST sidecar

- Status: Accepted
- Date: 2026-06-11
- Deciders: Pilot team

## Context

Metabase ships in the compose stack (`bi`/`all` profiles) as the deep-BI surface for Module G,
but it is an unwired stub (issue #120): it boots into an untouched setup wizard with **zero
datasets**, and nothing in the repo connects it to the operational Postgres where all screening,
case, customer, transaction, and alert data lives. That violates the mission's *reproducible*
adjective — "a developer runs `docker compose` and immediately exercises … dashboards" is not true
if a human must hand-click an admin account and a database connection into every fresh volume.

Two additional facts shaped the options:

- The pinned image `metabase/metabase:v0.51.0` **was never published** on Docker Hub (only
  `v0.51.0-beta`; the first stable tag of the line is `v0.51.1`, the last `v0.51.14`), so
  `--profile all up` failed with `manifest unknown` before Metabase could even start.
- Metabase OSS has **no env-var or config-file way to provision a data source**. Config-file
  provisioning (`config.yml`) and serialization import are **paid (Pro/Enterprise) features** —
  using them would violate the zero-paid-license-in-dev rule (AGENTS.md hard rule 2). The only
  license-clean automation surface is the **documented REST API** (`/api/setup`, `/api/session`,
  `/api/database`), which is what the setup wizard itself calls.

Options considered:

1. **Leave it manual, document the clicks** — not reproducible; every volume wipe re-incurs the
   manual setup; drifts from the "compose up and it works" contract.
2. **Pro/Enterprise config-file provisioning** — license-blocked in dev (paid feature).
3. **One-shot provisioning sidecar against the OSS REST API** — a small stdlib-only Python script
   in a pinned `python:3.12-alpine` container, gated by compose healthchecks, idempotent so
   re-running `up` is a no-op. Boring, observable, license-clean.

## Decision

Option 3. A `metabase-init` one-shot service (profiles `bi`/`all`) runs
`scripts/metabase_provision.py` (Python stdlib only — `urllib`, no new dependencies) after
`metabase` and `postgres` report healthy. The script, idempotently:

1. polls `GET /api/health` until Metabase answers `200` (bounded wait);
2. reads `GET /api/session/properties`; if first-boot setup is pending (`has-user-setup: false`)
   it completes it via `POST /api/setup` (setup token from the properties payload), creating the
   admin user from `METABASE_ADMIN_EMAIL` / `METABASE_ADMIN_PASSWORD` (DEV ONLY defaults in
   `.env.example`, real values gitignored in `.env`);
3. otherwise authenticates via `POST /api/session` with those same credentials;
4. lists `GET /api/database` and, if the operational Postgres is not already registered, adds it
   via `POST /api/database` (engine `postgres`, host `postgres:5432`, the `aml` database, reusing
   the `POSTGRES_*` env values) — Metabase then syncs the schema and the `aml` tables become
   browsable datasets.

Also decided here:

- **Repin to `metabase/metabase:v0.51.14`** — the latest stable patch of the 0.51 line (the
  intended 0.51.0 never existed). Stays a fixed pin per hard rule 5.
- **Metabase's own app-db stays the H2 file** in the `metabase_data` volume for dev (the
  `MB_DB_FILE` already in compose). Moving it to Postgres is a production concern; the stale
  `.env.example` note claiming it already lived in Postgres is corrected in this change.
- The sidecar **never logs secrets** (invariant 4): admin/datasource passwords go into request
  bodies only, never into stdout.

## Consequences

- `docker compose --profile bi up` (or `all`) on a fresh volume yields a working Metabase with the
  `aml` schema browsable — no wizard, no manual steps; volume wipes are cheap again.
- Re-runs are no-ops, so `up` is safe to repeat; the sidecar exits `0` (compose `restart: "no"`).
- The admin credential is a known DEV ONLY default unless overridden in `.env` — same posture as
  Grafana/Keycloak/MinIO dev credentials; production deployments must override it.
- We now own ~150 lines of provisioning code against Metabase's REST API; a major Metabase upgrade
  can change those endpoints (the script pins to what v0.51 serves and is unit-tested against a
  stub of that contract, so breakage is caught in the fast gate, not at boot).
- Dashboards themselves are still not provisioned here — Module G stays 🟡 (in-app analytics + a
  wired but dashboard-less Metabase). **Superseded by [ADR 0013](0013-executive-bi-link-out-not-embedding.md):**
  the same REST surface is now also used to author starter questions + an executive dashboard
  (license-clean, no paid serialization), and the analyst UI links out to them.
