# 0017. Configurable monitoring rules + historical simulation ("The Laboratory")

- Status: Accepted
- Date: 2026-06-24
- Deciders: Pilot team

## Context

Two features from the AML Technical Proposal (`aml_breakdown.html`) were unbuilt:

- **Module C — "Analysts can edit rules without vendor support".** The three pilot typology rules
  (structuring / velocity / high-risk cross-border, ADR 0007) read their thresholds from env
  (`settings.struct_*` / `velocity_*` / `high_risk_countries`). There is no in-app rule store and no
  way for a compliance user to define or tune the checks run on transactions.
- **Module E — "The Laboratory": a Simulation Laboratory so compliance staff can test new rules
  against history before they touch live money** — *Champion/Challenger shadow testing* and *replay
  90+ days of history to predict alert volume*. Status: not started.

The owner asked to let users *determine the checks they perform on transactions and simulate them for
the past*. Two product decisions scope this first slice:

1. **Sandbox-only.** The rule store does **not** change live alerting. Live ingest keeps running the
   built-in defaults; the store + simulation are a *what-if / planning* surface. Promoting a stored
   ruleset to live is a deliberate follow-up.
2. **Backend-first.** This increment ships the rule store + simulation API + tests, exercised over
   HTTP. The "Simulation Laboratory" UI page is a separate follow-up issue.

## Decision

Add a **configurable monitoring-rule store** and a **dry-run historical simulation** to the gateway,
inside the existing architecture boundaries and the mission (on-prem, open-source, boring/observable).

### 1. A rule is a parameterized typology — not a DSL

A `MonitoringRule` is a *parameterized instance of one of the three known typologies*
(`structuring` / `velocity` / `high_risk_country`) — **never** a free-form rule language. This is the
honest, bounded surface: a manager tunes the thresholds, window, severity and score, and may run
several instances of a typology; they cannot author arbitrary logic. New typologies are a code change
(a new pure rule), exactly as before.

`MonitoringRule` (`monitoring_rules`) carries `rule_key` (UNIQUE slug), `name`, `typology`, `params`
(per-typology JSON), `severity`, `score`, `enabled`, `version`, and created/updated provenance.
Mutations are **manager-gated** and each writes an append-only `MonitoringRuleChange`
(`created | updated | enabled | disabled`) — mirroring the `WatchlistEntry` + `WatchlistChange`
managed-entity + audit pattern, and giving the maker-checker "checker" trail for a control change.
Schema lands as Alembic migration **0014** (ADR 0006); params are validated by a pure
`app/monitoring_rules.py` (positive thresholds, counts ≥ 1, ISO-2 countries, window ≤
`MAX_MONITORING_WINDOW_MS` = 90 days) → `422`.

### 2. The monitor is parameterized; live behaviour is unchanged

`app/monitoring.py` is refactored so each rule reads its thresholds/window/severity/score off a pure
`RuleConfig` instead of the global `settings`, and `evaluate(txns, ruleset)` runs an arbitrary
ruleset. A `default_ruleset()` reproduces the former hard-coded literals **byte-for-byte**, and live
ingest (`transaction_repo.ingest_batch`) passes exactly that. **Sandbox-only:** stored/edited rules
do not touch the live path — a fresh system, and an edited store, both alert identically to pre-0017.
There is therefore **no change to the `alerts` table** and no change to the live dedup. (Existing
`tests/test_transactions.py` is unchanged and green — the regression firewall.)

### 3. A dry-run simulation that writes nothing

`POST /monitoring/simulate` (role-floored — any analyst/manager/auditor, `ingest` → 403; a dry-run
writes nothing, so any investigator may run it) replays a **candidate** ruleset over historical
transactions in a window (default 90 days) and returns what *would* have fired: total distinct
alerts, by typology, by severity, a per-customer breakdown with sample txn refs, and the scanned
counts. The candidate is the enabled stored rules (`"stored"`), the built-in defaults (`"live"`),
specific stored `ruleIds`, or ad-hoc `configs`. A **Champion/Challenger** diff (`compareTo`, default
`"live"`) runs a champion ruleset over the same history and reports the `(customer, rule_key)` delta
(`added` / `removed`).

The no-writes contract is structural — the simulation calls only the pure `monitoring.evaluate`,
never `alert_repo`, and never commits — and asserted by a test (the alert inbox is unchanged after a
simulate). This is the "before they touch live money" invariant made executable.

**Replay is an approximation, stated honestly.** The live `_in_window` anchors on the latest
transaction; replaying a customer's whole history in one shot would only ever score the final window.
So the backtest steps a moving anchor across the customer's activity (per distinct timestamp, or per
day when very active) and merges overlapping detections to count *distinct* alerts. It applies the
candidate ruleset to past data (what Champion/Challenger wants); it is **not** a point-in-time re-run
of historically-live rules and it ignores the interdiction/CTR side effects. Those caveats — and any
truncation at `simulation_max_txns` — ride back in `SimulationResult.notes`.

### 4. Seeding

The store seeds the three built-in defaults on first read (lazily, and best-effort in the lifespan),
idempotent and **race-safe** under the multi-worker startup (issue #46): the UNIQUE `rule_key`
constraint — not the empty-check — is the guarantee, so a losing worker rolls back cleanly. A freshly
seeded store equals `default_ruleset()`, so simulating "stored vs live" shows a zero diff until a
manager edits a rule.

## Consequences

- **Compliance staff can author/tune the checks** (a curated candidate library) and **predict alert
  volume against history** — Modules C and E move from ⬜/🟡 to a real first slice — without any risk
  to live alerting (sandbox-only) and without a new dependency.
- **Invariants preserved.** Auth + role floor on every new route (401/403 tested); rule mutation is
  manager-gated; the change log is append-only; screening completeness, maker-checker, and
  "history-never-breaks-screening" are untouched (this governs *monitoring* typologies only, never
  the sanctions screen). The simulation persists nothing.
- **Schema evolves through Alembic** (`0014`); `tests/test_migrations.py` `MODEL_TABLES` grows by
  `monitoring_rules` + `monitoring_rule_changes` so drift stays caught.
- **Deferred (documented):** promoting a stored ruleset to **live** ingest (the sandbox→production
  switch); the **UI "Simulation Laboratory"** page (follow-up issue); per-rule windows wired into the
  *live* dedup; new typologies (dormant-account, etc.); ML false-positive scoring; moving very large
  backtests onto the ARQ worker. These are the natural next increments on top of this foundation.
