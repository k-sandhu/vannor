# Known Limitations & Maturity

> **Status: pilot / alpha.** AML Platform is a **reference implementation** — a working,
> end-to-end vertical slice you can run, read, and learn from. It is **not a production-ready
> AML system**, and it is not certified or warranted for regulatory use. Read this page before
> evaluating, demoing, or planning a deployment.

This document is an honest, high-level summary of what is and isn't here, and of the gaps a
deployer would need to close before any production use. It complements — and does not replace —
[README.md](../README.md), [ARCHITECTURE.md](ARCHITECTURE.md), [LICENSING.md](LICENSING.md), and
the [Architecture Decision Records](architecture/decisions/). Where a limitation reflects a
deliberate design choice, the relevant ADR is linked.

---

## 1. It is a vertical slice, not a complete AML platform

The repository implements one coherent path through an AML workflow and stubs the rest:

- **Built and working:** sanctions/PEP **screening** (yente + OpenSanctions free data, plus a
  managed local watchlist), a **case-management** workflow (state machine, maker-checker,
  immutable audit), a **customer master** with an onboarding screening gate, a **transaction
  store** with a small **monitoring** rule set (structuring / velocity / high-risk cross-border)
  that raises **alerts**, plus history, analytics, unified search, and an analyst console.
- **Skeleton / partial:** transaction monitoring ships only three pilot typologies, run inline
  rather than on a dedicated worker; configurable rules and historical "what-if" simulation exist
  as a **sandbox-only** surface that does **not** change live alerting
  ([ADR 0017](architecture/decisions/0017-configurable-monitoring-rules-and-simulation.md));
  graph / network link analysis is a pilot-scale shared-counterparty view, not a full graph
  platform ([ADR 0016](architecture/decisions/0016-graph-network-link-analysis.md)).
- **Defined but stubbed / not started:** several components named in the architecture are present
  only as placeholders — for example the dedicated graph and analytics datastores, an async
  monitoring worker, and **regulatory report generation (STR/CTR)**, which cannot be built until
  the exact supervisory-authority report schema is obtained. See the component status table in
  [ARCHITECTURE.md](ARCHITECTURE.md).

If a capability matters to your evaluation, confirm it against the architecture status table and
the ADRs rather than assuming the full target system is present.

## 2. Data and licensing limits (the main production gate)

- The platform screens against **OpenSanctions free data, which is licensed for
  non-commercial use only** (CC-BY-NC 4.0). Development, evaluation, and demos are fine.
  **Operating it in production — e.g. at a bank — is commercial use and is not covered by the
  free license.** Production requires a commercial OpenSanctions license or an alternative
  commercial feed (e.g. Dow Jones, Refinitiv/LSEG World-Check), neither of which is wired in
  this repo.
- **Screening coverage is not compliance-signed-off.** OpenSanctions PEP data is substantially
  Wikidata-derived; coverage adequacy for your supervisory obligations is a compliance decision
  you must make before relying on it.
- **Arabic / non-Latin name matching is unverified.** The screening engine is tunable, but match
  quality on real customer data must be benchmarked before it is trusted — this is the single
  hardest screening sub-problem.
- Several **bundled infrastructure components** (Elasticsearch, ArangoDB, Metabase, MinIO,
  Grafana/Loki, Redis 7.4+) carry licenses that constrain a *resale / managed-service* model,
  even though none block internal on-prem use. The full breakdown and human action items are in
  [LICENSING.md](LICENSING.md).

> License notes throughout this repo are an engineering summary for planning, **not legal
> advice**. Verify current terms with each vendor and with counsel before procurement or
> distribution.

## 3. Scale and performance posture

The pilot is tuned for **demonstration and evaluation, not throughput**:

- It runs as a **single-worker, single-node** stack via `docker compose` on one host. There is no
  horizontal scaling, no clustering, no load testing, and no capacity sizing.
- Index sizing, Elasticsearch heap, and database tuning are **dev defaults / guesses** until real
  customer and transaction volumes are known. The first sanctions index alone takes ~15-20 minutes
  on a typical box (see [RUNBOOK.md](RUNBOOK.md)).
- The transaction monitor runs **inline with ingestion** rather than on an asynchronous worker, so
  it is not designed for high-volume real-time streams.

Do not extrapolate production performance from this configuration.

## 4. Operational gaps you must close before production

The stack ships with **development-grade** defaults. The items below are intentionally **not
included** and become **the deployer's responsibility**:

- **Security hardening.** No TLS by default, demo credentials and secrets in plain config, no
  secret rotation, Keycloak and Elasticsearch run in their development/non-hardened modes, and
  there is no API rate limiting or network-policy enforcement. All secrets, keys, and demo logins
  in this repo are **DEV ONLY** and must be replaced.
- **Data protection & retention.** There is **no PII-at-rest encryption, no data-retention or
  purge policy, and no formal data-classification handling** beyond keeping subject query strings
  out of logs. The pilot uses fabricated demo data only; handling real customer/PII data is out of
  scope as shipped.
- **Backups, DR, and high availability.** No backup, restore, replication, failover, or
  disaster-recovery story is provided for any of the datastores. The multi-database operational
  burden (backup / HA / patching / tuning) is yours to own on-prem.
- **Observability depth.** Structured logs, Prometheus metrics, readiness probes, and provisioned
  Grafana dashboards are included
  ([ADR 0010](architecture/decisions/0010-observability-structured-logs-metrics-readiness.md)),
  but **alerting/on-call, distributed tracing, SLOs, and audit/log retention** are not.
- **Pilot-grade flows.** Some user flows are intentionally simplified for the pilot — for example,
  managed watchlist edits do not yet re-index into the live screening engine (the deferred "M2"
  reindex, [ADR 0005](architecture/decisions/0005-minio-object-storage-and-managed-watchlist.md)),
  and uploaded documents are not virus-scanned
  ([ADR 0014](architecture/decisions/0014-client-document-uploads.md)).

A consolidated production-hardening checklist lives in **[DEPLOYMENT.md](DEPLOYMENT.md)**; treat it
as a prerequisite, not optional reading, before any non-demo deployment.

## 5. Roadmap & tracked work

Remaining work, known gaps, and feature requests are tracked publicly on the project's
**[GitHub issues](https://github.com/k-sandhu/vannor/issues)** and project board. This page
is a point-in-time snapshot; the issue tracker is the live source of truth for what is planned,
in progress, and done. Contributions and evaluation feedback are welcome.
