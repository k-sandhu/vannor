# 0001. Record architecture decisions

- Status: Accepted
- Date: 2026-06-03
- Deciders: Pilot team

## Context

This is an agent-driven repo: sessions start cold with no memory of prior reasoning. Decisions that
live only in a contributor's head — or are implied by code — get silently re-litigated or violated by
the next session. We need a durable, low-ceremony place for the *why*.

## Decision

We keep a log of Architecture Decision Records (ADRs), one Markdown file per decision, in
`docs/architecture/decisions/`, using the lightweight Nygard format (Context / Decision /
Consequences). The threshold and template are in [README.md](README.md). `AGENTS.md` routes
architecture changes here rather than into the contract.

## Consequences

- A new agent or engineer can read the decision history before changing a boundary.
- ADRs are immutable once `Accepted`; revisiting a decision means a new ADR that supersedes the old one.
- Small cost per significant decision; the smoke check asserts this log exists so it can't silently rot.
