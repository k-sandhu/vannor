# 0003. Free OpenSanctions data; no commercial feeds in dev

- Status: Accepted
- Date: 2026-06-03
- Deciders: Pilot team

## Context

Sanctions screening needs watchlist data. OpenSanctions offers a **free, non-commercial** dataset
that lets the whole stack run with zero paid licenses in development. A bank is a commercial user, so
production will require a paid OpenSanctions license and/or a commercial feed (e.g. Dow Jones). The
commercial-feed wiring is **blocked on a contract** and out of scope for the pilot. See
[../../LICENSING.md](../../LICENSING.md).

## Decision

- Dev screens against the **free OpenSanctions non-commercial** data only, combined with a local
  custom watchlist (`demo_local_blacklist`) into the `all` dataset that the gateway queries.
- **Do not wire Dow Jones or any commercial feed.** `DOWJONES_*` env vars stay as placeholders
  marked `# BLOCKED ON CONTRACT`. No commercial-feed SDK enters the dependency tree.
- The licensing gate is a non-negotiable invariant in `AGENTS.md`, not just documentation.

## Consequences

- The stack is fully runnable by any developer with `docker compose` and no procurement step.
- Going to production is a deliberate, licensed step — not something an agent can do accidentally.
- The smoke check asserts `DOWJONES_*` stays blocked and `.env.example` carries placeholders only, so
  the gate is mechanical, not just prose.
- Screening completeness in dev depends on the local blacklist always being in the `all` scope (see
  the screening-completeness invariant in `AGENTS.md`).
