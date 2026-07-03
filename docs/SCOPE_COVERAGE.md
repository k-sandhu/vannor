# SCOPE COVERAGE

Last reviewed: 2026-06-24

Maps this repo against the proposal's 8 modules. This pass implements a **screening vertical
slice**, not the whole platform.

> For a **granular, checkbox-level** feature list (every proposal feature marked
> implemented / partial / planned), see [FEATURE_CHECKLIST.md](FEATURE_CHECKLIST.md).

| # | Proposal module | This repo | State |
|---|---|---|---|
| A | Integration Hub | Gateway: JWT-protected `/screen` (proxy → yente) + `/me`, **+ persisted screening history** (SQLAlchemy async / Postgres, **schema versioned by Alembic**) **+ a JSON transaction-ingest endpoint** (`/transactions`, idempotent per `ref`) feeding monitoring, documented for `core-ingest` service-account feeds with an admin manual-ingest fallback. **+ a cross-entity structured query** (`POST /query`, issue #301): one predicate that inner-JOINs payments to their owning customer so the canonical AML cut — cash > 10k to high-risk countries for high-risk **or PEP/sanctions-flagged** customers in a window — is expressible across both tables (impossible on the per-table list endpoints); bounded AND-ed range/set predicates, a true match total, paged, role-floored, **migration-free**. Core-Banking/ISO ingest + ARQ worker not yet (inline today). | 🟡 partial (+history +ingest +query) |
| B | Screening Engine ("The Shield") | **yente + OpenSanctions free data + custom local blacklist, combined as `all`** + a **managed Watchlist Manager** (gateway `/watchlist*`: CRUD + bulk CSV upload with dry-run preview, change-log audit, MinIO provenance; manager-gated). Edits not yet pushed to the live index (M2). | ✅ working (dev data) |
| C | Monitoring Engine ("The Brain") | **Transaction store + 3 pure typology rules** (structuring, velocity, high-risk cross-border) run on ingest → **first-class `Alert`s** (deduped); thresholds tunable. **+ payment-party interdiction (issue #295):** each payment's counterparty is screened against the sanctions dataset at monitoring time → a `sanctions_counterparty` **interdiction alert** with manager-gated **hold/release adjudication** (an explicit hold state machine; release records a false-positive rationale). **Fails closed** — a screening outage raises a high-severity mandatory-review alert (never silently cleared) and is surfaced on the ingest result; the held/released/flagged state is reflected on `GET /transactions` (`interdictionStatus`). `GET /transactions` supports monitoring filters and returns `alertIds` so flagged rows link back to alert/case context. Runs inline (ARQ/Redis seam ready). **+ graph / network link analysis (issue #315, ADR 0016):** the **shared-counterparty graph** built over the customer master + transactions surfaces hidden links between accounts — two customers paying the same counterparty are linked even when they never transact directly (a funnel / fan-out). A pure engine (`app/graph.py`: connected components, BFS ego network, shortest path, funnel detection, transparent banded network risk) behind a read API (`GET /network/overview|/customers/{id}|/path|/{id}`, role-floored, **migration-free**) + a **Network analysis** UI screen (SVG link-analysis graph, ranked networks, ego drill-in, connection-path finder, profile deep-links), plus an **ingest signal**: a counterparty newly shared by ≥ `NETWORK_FUNNEL_MIN_CUSTOMERS` customers raises a `shared_counterparty_network` monitoring alert (deduped/grown, on `IngestResult.networkAlerts`). Realised in **pure Python over Postgres** at pilot scale, not the stubbed ArangoDB. **+ configurable rules + historical simulation ("The Laboratory", ADR 0017, sandbox-only v1):** a manager-editable rule store (`monitoring_rules`, params-validated, audited change log) where a rule is a *parameterized instance* of one of the 3 typologies, plus a **dry-run** `POST /monitoring/simulate` that replays a candidate ruleset over history (default 90 days) to predict alert volume and diff a **Champion/Challenger** — **writing no alerts**. Stored rules drive the simulation, **not** live ingest (which still runs the built-in defaults). **Out of slice:** real settlement-stop propagation to a core-banking feed (hold/release is alert adjudication only), batched/async counterparty screening (one yente call per distinct counterparty today), promoting a candidate ruleset to live, the Laboratory UI page, ArangoDB store / device-IP edges / community detection, and ML/behavioural scoring. (ADR 0007 + 0016 + 0017) | 🟡 rule engine + interdiction + graph + sandbox rules/sim (pilot) |
| D | Case Management | Analyst console (React/Vite, en/ar RTL) **backed by a gateway case API**: cases persist in Postgres, a `python-statemachine` lifecycle (open→in_review→escalated→confirmed/cleared), **server-enforced maker-checker**, decision-log notes, and case→screening-run traceability. **+ a customer master with an onboarding screening gate** (no activation without a screening decision; manager-gated activate/reject), **Customer→Cases filtering** through source alerts, and **a first-class Alert inbox** (escalate→case, manager-gated dismiss). **+ client/KYC document uploads** (PDF/JPEG/PNG attached to a customer or case, inline preview + download; ADR 0014). **+ case assignment / claim / reassign with Keycloak-validated assignee eligibility (must be an enabled `analyst_l1`/`manager_l2`) + a server-owned tiered SLA (`slaTier`/`slaDueTs`/`overdue`; critical 24h reachable from the match score) and an owner-based "Mine" worklist (issue #297).** **+ a bounded SAR/STR filing object off a confirmed case** (issue #296): auto-assembled narrative, statutory filing-deadline clock, and a manager-gated file/no-file decision — drafting + every edit + the decision are append-only, actor-attributed audit events. **+ a bounded CTR / threshold-currency-reporting slice** (issue #302, the OBJECTIVE-reporting pillar parallel to SAR): on transaction ingest the monitor aggregates each affected customer's same-business-day **cash per currency** (a dedicated SQL aggregate over the touched day(s) — no row cap, so a backdated or 501st cash txn still counts; currencies never summed) and, for any `(customer, business_day, currency)` aggregate that meets `CTR_THRESHOLD`, auto-creates/grows one CTR obligation with a statutory filing-deadline clock and a manager-gated file/exempt decision (append-only `CtrEvent` audit). **Out of slice:** live regulator transmission / exportable filing formats, an exemption register, a base-currency conversion policy, and continuing-activity linkage (all follow-ups). (ADR 0007) | 🟢 cases + customers + alerts + documents + assignment/SLA + SAR + CTR |
| E | Simulation & AI | **Conversational AML assistant (read-only Phase 1, ADR 0012 / epic #76)**: chat drawer and left-nav full-screen workspace over `/assistant/ws` (WebSocket, first-frame JWT auth); the LLM — behind an OpenAI-compatible adapter (OpenRouter default, on-prem endpoint via config) — only *proposes* calls into a read-only tool registry that re-applies RBAC, validates args and audits every attempt (`assistant_actions`, `source=assistant`); conversation history lists/resumes prior threads; model admin-configurable, key env-only. **+ a sandbox configurable monitoring-rule store + dry-run historical simulation (replay ~90 days → predicted alert volume, no alerts persisted) + Champion/Challenger diff (ADR 0017, "The Laboratory", backend-first — UI deferred).** Live shadow-execution / ML scoring untouched (ClickHouse still a stub). | 🟡 AI copilot + sandbox rules/sim (phase 1) |
| F | Identity & Security | Keycloak realm `aml-demo`: `analyst-ui` PKCE client, 5 roles, 4 demo users; gateway validates realm JWTs (JWKS); maker-checker role gate on case dispositions. **+ Admin user lifecycle (ADR 0008)**: `keycloak_admin.py` adapter, admin-gated `/admin/users` (onboard / disable+revoke-sessions / role assign) + a **Users & Roles** console screen, role-aware sidebar; **`core-ingest` service account** (client-credentials, role `ingest`) scoped to the feed routes; a role floor on all data routes. MFA/AD not yet (#40). | 🟢 SSO + JWT + RBAC + user admin |
| G | Reporting & BI | Gateway `/analytics/summary` (server-computed KPIs, risk mix, activity, case pipeline **+ open-alert counts by typology/severity + customer risk mix**) → UI Dashboard + **Analytics** page. **Metabase auto-provisioned on first boot (ADR 0011): admin login + operational Postgres registered as a data source by the `metabase-init` sidecar, plus 4 starter native questions + an "AML Executive Overview" dashboard authored via REST (ADR 0013). Surfaced by the admin-gated "Executive BI" UI page that links out to Metabase in a new tab — no embedding (paid feature; AGPL).** | 🟡 in-app analytics + Metabase dashboards (link-out) |
| H | Audit & Infra | **Immutable `CaseEvent` audit trail** (append-only) behind every case + an append-only **`WatchlistChange`** log + **`CustomerEvent`** onboarding/decision audit (ADR 0007) + **`AdminEvent`** user-lifecycle audit (ADR 0008) + **`Document` type=document events** on the owner for KYC uploads (ADR 0014). **MinIO** object storage holds raw CSV upload provenance **and client/KYC documents (`client-documents` bucket, ADR 0014)**. Redis running (ARQ seam wired, worker deferred). **`docs/INTEGRATION.md` + in-app Data Integration page** document the data feeds and include an admin-only manual transaction-ingest fallback. **Observability (ADR 0010): structured JSON logs + request-ID correlation, token-gated Prometheus `/metrics`, `/health/ready` readiness probe, compose `obs` profile (Prometheus + Loki + Alloy + Grafana, provisioned gateway dashboard); tracing deferred.** **Bounded in-app notification feed (issue #303): a derived, per-caller bell feed (`GET /notifications`) — assigned work, case SLA + SAR filing deadlines, held interdictions, escalations, critical alerts — anti-tipping-off scoped, migration-free (no persisted read/unread); email/SMS + real-time push deferred.** | 🟡 audit logs + object store + observability + in-app notifications |

## This slice's goal (delivered)
- ✅ Base `docker-compose.yml` — all services, Docker profiles, healthchecks, named volumes.
- ✅ yente + OpenSanctions **free** data wired and indexed.
- ✅ Custom local watchlist (`demo_local_blacklist`) screened alongside global lists.
- ✅ Gateway `/screen` proxying to yente with scored hits.
- ✅ Analyst UI: Keycloak login (PKCE) → a 16-screen console (Dashboard, Customers, Ad-hoc + Batch
  screening, Watchlist, Alerts, Cases, Transactions, Analytics, Executive BI, History, Assistant
  workspace, Users & roles, Data integration, Settings; + in-app Docs/Features viewers)
  (React/Vite/Tailwind, en/ar RTL) → gateway with bearer token; served by nginx with `/api` proxy.
- ✅ **Server-side persistence**: SQLAlchemy 2.x async + asyncpg (Postgres) / aiosqlite (dev), with the
  schema owned by **Alembic migrations** (applied on startup; a drift test keeps models ⇄ migrations in
  sync). Screening runs, cases and an immutable audit trail persist on the gateway; analytics computed
  server-side.
- ✅ **Case lifecycle**: `python-statemachine` workflow with server-enforced maker-checker
  (confirm/clear require `manager_l2`/`admin`) and an append-only `CaseEvent` decision log.
- ✅ Identity: Keycloak realm `aml-demo` (PKCE client, roles, demo users); gateway JWT validation
  + role gate on case dispositions.
- ✅ **Cross-entity structured query** (`POST /query`, issue #301): a `QueryRequest` predicate that
  inner-JOINs `transactions` ⋈ `customers` so a single filter spans both tables. Bounded AND-ed
  predicate set — transaction amount/currency/direction/channel/counterparty-country/date **and**
  customer risk band / nationality / status / **PEP / sanctions screening flags** (the flags filter
  the persisted rating-engine factor representation, NOT the risk band — a PEP can rate medium while a
  high-risk customer need not be a PEP). Returns a paged projection + a true match total; a query
  builder UI with saved + shareable (URL-hash) views and CSV export. **Migration-free**; composite
  join indexes, an OR/group predicate model, and find-similar are documented follow-ups.
- ✅ Tests: gateway `pytest` **351** (auth, screening, search, cases + state machine + maker-checker +
  audit, history + analytics, migrations, customers/transactions/monitoring/alerts +
  **payment-party interdiction incl. fail-closed-on-screening-error**, admin + role floor,
  assistant tools/provider/ws, client/KYC documents, Metabase provisioning, observability, live
  integration); analyst UI `vitest` **556** (api / App shell + routing / every data page incl.
  Customers/Alerts/Transactions/Cases/Watchlist / assistant workspace + admin / docs + features
  explorer / RTL / risk / csv / maker-checker gate). End-to-end verified live.
- ✅ `docs/LICENSING.md` — the production data + engine license gate.
- ✅ CLAUDE.md project scaffolding (root + gateway + analyst_ui) + AGENTS.md.

## Deliberately NOT in this slice (see the build brief)
ARQ worker container (monitoring runs inline; Redis seam ready) · Core-Banking / ISO 20022 ingest ·
dynamic behaviour-driven risk re-scoring · Perpetual KYC re-screen sweep · per-alert append-only audit
log · `packages/shared_py` · ArangoDB/ClickHouse real schemas (graph/network
analysis **IS** in — issue #315, ADR 0016 — but realised in pure Python over
Postgres, not on ArangoDB) · any ML · Keycloak MFA / Active-Directory federation (#40 — basic
user onboard/offboard + role assignment IS in, ADR 0008) ·
**operations/MIS follow-ups beyond the #297 assignment + #303 notification slices: out-of-band
notification channels (Email/SMS), server-side read/unread state, real-time push (the bell polls on
open), dedicated escalation/SLA-breach queues, and a gateway owner-roster endpoint (the assign UI
takes a typed username validated against Keycloak, not a picker list)** — case assignment / claim /
reassign with eligibility validation + a server-owned tiered SLA **IS** in (issue #297), a **bounded
in-app notification feed** (a derived, per-caller bell feed — assigned work, case SLA + SAR filing
deadlines, held interdictions, escalations, critical alerts; anti-tipping-off scoped, migration-free)
**IS** in (issue #303), and the **cross-entity structured query builder IS** in (issue #301,
`POST /query` — txn ⋈ customer join + bounded predicate set incl. PEP/sanctions flags + saved/
shareable views + CSV; its composite join indexes, an OR/group predicate model, and find-similar
remain deferred) ·
**SAR/STR + CTR transmission follow-ups: live regulator transmission / exportable filing formats
(XML/PDF), a CTR exemption register, a base-currency conversion policy, and continuing-activity
linkage** — the bounded SAR/STR *filing object* (draft, deadline clock, manager-gated file/no-file
decision with audit) **IS** in (issue #296), and the bounded **CTR / threshold-currency-reporting**
slice (same-day per-currency cash aggregation → obligation + deadline + manager-gated file/exempt
with audit) **IS** in (issue #302).

*(Alembic migrations — previously deferred — landed; see [ADR 0006](architecture/decisions/0006-adopt-alembic-migrations.md).
Customer master + transaction monitoring + first-class alerts landed; see [ADR 0007](architecture/decisions/0007-customer-master-transaction-monitoring-alerts.md).)*
