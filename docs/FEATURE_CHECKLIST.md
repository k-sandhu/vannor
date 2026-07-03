# Feature Checklist — AML Platform vs. Technical Proposal V3.1

This document enumerates the features described in **AML Technical Proposal V3.1**
(the pilot institution / local supervisory authority) and marks what is actually implemented in this
repository today. It is the authoritative "what's built vs. what's planned" map
(a more granular companion to [SCOPE_COVERAGE.md](SCOPE_COVERAGE.md)).

> This repo is a **working pilot / vertical slice**, not the full production platform.
> The proposal scopes a 36-week, 4-phase build; the slice here delivers Phase 1's
> screening + identity foundation **plus** an early, real Case Management / History /
> Analytics / Audit layer.

**Tracking — living document.** Last reviewed: 2026-06-24. This is a **tracked living document**:
when a feature's status changes, update its line here **and** the "Status at a glance" table in the
**same change** — it is part of the Definition of Done in AGENTS.md. It is listed
among the living documents in WORK_TRACKING.md; its higher-level companion is
[SCOPE_COVERAGE.md](SCOPE_COVERAGE.md). When you touch it, bump the `Last reviewed:` date above.

## Legend

- `- [x]` ✅ **Implemented** and exercised by tests and/or a live run.
- `- [ ]` … 🟡 **Partial** — a meaningful subset is built (details noted inline).
- `- [ ]` … ⬜ **Planned** — described in the proposal, not built in this slice.

Where useful, the **artifact** (endpoint / file / service) backing an implemented
feature is named so the claim can be verified.

---

## Status at a glance

| Proposal module | Status | Summary |
|---|---|---|
| A. Integration Hub ("The Hub") | 🟡 Partial | Gateway: JWT-protected `/screen` proxy + screening history **+ JSON transaction ingest** (`/transactions`), documented for service-account feeds with an admin manual-ingest fallback. No Core-Banking / ISO; ARQ worker deferred (monitor runs inline). |
| B. Screening Engine ("The Shield") | 🟡 Substantial | yente + OpenSanctions + local blacklist, fuzzy scores, ad-hoc + batch, **managed watchlist (CRUD + bulk CSV upload)**. No Dow Jones / Perpetual KYC; watchlist edits not yet pushed to the live index (M2). |
| C. Monitoring Engine ("The Brain") | 🟡 Pilot rules + interdiction + graph + sandbox lab | **Txn store + 3 typology rules (structuring/velocity/high-risk country) → first-class alerts** with filtered, read-only monitoring UI and transaction→alert linkage. **+ payment-party interdiction (issue #295):** counterparty sanctions screening at monitoring → `sanctions_counterparty` alert + manager-gated hold/release adjudication (explicit hold state machine), **fail-closed on screening error** (mandatory-review alert, surfaced on ingest), held/released/flagged state reflected on the transaction. **+ graph / network link analysis (issue #315, ADR 0016):** the shared-counterparty graph surfaces hidden links between accounts — a **Network analysis** screen (SVG graph, ranked networks, ego drill-in, path finder) over a pure read API, plus a `shared_counterparty_network` funnel alert raised at ingest. Realised in pure Python over Postgres, not the stubbed ArangoDB. **+ a sandbox configurable-rule store + historical simulation ("The Laboratory", ADR 0017): manager-tunable parameterized typology rules + a dry-run backtest that predicts alert volume — not yet wired to live ingest.** **Out of slice:** real settlement-stop propagation, batched/async screening, ArangoDB store, ML / behavioural scoring. |
| D. Case Management ("Control Center") | ✅ Core built+ | Server-side cases, state machine, maker-checker, immutable audit, RTL UI **+ customer master + onboarding gate + Alert inbox** (ADR 0007) **+ bidirectional case/history/customer traceability** **+ unified global search across all entities** (ADR 0009) **+ customer profile hub & case investigation brief/status-queues/printable case file** (UX #104/#105) **+ wayfinding IA (grouped collapsible nav, bell→Alerts), dashboard work queues, Dashboard/Analytics drill-through via URL hash params** (UX #108) **+ grouped work views across Transactions/Alerts/Customers/Cases (UX #100) and a grouped History investigation timeline with batch folding (UX #107)** **+ sticky/shareable filter bar with active-filter chips + URL state + tab counts (UX #103)** **+ in-app confirms (themed `ConfirmDialog`/`useConfirm` replacing `window.confirm`), skeleton loaders, "Requires manager" disabled controls, and "Updated Nm ago" freshness stamp + manual refresh** (UX #109) **+ scannable queue rows: urgency accents on critical/high rows + uniform keyboard/screen-reader-operable clickable rows (shared `clickableRowProps` + `:focus-visible` ring)** (UX #101/#110) **+ responsive layout polish: mobile drawer nav, route scroll reset, scoped sticky tables, fixed-grid collapse, and compact More filters toolbar** (UX #153/#200-#204) **+ contextual breadcrumb wayfinding trail across the investigation spine, sessionStorage-backed, hosted by SectionHeader (UX #199, Phase 1)** **+ client/KYC document uploads on customers & cases (PDF/JPEG/PNG, inline preview + download, append-only; ADR 0014)**. |
| E. Simulation & AI ("The Laboratory") | 🟡 Early | **Conversational AI copilot, read-only Phase 1** (WS chat over RBAC-gated tools, OpenRouter-compatible adapter, admin-configured model — ADR 0012, epic #76). **+ a sandbox configurable monitoring-rule store + dry-run historical simulation (replay ~90 days → predicted alert volume, no alerts persisted) + Champion/Challenger diff (ADR 0017, backend-first; UI deferred).** No live shadow-execution / ML scoring; ClickHouse still a stub. |
| F. Identity & Security | 🟢 Strong | Keycloak SSO (PKCE), 5 roles, gateway JWT validation, maker-checker gate, **admin user lifecycle (onboard/offboard/roles) + `core-ingest` service-account feed auth + role floor** (ADR 0008). No AD/MFA. |
| G. Reporting & BI | 🟡 Partial | In-app server-computed analytics/dashboards; **Metabase wired to the operational Postgres on first boot (ADR 0011) with starter questions + an executive dashboard authored via REST, surfaced by an admin-gated "Executive BI" link-out page (ADR 0013, issue #34)**. **First bounded SAR/STR slice (issue #296): a SAR draft object off a confirmed case, auto-assembled narrative, a statutory filing-deadline clock, and a manager-gated file/no-file decision with append-only audit.** **+ a bounded CTR / threshold-currency-reporting slice (issue #302): same-business-day per-currency cash aggregated on ingest → an auto-raised CTR obligation with a deadline clock and a manager-gated file/exempt decision (append-only audit).** Still out of slice: live regulator transmission / exportable filing formats (XML/PDF), a CTR exemption register, a base-currency conversion policy, and continuing-activity linkage. |
| H. Audit & Infrastructure | 🟡 Partial | Immutable case audit trail + watchlist change log; **MinIO object storage** for upload provenance; **observability: structured logs + request-IDs, Prometheus `/metrics`, readiness probe, Grafana/Loki/Alloy `obs` profile (ADR 0010)**. **+ a bounded in-app notification feed (issue #303): a derived, per-caller bell feed (`GET /notifications`) — assigned work, case SLA + SAR filing deadlines, held interdictions, escalations, critical alerts — anti-tipping-off scoped, migration-free (no persisted read/unread).** Out of slice: email/SMS channels, server-side read/unread state, real-time push (the UI polls; a `localStorage` seen-marker drives the dot). |

---

## Scope of Work (Proposal §3)

### A. Regulatory & Compliance
- [ ] ⬜ Full formal AML/CFT regulatory compliance — pilot demonstrates controls, not certified.
- [ ] 🟡 STR/SAR (Suspicious Transaction/Activity Report) generation — **bounded first slice (issue #296)**: a SAR draft object created off a **confirmed** case, an auto-assembled narrative from the case evidence, a statutory filing-deadline clock, and a **manager-gated file/no-file decision** recorded on the immutable case audit. No live regulator transmission, no exportable regulatory file format yet. *(`app/sar.py`, `app/sar_repo.py`, `POST|GET|PATCH /cases/{id}/sar`, `POST /cases/{id}/sar/decision`)*
- [ ] ⬜ Declaration of vendor/solution to the regulator (process, out of software scope).

### B. AML Functional Scope (the "three core modules")
- [x] ✅ **Sanctions & PEP Screening** — real-time name screening against global lists + local list. *(yente `/match`, gateway `/screen`)*
- [ ] 🟡 PEP detection — surfaced via OpenSanctions `topics` (e.g. `role.pep`); the rating engine emits a PEP FLAG factor at onboarding (distinct from the risk band) and the cross-entity query builder filters on it (`customerPep`, issue #301); no dedicated PEP case workflow yet.
- [ ] 🟡 **Transaction Monitoring** — pilot rule/typology engine (structuring, velocity, high-risk cross-border) over an ingested transaction store, raising first-class alerts; `GET /transactions` supports monitoring filters and annotates rows with `alertIds` for read-only UI flagging/detail. *(`app/monitoring.py`, `app/transaction_repo.py`, `POST|GET /transactions` — ADR 0007)*. No graph/behavioural/ML analysis.
- [ ] 🟡 **Customer Risk Rating** — a customer master with a screening-derived risk band set at onboarding. *(`app/customer_repo.py`, `Customer.risk`)*. **Dynamic, matrix-based, behaviour-driven** re-scoring not built.

### C. Alerts, Case Management & STR Handling
- [x] ✅ Generate alerts/cases from screening hits. *(`POST /cases`)*
- [x] ✅ **First-class Alert entity** decoupled from Case, generated by the onboarding screen **and** the transaction monitor; inbox with severity/typology/source filters; escalate→case; manager-gated dismiss. *(`app/alert_repo.py`, `GET /alerts`, `POST /alerts/{id}/escalate|dismiss` — ADR 0007)*
- [x] ✅ Defined workflow: review → escalation → closure. *(state machine: open→in_review→escalated→confirmed/cleared)*
- [x] ✅ Case management for investigation & tracking. *(Cases workbench + decision log)*
- [ ] 🟡 Export to CSV/Excel — screening results & batch results export to CSV; **audit-log export not yet**. *(`lib/csv.ts`)*
- [ ] 🟡 **SAR/STR filing object** — a Suspicious Activity Report drafted off a **confirmed** case: auto-assembled narrative from the case evidence (subject, why-flagged topics, source-alert typology, linked txn refs, customer context), a statutory filing-deadline clock (`SAR_FILING_WINDOW_MS`, default 30 days), and a **manager-gated file/no-file decision** with a required regulator reference (file) or rationale (no-file), all on the immutable case audit; drafting and every narrative edit are themselves append-only audit events attributed to the actor (issue #296). *(`app/sar.py`, `app/sar_repo.py`, `Cases.tsx` `CaseSarSection`)*
- [ ] 🟡 **CTR / threshold currency reporting** — the OBJECTIVE-reporting pillar parallel to the suspicion-driven SAR. On transaction ingest the monitor aggregates each affected customer's same-business-day **cash per currency** (a dedicated SQL `SUM`/`GROUP BY currency` over the touched day(s) — **no row-count lookback cap**, so a backdated cash txn or a same-day aggregate that only crosses the threshold past the 500th row is still detected; **currencies are never summed** — a mixed-currency cash day is independent per-currency legs). Any `(customer, business_day, currency)` aggregate that meets `CTR_THRESHOLD` (default 10,000) auto-creates — or idempotently grows — one CTR obligation with a statutory filing-deadline clock (`CTR_FILING_WINDOW_MS`, default 15 days) and a **manager-gated file/exempt decision** (required regulator reference on file, examined rationale on exempt) on an immutable `CtrEvent` audit; the ingest result surfaces the count to the operator (issue #302). *(`app/ctr_repo.py`, `GET /ctr`, `POST /ctr/{id}/decision`, `Ctr.tsx`)*
- [ ] ⬜ STR/CTR **exportable regulatory formats** (XML/PDF) and **live regulator transmission** — out of slice; the SAR/CTR objects above track status + reference only. Also out of slice: a **CTR exemption register**, a **base-currency conversion policy** for cross-currency cash days, and **continuing-activity linkage**.

### D. Integration Requirements
- [ ] ⬜ Core Banking System integration.
- [ ] ⬜ Transaction-channel integration.
- [ ] ⬜ Dow Jones feed integration *(license-blocked; placeholders only — see [LICENSING.md](LICENSING.md))*.

### E. Deployment & Technical Constraints
- [x] ✅ On-premise / self-hosted only (Docker Compose; no managed cloud). *(`docker-compose.yml`)*
- [x] ✅ Arabic **and** English UI with RTL. *(i18next en/ar, `<html dir>` flip)*
- [x] ✅ Cloud AML explicitly out of scope (honoured).

### F. Audit, Compliance & Controls
- [x] ✅ Audit trail of case actions (who/what/when). *(`CaseEvent`, append-only)*
- [ ] 🟡 Full audit trail of **all** user actions — case actions covered; screening/login actions not yet aggregated into one audit store.
- [x] ✅ Business rule: **no case disposition without role authority** (maker-checker enforced server-side).
- [x] ✅ Business rule: **"no onboarding without screening"** — `POST /customers` screens first; a screening failure blocks onboarding (502) and no customer is created. *(`app/customer_repo.py`, ADR 0007)*. A live Core-Banking onboarding hook is still future.
- [ ] 🟡 Business rule: "all transactions monitored" — every ingested transaction runs the monitoring rules; ingestion is a JSON batch (no live Core-Banking feed yet), with manual admin ingest moved to Data Integration and the Transactions screen kept read-only. *(`POST /transactions`, `apps/analyst_ui/src/pages/Integration.tsx`, `Transactions.tsx`)*
- [ ] ⬜ Business rule: "risk scores updated automatically" — risk is set at onboarding (static); dynamic re-scoring not built.

### G. Reporting & Management Oversight
- [x] ✅ Operational/management dashboard with AML KPIs. *(UI Dashboard + Analytics page; gateway `/analytics/summary`)*
- [ ] ⬜ Daily alerts-tracking report (formal/scheduled).
- [ ] ⬜ Monthly STR report.
- [ ] ⬜ Monthly risk-rating report.

---

## Core Component Modules (Proposal §4.3)

### A. Integration Layer — "The Hub"
- [x] ✅ Central API gateway between clients and AML engines. *(FastAPI gateway)*
- [x] ✅ Health/liveness + service info. *(`/health`, `/`)*
- [x] ✅ Caller identity echo (username, roles, is_manager). *(`/me`)*
- [ ] ⬜ ISO 20022 / ISO 8583 native ingestion.
- [ ] 🟡 Parallel broadcasting to Screening **and** Monitoring — both paths exist (`/screen`, `/transactions`→monitoring); a single broadcast fan-out from one ingest event is not yet unified.
- [ ] ⬜ TLS 1.3 termination *(dev uses plain HTTP via nginx; TLS is a deployment concern)*.
- [ ] 🟡 Bi-directional ID synchronisation — transactions carry a source `ref` (idempotency key); a returned Detection-UUID handshake is not formalised.
- [ ] 🟡 Async job queue (ARQ/Redis) for ingestion — `REDIS_URL` wired + a `queue.submit_ingest` seam; the monitor runs **inline** today, the dedicated ARQ worker container is deferred (ADR 0007).

### B. Screening Engine — "The Shield"
- [x] ✅ Real-time fuzzy name matching against global watchlists. *(yente + Elasticsearch)*
- [x] ✅ OpenSanctions data (UN/OFAC/EU consolidated via OpenSanctions `default`). *(free, non-commercial — see LICENSING.md)*
- [x] ✅ Similarity score 0–100% shown per hit, sortable/filterable. *(score chips, risk bands, min-score filter)*
- [x] ✅ Custom **local** blacklist screened with the same algorithms, combined as `all`. *(`infra/yente/local_blacklist.json`, `manifest.yml`)*
- [x] ✅ Ad-Hoc Screening portal (manual queries). *(UI Screening screen)*
- [x] ✅ Entity detail view (aliases, DOB, nationality, …). *(gateway `properties` passthrough + UI detail drawer)*
- [ ] 🟡 Multi-attribute matching — Name + DOB + Nationality supported; **Mother's Name secondary attribute not** supported. *(yente weighted scoring)*
- [ ] 🟡 Arabic name handling — yente/Elasticsearch provide non-Latin & transliteration matching; **bespoke Arabic NLP tokenizers (Kunya/Nasab) not** custom-built.
- [ ] 🟡 Daily watchlist auto-update — `YENTE_AUTO_REINDEX=true` refreshes OpenSanctions free data; **Dow Jones SFTP delta not** wired.
- [ ] ⬜ Dow Jones Risk & Compliance feed.
- [ ] 🟡 **Custom Watchlist Manager UI** — add/edit/deactivate entries **and bulk CSV upload** with a validated dry-run preview, an immutable change log, and MinIO-stored upload provenance; all mutations are manager-gated (`manager_l2`/`admin`). *(gateway `/watchlist*`, UI Watchlist screen, [ADR 0005](architecture/decisions/0005-minio-object-storage-and-managed-watchlist.md))*. Pending: Excel parsing and **pushing edits to the live yente index** (M2 dynamic feed + reindex — deferred).
- [ ] ⬜ Perpetual KYC / delta batch re-screening of the full customer base.
- [x] ✅ Offline operation — local indices, no PII leaves the network. *(self-hosted yente + ES)*
- [x] ✅ **Bonus: Batch screening** of many subjects with flag/clear + CSV export. *(UI Batch screen — beyond the proposal's ad-hoc portal)*

### C. Transaction Monitoring Engine — "The Brain"
- [ ] 🟡 Real-time behavioural transaction analysis — rules run synchronously on each ingest batch over a customer's recent transactions; monitoring review supports server filters, flagged alert badges, and a transaction detail drawer. *(`app/transaction_repo.py`, `apps/analyst_ui/src/pages/Transactions.tsx`)*. Streaming/real-time + behavioural baselining not built.
- [ ] 🟡 Typology processor — **Structuring/Smurfing, Velocity, High-risk cross-border** implemented as pure rules → deduped alerts; Dormant-account activation not yet. *(`app/monitoring.py`)*
- [ ] 🟡 **Payment-party interdiction (sanctions screening at monitoring)** — each payment's counterparty is screened against the sanctions dataset at ingest → a `sanctions_counterparty` **interdiction alert** (deduped per customer+counterparty in-window), with **manager-gated hold/release adjudication** (an explicit hold state machine: hold only from an open pre-escalation status, never from `escalated`/terminal; release records a false-positive rationale). **Fails closed** — a yente outage raises a high-severity mandatory-review alert (`detail.screeningFailed`/`interdiction_unscreened`, surfaced as `IngestResult.screeningFailures`), never silently cleared. The held/released/flagged state is reflected on `GET /transactions` (`interdictionStatus`) and surfaced in the UI. **Out of slice:** real **settlement-stop propagation** to a core-banking feed (hold/release is alert adjudication only — there is no settlement system in this slice), and **batched/async** counterparty screening (one yente call per distinct counterparty today; the ARQ seam is the documented follow-up). *(`app/transaction_repo.py`, `app/alert_repo.py`, `POST /alerts/{id}/hold|release`, `apps/analyst_ui/src/pages/{Alerts,Transactions}.tsx` — issue #295)*
- [ ] 🟡 Configurable rules editable by AML users without vendor support — **a manager-editable rule store** (`monitoring_rules` + append-only `monitoring_rule_changes`, ADR 0017): a rule is a *parameterized instance* of one of the 3 typologies (thresholds / window / severity / score), manager-gated CRUD with an audited change log, params-validated (422 on bad params/typology). **Sandbox-only v1** — stored rules drive the *simulation* surface, **not** live ingest (which still runs the built-in defaults, byte-for-byte unchanged); promoting a ruleset to live + an in-app rule-authoring UI are documented follow-ups. *(`app/rule_repo.py`, `app/monitoring_rules.py`, `GET|POST /monitoring/rules`, `PATCH /monitoring/rules/{id}`, `POST /monitoring/rules/{id}/enable|disable`)*
- [x] 🟡 **Graph analysis of hidden entity relationships** — the **shared-counterparty graph** built over the customer master + ingested transactions: two customers paying the same counterparty are *linked* even when they never transact directly (a funnel / fan-out — the proposal's "surface hidden links between accounts"). A **pure** engine (`app/graph.py`: connected components, BFS ego network, BFS shortest path, funnel detection, transparent banded network risk) + a read API (`GET /network/overview|/customers/{id}|/path|/{id}`, role-floored, migration-free) + an **ingest signal**: a counterparty newly shared by ≥ `NETWORK_FUNNEL_MIN_CUSTOMERS` customers raises a `shared_counterparty_network` monitoring alert (deduped/grown, surfaced on `IngestResult.networkAlerts`). UI: a **Network analysis** screen (SVG link-analysis graph, ranked networks, customer ego drill-in, connection-path finder, deep-links to profiles). Realised in pure Python over Postgres at pilot scale rather than on the stubbed **ArangoDB** (ADR 0016 — ArangoDB, device/IP edges, community detection beyond components, and a windowed/streamed build are the documented follow-ups). *(`app/graph.py`, `app/graph_repo.py`, `app/routers/network.py`, `apps/analyst_ui/src/pages/Network.tsx` — issue #315)*

### D. Case Management & Risk Orchestration — "The Control Center"
- [x] ✅ Analyst workbench / worklist + case detail. *(UI Cases screen)*
- [x] ✅ Case lifecycle as an explicit state machine. *(`app/case_sm.py`, python-statemachine)*
- [x] ✅ Maker-checker: confirm/clear require manager (`manager_l2`/`admin`), **enforced server-side** (403) and mirrored in the UI. *(`POST /cases/{id}/status`)*
- [x] ✅ Decision log of status changes + notes. *(`CaseEvent` → `notes`)*
- [x] ✅ Immutable audit trail per case. *(append-only `CaseEvent`)*
- [x] ✅ Fully localized Arabic UI + RTL. *(i18next, logical CSS)*
- [x] ✅ Idempotent "open case from hit" per entity. *(also: idempotent "escalate alert → case" per alert)*
- [x] ✅ Investigation traceability across cases, history and customers — cases keep `screeningRunId`, History can jump to/open cases from stored hits, Cases can jump back to the original screening run, and `GET /cases?customerId=` powers Customer→Cases links through source alerts. *(`Case.screening_run_id`, migration `0005_case_screening_run`, UI History/Cases/Customers)*
- [x] ✅ **Customer master + onboarding screening gate** — `Customer` with a pending→active/rejected lifecycle; onboarding screens first (no activation without a screening decision); flagged customers stay pending + raise an alert; activate/reject is manager-gated. **UI: Customers screen** (list/onboard/detail + manager activate/reject). *(`app/customer_repo.py`, `/customers*`, `apps/analyst_ui/src/pages/Customers.tsx`, ADR 0007)*
- [x] ✅ **Case assignment / claim / reassign with eligibility validation + server-owned tiered SLA** (operations / MIS, issue #297) — `POST /cases/{id}/assign` sets the case owner: a **manager** (`manager_l2`/`admin`) may assign to any eligible analyst; an **analyst** may only *claim* a case (assign to themselves) when it is unassigned or already theirs (reassigning another's case → 403). The target is **validated against Keycloak** (the `keycloak_admin` adapter) — it must be a known, **enabled** user holding an owning business role (`analyst_l1`/`manager_l2`); a typo, a disabled account, or an auditor/admin-only/`ingest` identity is rejected (404 unknown / 422 not-eligible) so a case never silently leaves the analyst queues. Each assignment appends an immutable `CaseEvent type="assign"`. The **SLA is server-owned and tiered** (`CaseOut.slaTier`/`slaDueTs`/`overdue`, `repository._case_sla`): the tier is `critical` when the case's match score clears `alert_critical_threshold` (so a critical alert escalated to a case actually gets the 24h window, not a `high`-banded 48h), else it follows the risk band; windows are config (`CASE_SLA_{CRITICAL,HIGH,MEDIUM,LOW}_HOURS`, default 24/48/72/72h) and `overdue` is true only while the case is still active. UI: an owner-based **"Mine"** worklist filter plus a separate **"Opened by me"** affordance, and a manager assign / analyst claim control on the brief. Migration-free (SLA computed, owner already stored). *(`POST /cases/{id}/assign`, `app/keycloak_admin.py`, `apps/analyst_ui/src/pages/Cases.tsx`)*
- [ ] 🟡 Mandatory annotation on **every** status change — transitions are auto-logged with actor/timestamp, but a free-text comment is **not yet forced** on each transition.
- [x] ✅ **Client/KYC document uploads** — attach passport/ID/proof-of-address (PDF/JPEG/PNG, ≤10 MB, magic-byte sniffed) to a **customer or a case**, with inline preview + download so an analyst can judge suitability; append-only (no delete), every upload audited on the owner; bytes streamed through the gateway behind the role floor (not presigned). *(`Document` model, `app/document_repo.py`/`document_validation.py`, `/{customers,cases}/{id}/documents*`, `components/DocumentsPanel.tsx` — ADR 0014)*
- [x] ✅ Unified inbox across Screening **and** Monitoring — the `Alert` inbox carries both screening/onboarding and monitoring-sourced alerts, surfaced as **one UI worklist** (Alert Inbox screen: severity/typology/source filters, escalate→case, manager-gated dismiss). *(`GET /alerts`, `apps/analyst_ui/src/pages/Alerts.tsx`)*
- [x] ✅ **Unified global search** — one ⌘K topbar search over every entity type (customers, cases, alerts, watchlist, transactions, screening runs) with grouped results, true totals and per-record deep links. *(`GET /search`, `app/search_repo.py`, `components/GlobalSearch.tsx` — ADR 0009)*
- [x] 🟡 **Cross-entity structured query builder** (issue #301) — `POST /query` inner-JOINs `transactions` ⋈ owning `customers` so a single structured predicate spans both tables — the canonical AML cut "cash > 10k to high-risk countries for **PEP** customers in the last 30 days", impossible on the per-table list endpoints because a `Transaction` carries no risk/nationality. Bounded AND-ed predicate set: transaction amount (gte/lte/eq/between) / currency / direction / channel / counterparty-country IN {set} / date range; customer risk band IN {set} / nationality IN {set} / status / **PEP / sanctions screening flags**. The PEP/sanctions flags are **distinct from the risk band** (a PEP can rate medium while a high-risk customer need not be a PEP) — they filter the persisted rating-engine FLAG factor (`Customer.risk_factors` key membership, seeded at onboarding from the screening topics), no new column/index. Returns a paged transaction-projection + joined customer summary with a **true** match total; a query-builder UI with saved + URL-shareable views and CSV export; POST-not-GET so subject-shaped filters never hit access logs; role-floored (analyst/manager/auditor/admin; `ingest` → 403). **Deferred:** composite join indexes, an OR/group predicate model, find-similar. *(`app/query_repo.py`, `app/routers/query.py`, `QueryRequest`, `apps/analyst_ui/src/pages/Query.tsx` — migration-free)*
- [ ] ⬜ Dynamic risk scoring driven by live monitoring triggers *(risk is the screening-score band set at onboarding, static)*.

### E. Simulation & AI Engine — "The Laboratory"
- [ ] 🟡 **Bonus: Conversational AML assistant (NL copilot)** — chat panel in the console; the LLM only *proposes* tool calls against a **read-only registry** that re-applies RBAC from the caller's JWT, validates args (`extra="forbid"`) and audits every attempt append-only (`assistant_actions`, `source=assistant`); streamed over `/assistant/ws` (first-frame token auth); model admin-configurable at runtime, API key env-only. **Phase-3 UX shipped: conversation-history recall (list + resume past threads, reload-safe), discoverable launchers (labeled topbar button + `Ctrl/⌘ + /` + floating button + left-nav full-screen workspace with a visible Recent chats rail), and in-chat deep-links — a tool chip that resolves a record jumps to it (#137 / BF-10) and the record refs the assistant cites in prose are linkified (#195).** Phase 1 + Phase-3 UX of 3 — guarded mutations + confirm-before-mutate are Phase 2. *(`services/gateway/app/assistant/`, migration `0006_assistant`, `components/AssistantPanel.tsx`, `pages/AssistantWorkspace.tsx`, `lib/assistantLinks.ts`, `pages/AssistantAdmin.tsx` — ADR 0012, epic #76, issues #119/#195/#137/#213)*
- [ ] 🟡 **Champion/Challenger** (shadow-rule) testing — `POST /monitoring/simulate` with `compareTo` diffs a candidate ruleset against the live-default champion over the same history → a `(customer, rule_key)` added/removed delta (ADR 0017). Shadow-mode *live* execution (run a challenger alongside live ingest) is a follow-up. *(`app/simulation.py`)*
- [ ] 🟡 **Impact analysis (replay ~90 days of history against a proposed rule)** — `POST /monitoring/simulate` replays a candidate ruleset over a historical window (default 90 days) and predicts alert volume (by typology / severity, per-customer, sample txn refs) **without persisting a single alert** (dry-run; the no-writes contract is tested). A moving-anchor replay approximation (not a point-in-time re-run), honesty-noted in the result (ADR 0017). *(`app/simulation.py`, `app/monitoring.py` `evaluate(txns, ruleset)` / `default_ruleset()`)*
- [ ] ⬜ Containerized ML model hosting (Random Forest / XGBoost FP scoring). *(ClickHouse container is a stub)*

### F. User Management & Security Framework
- [x] ✅ Keycloak IAM with Single Sign-On (PKCE). *(realm `aml-demo`, `analyst-ui` client)*
- [x] ✅ Granular RBAC roles: `analyst_l1`, `manager_l2`, `auditor`, `admin`, `ingest`.
- [x] ✅ Maker-checker protocol enforced (L1 acts, L2 approves dispositions).
- [x] ✅ Gateway validates realm JWTs against JWKS. *(`app/auth.py`)*
- [x] ✅ Demo users (analyst1 / manager1 / auditor1 / admin1).
- [x] ✅ **User lifecycle admin (onboard/offboard/roles)** — admin-gated `/admin/users` API over a Keycloak-admin adapter (`app/keycloak_admin.py`, service-account auth, least-privilege realm-management roles) + the **Users & Roles** console screen; offboarding disables + revokes sessions (never deletes); append-only `admin_events` audit; role-aware sidebar. *(issue #84, ADR 0008)*
- [x] ✅ **Machine-to-machine feed auth** — `core-ingest` service account (client-credentials, realm role `ingest`) accepted **only** on `POST /screen|/customers|/transactions`; a role floor rejects role-less tokens on all data routes. *(issue #85, ADR 0008)*
- [x] ✅ **Data-integration guide** — `docs/INTEGRATION.md` + in-app **Data Integration** admin page (endpoints, auth, limits, idempotency, worked curl examples, role matrix, and admin-only manual transaction ingest with validation preview). *(issue #86, #98)*
- [ ] ⬜ Active Directory / LDAP federation. *(#40)*
- [ ] ⬜ Multi-factor authentication (MFA) for critical actions. *(#40)*
- [ ] ⬜ Hardened session management / enforced timeouts (beyond Keycloak defaults).

### G. Reporting & Business Intelligence (BI)
- [x] ✅ Executive/operational dashboards (KPIs: screens, candidates, open cases, high-risk; risk mix; activity; **+ open-alerts-by-typology & customer risk mix**, ADR 0007). *(UI Dashboard, gateway `/analytics/summary`)*
- [x] ✅ Dedicated Analytics screen (windowed metrics, risk distribution, **case pipeline**, high-risk rate). *(UI Analytics page)*
- [x] 🟡 Metabase BI — compose `bi`/`all` profiles, **auto-provisioned on first boot**: the `metabase-init` sidecar creates the admin login (`METABASE_ADMIN_*`), registers the operational Postgres as a browsable data source, **and authors 4 starter native questions (screening volume, open cases by status, alerts by typology & severity, customer risk) + an "AML Executive Overview" dashboard** (idempotent — looked up by name). Surfaced by the **admin-gated "Executive BI" UI page** which links out to Metabase in a new tab (no embedding — paid feature; AGPL). *(issues #120 + #34, [ADR 0011](architecture/decisions/0011-metabase-first-boot-provisioning.md) + [ADR 0013](architecture/decisions/0013-executive-bi-link-out-not-embedding.md); `scripts/metabase_provision.py`, `apps/analyst_ui/src/pages/BI.tsx`)*
- [ ] ⬜ Regulatory generation microservice (STR/CTR → regulator/FIU XML/PDF).
- [x] 🟡 Ad-hoc read-only SQL querying against an analytic store — via Metabase over the operational Postgres (starter native SQL questions seeded; analysts can write their own in Metabase). A dedicated analytic store (ClickHouse) is provisioned in compose but not yet wired as a Metabase source. *(ADR 0013)*

### H. Audit & Infrastructure Services
- [x] ✅ Immutable, append-only audit trail for cases (created/status/note). *(`CaseEvent`; no update/delete path)*
- [x] ✅ Append-only **customer onboarding audit** (created/screened/decision **+ document attachments**). *(`CustomerEvent`/`CaseEvent` `type=document`; no update/delete path — ADR 0007/0014)*
- [x] ✅ **Object storage for client/KYC documents** — raw PDF/JPEG/PNG bytes in MinIO (`client-documents` bucket), metadata + `sha256` in the `documents` table; **AV/malware scanning is out of pilot scope** (documented gap, route uploads through a sandbox in production). *(`app/storage.py`, `Document` — ADR 0014)*
- [ ] 🟡 Write-once audit storage — stored in Postgres (append-only by design); proposal specifies Elasticsearch "write-once". Alert lifecycle (escalate/dismiss) is recorded on the alert row + the linked case trail; a dedicated append-only `alert_events` log is a documented fast-follow.
- [x] 🟡 Notification service — **a bounded in-app slice is built** (issue #303): a derived, per-caller bell feed (`GET /notifications`, `app/notification_repo.py`) surfacing assigned work, case SLA + SAR filing deadlines, held interdictions, escalations, and critical alerts, each deep-linking to its record; **anti-tipping-off scoped** (SAR-subject items reach only the case owner + managers) and **migration-free** (computed from existing state, no persisted read/unread). **Still out of slice:** Email/SMS channels (Redis runs but is not used for notifications), server-side read/unread state, and real-time push — the UI polls on open and a `localStorage` seen-marker drives the unread dot.
- [x] ✅ **Production observability** — structured JSON logs with `X-Request-ID` correlation (uvicorn access log silenced: it leaked `/search?q=` subject PII), token-gated Prometheus `/metrics` (HTTP rate/latency by route template, yente latency, screening throughput, DB pool), `/health/ready` readiness probe wired into the compose healthcheck, and a compose `obs` profile (Prometheus + Loki + Alloy + Grafana with a provisioned **Gateway Overview** dashboard). Tracing deferred until a second backend service exists. *(issue #49, [ADR 0010](architecture/decisions/0010-observability-structured-logs-metrics-readiness.md); `app/observability.py`, `infra/observability/`)*

---

## Data Persistence — "Polyglot" Stack (Proposal §5.2)

- [x] ✅ **PostgreSQL** — operational store for cases / history / audit. *(SQLAlchemy 2.x async + asyncpg; SQLite for dev/standalone; **schema versioned by Alembic migrations**, applied on startup — [ADR 0006](architecture/decisions/0006-adopt-alembic-migrations.md))*
- [x] ✅ **Elasticsearch** — fuzzy matching index behind yente.
- [ ] 🟡 **ArangoDB** (graph) — container defined (`core` profile), **not used as a store**. The graph / network link-analysis capability it was meant to back is instead realised in **pure Python over Postgres** (the shared-counterparty graph; ADR 0016, issue #315) — moving the graph onto ArangoDB is a documented follow-up if it outgrows Postgres.
- [ ] 🟡 **ClickHouse** (OLAP analytic store) — container defined (`core` profile), no schema/usage.
- [x] ✅ **Redis** — running; `REDIS_URL` wired as the ARQ ingest-queue seam (`app/queue.py`). The transaction monitor runs inline today; the ARQ worker is the deferred fast-follow (ADR 0007). Tables `customers` / `customer_events` / `transactions` / `alerts` added via Alembic migration `0002`.
- [x] ✅ **MinIO** (S3-compatible object store) — watchlist bulk-upload provenance (raw CSVs) + reserved `watchlist-published` bucket for M2 snapshots. *(`app/storage.py`, compose `minio` service)*

## Infrastructure & DevOps (Proposal §5.4)

- [x] ✅ Containerized via **Docker Compose** with profiles + healthchecks + pinned images.
- [x] ✅ Repeatable local bring-up (`scripts/dev.ps1` / `make`), health + smoke checks.
- [x] ✅ Automated tests: gateway **pytest** (230 passing + live, incl. a **migration drift guard** + customers/transactions/monitoring/alerts + **admin user lifecycle & role-floor negative tests** + **document upload/list/download/validation/RBAC/tenancy, ADR 0014**) + analyst UI **vitest** (496, incl. Customers/Alerts onboarding-gate + escalate + maker-checker-dismiss + **Users & Roles / Data Integration / role-aware nav** + **DocumentsPanel upload/preview/download** + **docs/features explorer & docs-bundle drift guard**).
- [x] ✅ **In-app documentation & feature explorer** — the console serves every doc in `docs/` (Documentation page, `#/docs`) and a filterable, status-classified reading of *this* checklist (Features page, `#/features`), reached from a floating hover **help overlay**. Fed by a committed **build-time snapshot** of `docs/` (the analyst-ui image can't read `../../docs`), kept in lock-step by a **drift test**; both pages stay behind the app login. *([ADR 0015](architecture/decisions/0015-in-app-docs-and-feature-explorer.md); `apps/analyst_ui/scripts/gen-docs.mjs`, `src/pages/Docs.tsx`, `src/pages/Features.tsx`, `src/components/HelpOverlay.tsx`)*
- [ ] ⬜ **Kubernetes** orchestration / auto-scaling / self-healing.
- [ ] 🟡 CI/CD pipeline — a **GitHub Actions fast-gate** (`.github/workflows/ci.yml`) runs smoke + gateway pytest + UI vitest + `docker compose config` on every PR/push to `master`, mirroring `scripts/verify.ps1`; the **live gate** (real-stack HTTP) and full **CD** are not wired (the proposal specified self-hosted GitLab).

---

## Intentional deviations from the proposal stack

These are conscious engineering choices for the pilot, **not** gaps — recorded so the
checklist isn't misread (see root CLAUDE.md):

- **Backend runtime:** proposal says Node.js/Go; this repo is **Python/FastAPI everywhere**
  (unifies with yente, which is itself FastAPI, and with future ML work).
- **Workflow engine:** proposal says XState (TS); the gateway uses **`python-statemachine`**
  to keep the workflow server-side and authoritative.
- **Sanctions data:** proposal says Dow Jones; dev uses **OpenSanctions free/non-commercial**
  data only (production needs a commercial license — license-gated, see LICENSING.md).
- **Frontend matches the proposal:** React + Tailwind SPA with Arabic RTL. ✅

---

## Coverage by proposal phase

- **Phase 1 — Compliance Shield (Weeks 1–12):** 🟡 **largely delivered** — screening engine,
  local watchlist **with a manager-gated CRUD + bulk-CSV manager UI** (MinIO provenance, audit),
  ad-hoc portal, identity/SSO + RBAC, base case workflow with maker-checker, CSV export. Missing:
  Core-Banking ingest hooks, Dow Jones, Perpetual KYC, and pushing managed watchlist edits to the
  live yente index (M2 reindex — deferred fast-follow).
- **Phase 2 — Monitoring Core (Weeks 13–20):** 🟡 **started** — transaction store + ingest, 3 pilot
  typology rules (structuring/velocity/high-risk cross-border) → first-class alerts, customer master
  with an onboarding screening gate (ADR 0007), **payment-party interdiction (issue #295), and
  graph/network link analysis over a shared-counterparty graph (issue #315, ADR 0016 — pure Python,
  not ArangoDB)**. Missing: live transaction feed, dynamic behavioural risk scoring, ARQ worker.
- **Phase 3 — Integration, Reporting & Go-Live (Weeks 21–28):** 🟡 in-app analytics + bounded
  SAR/STR (issue #296) and CTR/threshold-currency-reporting (issue #302) filing objects;
  STR/CTR regulator export/transmission, dynamic risk scoring + production cutover not done.
- **Phase 4 — Simulation & AI (Weeks 29–36):** 🟡 **started** — a sandbox configurable
  monitoring-rule store + dry-run historical simulation (replay history → predicted alert volume) +
  Champion/Challenger diff (ADR 0017, backend). UI, live shadow-execution, and ML scoring not done.

---

*Last updated alongside the server-side case-management / history / analytics work.
Keep this file in sync when features land — it is the single source of truth for
proposal coverage.*
