# 0002. Python-everywhere backend (FastAPI)

- Status: Accepted
- Date: 2026-06-03
- Deciders: Pilot team

## Context

The platform integrates **yente** (the OpenSanctions screening API), which is itself a FastAPI app,
and anticipates ML/analytics work downstream. A polyglot backend (Node/Go services beside Python)
would multiply toolchains, container base images, and the cognitive load on a small team — and split
the code agents must reason about across languages.

## Decision

**Every backend service is Python (FastAPI), async, served by uvicorn.** No Node/TS or Go in the
backend. The *only* JavaScript/TypeScript in the project is the React analyst UI. The supporting
stack is fixed: SQLAlchemy 2.x async + Alembic (`asyncpg`), Pydantic v2, ARQ for async jobs,
`python-statemachine` for case workflow, httpx for HTTP, `python-jose` for Keycloak JWTs, `uv` for
packaging (locked per service), pytest for tests.

## Consequences

- One language, one test framework, one packaging tool across the backend; shared idioms with yente.
- The boundary is a hard rule (`AGENTS.md`): proposing a non-Python backend service requires a new ADR
  superseding this one.
- Frontend stays the single exception (React/Vite/TS), explicitly fenced off in `apps/analyst_ui`.
- Trade-off accepted: where Go/Node might win on a specific workload, we prefer team-wide uniformity
  for this pilot.
