# Architecture Decision Records (ADRs)

Last reviewed: 2026-06-18

This log captures the **why** behind non-obvious, hard-to-reverse choices — the context a future
agent or engineer would otherwise have to reverse-engineer from code. ADRs are immutable once
`Accepted`; you supersede, you don't rewrite.

> Precedence (from `AGENTS.md`): code and tests are the source of truth for *behavior*; ADRs are the
> source of truth for *decisions*. An ADR never redefines a requirement — it records a choice and its
> trade-offs.

## When to write one (threshold)

Write an ADR when a choice is **costly to reverse** and **not self-evident from the code**:

- a technology or boundary choice (datastore, queue, auth provider, screening engine);
- a licensing / compliance constraint that shapes the build;
- a deliberate scope cut or "do it the simple way now, the right way later" call;
- anything you'd otherwise explain in a long PR comment that the next person will need again.

**Don't** write one for routine, easily-reversed choices (a function name, a local refactor, a test
helper). Those live in code review.

## Format

One file per decision: `NNNN-kebab-title.md`, numbered sequentially. Use the template below.

```markdown
# NNNN. <Title>

- Status: Proposed | Accepted | Superseded by [NNNN](NNNN-...md)
- Date: YYYY-MM-DD
- Deciders: <who>

## Context
<The forces at play — technical, compliance, licensing, the constraint that forced a choice.>

## Decision
<What we chose, stated plainly.>

## Consequences
<What this makes easy, what it makes hard, what we now owe (follow-ups). Trade-offs accepted.>
```

## Index

| ADR | Title | Status |
|----:|-------|--------|
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | Accepted |
| [0002](0002-python-everywhere-backend.md) | Python-everywhere backend (FastAPI) | Accepted |
| [0003](0003-free-opensanctions-no-commercial-feeds.md) | Free OpenSanctions data; no commercial feeds in dev | Accepted |
| [0004](0004-gateway-persistence-create-all-then-alembic.md) | Gateway persistence: create_all now, Alembic later | Superseded by [0006](0006-adopt-alembic-migrations.md) |
| [0005](0005-minio-object-storage-and-managed-watchlist.md) | MinIO object storage + managed local watchlist (CRUD/CSV now, reindex later) | Accepted |
| [0006](0006-adopt-alembic-migrations.md) | Adopt Alembic migrations (supersedes 0004) | Accepted |
| [0007](0007-customer-master-transaction-monitoring-alerts.md) | Customer master, transaction monitoring, and a first-class Alert entity | Accepted |
| [0008](0008-admin-user-lifecycle-and-service-account-ingest.md) | Admin user lifecycle via a Keycloak-admin adapter + service-account ingestion auth | Accepted |
| [0009](0009-unified-global-search.md) | Unified global search across all gateway entities | Accepted |
| [0010](0010-observability-structured-logs-metrics-readiness.md) | Observability: structured logs, Prometheus metrics, readiness probe, open-source telemetry stack | Accepted |
| [0011](0011-metabase-first-boot-provisioning.md) | Metabase first-boot provisioning via a one-shot REST sidecar | Accepted |
| [0012](0012-conversational-assistant-ws-openrouter.md) | Conversational assistant: WebSocket chat, OpenRouter-compatible provider adapter, admin-configured model | Accepted |
| [0013](0013-executive-bi-link-out-not-embedding.md) | Executive BI: starter dashboards via REST, surfaced by link-out (not paid embedding) | Accepted |
| [0014](0014-client-document-uploads.md) | Client/KYC document uploads: polymorphic `documents` table, stream-through-gateway (not presigned), MIME-sniff, no AV/no-delete in pilot | Accepted |
| [0015](0015-in-app-docs-and-feature-explorer.md) | In-app documentation viewer + feature explorer (build-time docs snapshot) | Accepted |
| [0016](0016-graph-network-link-analysis.md) | Graph / network link analysis over a shared-counterparty graph (pure Python, not ArangoDB) | Accepted |
| [0017](0017-configurable-monitoring-rules-and-simulation.md) | Configurable monitoring rules + historical simulation ("The Laboratory"), sandbox-only v1 | Accepted |
