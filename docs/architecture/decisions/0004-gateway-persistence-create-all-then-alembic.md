# 0004. Gateway persistence: create_all now, Alembic later

- Status: Superseded by [0006](0006-adopt-alembic-migrations.md)
- Date: 2026-06-03
- Deciders: Pilot team

## Context

The gateway persists screening history, cases, and an immutable audit trail (`CaseEvent`). The target
stack mandates SQLAlchemy 2.x async **+ Alembic migrations**. But during the vertical-slice pilot the
schema is still churning, and standing up Alembic adds migration ceremony to every model tweak. The
gateway also needs to run standalone (SQLite) for fast local iteration *and* against the operational
Postgres in compose.

## Decision

For the pilot, the gateway creates its tables on startup via SQLAlchemy `create_all` (`init_models()`
in `app/db.py`) — a deliberate stand-in for Alembic. Models avoid Postgres-specific types and store
timestamps as epoch-ms so the same models work on SQLite (standalone) and Postgres (compose).
`DATABASE_URL` selects the backend.

## Consequences

- Fast iteration: model changes need no migration during the slice.
- **Debt, explicitly owned:** before this leaves pilot, introduce Alembic and a real migration
  baseline. `create_all` does not handle schema evolution on existing data — a fresh start only.
  Tracked as a follow-up in [../../SCOPE_COVERAGE.md](../../SCOPE_COVERAGE.md) and
  ../../WORK_TRACKING.md.
- The "history write never breaks screening" invariant holds regardless of backend: persistence on
  `/screen` is best-effort.
- When Alembic lands, supersede this ADR.
