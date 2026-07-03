# 0007. Customer master, transaction monitoring, and a first-class Alert entity

- Status: Accepted
- Date: 2026-06-07
- Deciders: Pilot team

## Context

The screening slice models a *screened subject* (`ScreeningRun`) and a *case* opened from a sanctions
hit (`Case`), but it has **no concept of a bank customer, a transaction, or an alert**. The target
console (the full-system mockup) is built around exactly those three entities:

- **Customers** — a customer master (`CUST-…`, person/entity, branch, risk band, onboarding state)
  drives the Customers list, the Onboarding Gate ("no customer activated without a screening
  decision"), and the per-customer risk mix on the Command Center.
- **Transactions** — an ingested transaction store is the substrate the Monitoring engine ("The
  Brain") runs typology rules over (Structuring, Velocity, High-risk cross-border).
- **Alerts** — the mockup separates an **Alert Inbox** (severity / typology / source, e.g. *Sanctions
  Hit*, *Structuring*, *PEP*) from **Cases**. Today the gateway collapses both into `Case`, generated
  only from a manual screen. The dashboard's "247 open alerts" has nothing behind it.

These three are foundational: most of the empty mockup screens trace back to their absence. This ADR
introduces them as the next backend increment (gaps 1–3 of the mockup gap analysis), staying inside
the mission (on-prem, open-source, license-clean, boring/observable) and the existing architecture
boundaries.

## Decision

Add four tables and three route groups to the gateway. Schema lands as **Alembic migration `0002`**
(ADR 0006); API models stay camelCase via `CamelModel`.

### 1. Customer master (`customers`, `customer_events`)

- `Customer` — `ref` (`CUST-000001`, seq-derived like `Case`), `name`, `schema` (Person/Company),
  `nationality`, `branch`, `birth_date`, `risk` band + `risk_score`, `status`
  (`pending` → `active` | `rejected` | `inactive`), and the onboarding linkage
  (`screening_run_id`, `screened_ts`).
- **Onboarding screening hook is mandatory.** `POST /customers` screens the subject through yente
  **before** the customer is usable (reusing `yente_client.screen` + `repository.record_run`, exactly
  like `/screen`). If screening cannot complete (yente down) the onboarding is **rejected `502` and no
  customer row is created** — this is how the "no onboarding without a screening decision" business
  rule is enforced by construction. A clean screen auto-activates the customer; any hit above the
  medium risk band leaves the customer `pending` and **raises an Alert** (source `onboarding`).
- `CustomerEvent` — append-only audit (`created` | `screened` | `decision` | `note`), mirroring
  `CaseEvent`. Promoting a `pending` customer to `active`/`rejected` is a **maker-checker disposition**
  (`POST /customers/{id}/decision`, manager-gated) and writes a `decision` event.

### 2. Transaction store + monitoring (`transactions`)

- `Transaction` — `ref` (source id, idempotency key), `customer_id`, `ts`, `amount`, `currency`,
  `direction` (`credit`/`debit`), `channel` (`cash`/`wire`/`transfer`/…), counterparty + country,
  `description`. Core-Banking / ISO 20022 ingestion is out of reach for the pilot (license + access),
  so ingestion is a **JSON batch endpoint** (`POST /transactions`) — the channel-integration
  stand-in. Ingest is idempotent per `ref`.
- **Monitoring rules are pure functions** (`app/monitoring.py`) over a customer's recent transactions,
  covering three regulator-relevant typologies that match the mockup's rule library:
  - **Structuring / Smurfing** — ≥ N cash credits each below the reporting threshold within the
    window.
  - **Velocity of funds** — > N transfers within the window summing over a threshold.
  - **High-risk cross-border** — a wire to/from a flagged jurisdiction.
  Thresholds live in `settings` (tunable; no hard-coded magic). Detections become **Alerts**
  (source `monitoring`), de-duplicated against an existing open monitoring alert of the same
  typology for that customer within the window.
- **Pipeline transport.** Ingest runs the monitor **synchronously inline** and is the tested contract,
  behind a thin enqueue seam (`app/queue.py`). This matches the repo's existing best-effort
  synchronous side-effect pattern (history on `/screen`). **ARQ + Redis** remains the chosen async
  backend (root contract): `REDIS_URL` is wired into config and Redis already runs in compose; moving
  the monitor onto an ARQ worker that calls the *same* `process_batch` function is a non-breaking
  fast-follow (a dedicated worker container), deferred from this change to keep the dependency surface
  and the fast gate stable.

### 3. First-class Alert entity (`alerts`)

- `Alert` — `ref` (`ALRT-0001`), `source` (`screening` | `monitoring` | `onboarding`), `typology`
  (`sanctions`/`pep`/`structuring`/`velocity`/`high_risk_country`), `severity`
  (`critical`/`high`/`medium`/`low`, score-banded), `score`, optional `customer_id` + `entity_id`,
  `detail` JSON (matched datasets / triggering txn ids / rule params), lifecycle `status`
  (`new` → `in_review` → `escalated` | `dismissed`), and `case_id` set on escalation.
- **Alerts are generated, not POSTed.** They come from the onboarding screen and the monitor; there is
  no public create endpoint. `GET /alerts` is the inbox (filter by status/severity/typology/customer);
  `POST /alerts/{id}/escalate` opens a `Case` (reusing `repository.create_case`, idempotent) and links
  it; `POST /alerts/{id}/dismiss` is a **manager-gated disposition** (closing an alert needs authority —
  mirrors maker-checker) recording the resolver + reason on the row.
- **Audit boundary (explicit pilot scope).** Escalation produces a `Case` with its full immutable
  `CaseEvent` trail; dismissal records `resolved_by` / `resolved_ts` / `resolution` on the alert. A
  dedicated append-only `alert_events` log (parity with `case_events`) is a documented fast-follow if
  auditors require per-alert immutability beyond the case trail.

### Dashboard wiring

`GET /analytics/summary` gains `open_alerts`, `alerts_by_typology`, `alerts_by_severity`,
`customers_total`, and `customer_risk` (high/medium/low/unscored) so the Command Center KPIs and the
"Customer Risk Mix" tile are server-backed rather than mock. Existing fields are unchanged (additive).

## Consequences

- **Unlocks ~80% of the empty mockup screens' data layer** (Customers, Onboarding Gate, Alert Inbox,
  the real dashboard KPIs) and gives Monitoring/Simulation a transaction substrate to build on.
- **Invariants preserved.** Auth required on every new data route (`401`); onboarding decision and
  alert dismissal are manager-gated (`403`). Screening completeness is untouched (onboarding screens
  the combined `all` dataset). The onboarding screen is *not* best-effort — a screening failure blocks
  onboarding (the rule is the point), which is the deliberate exception to "history write never breaks
  screening" (that still holds for `/screen` itself).
- **Schema evolves through Alembic** (`0002`), and `tests/test_migrations.py` `MODEL_TABLES` grows to
  the four new tables so drift stays caught.
- **Deferred (documented):** ARQ worker container; per-alert append-only audit log; dynamic
  (behaviour-driven) customer risk re-scoring; Perpetual KYC re-screening sweep. These are the natural
  next increments on top of this foundation.
