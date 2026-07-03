# 0013. Executive BI: starter dashboards via REST, surfaced by link-out (not paid embedding)

- Status: Accepted
- Date: 2026-06-13
- Deciders: Pilot team

> ADR numbers race across parallel agents. 0011 (Metabase first-boot provisioning) and 0012
> (conversational assistant) were the last accepted records on `master` when this was written, so
> this took **0013**. If a sibling PR also grabbed 0013, the later-merged one renumbers.

## Context

[ADR 0011](0011-metabase-first-boot-provisioning.md) wired Metabase into the stack and auto-registers
the operational Postgres as a data source on first boot, but left two gaps (issue #34, Module G):

1. **No dashboards were authored** — a fresh Metabase had a browsable schema but zero questions or
   dashboards, so "compose up and immediately exercise dashboards" still wasn't true.
2. **Nothing in the analyst UI surfaced BI** — an analyst had no in-product path to the deep,
   ad-hoc reporting Metabase provides.

Closing gap 2 raised a licensing question. The obvious UX is to **embed** a Metabase dashboard in
an iframe in the SPA. But:

- **Metabase OSS is AGPL-3.0** (see [docs/LICENSING.md](../../LICENSING.md)).
- **Signed/static embedding is a paid (Pro/Enterprise) Metabase feature.** Using it would violate
  AGENTS.md hard rule 2 (zero paid licenses in dev) and the LICENSING gate. *Public* (unsigned)
  embedding exists in OSS but requires turning the dashboard public — an unauthenticated, link-leak
  surface that is inappropriate for AML data.
- The same constraint already shaped ADR 0011: Metabase OSS has no config-file/serialization
  provisioning (also paid), so the **documented REST API is the only license-clean automation
  surface**.

## Decision

**Author the starter dashboards over the REST API, and surface BI in the UI by linking out — not
embedding.**

1. **Provisioning (extends ADR 0011).** `scripts/metabase_provision.py` now also authors, after the
   datasource step and idempotently (looked up by name first, so re-running `up` never duplicates):
   - a small set of **native SQL questions** (`POST /api/card`) over the operational Postgres —
     screening volume over time, open cases by status, alerts by typology & severity, customer risk
     distribution. They are **read-only SELECTs over the documented operational tables only**, using
     `to_timestamp(ts / 1000.0)` because the schema stores epoch **milliseconds**; and
   - one **executive dashboard** (`POST /api/dashboard` + `PUT /api/dashboard/{id}` to attach the
     cards). The set of questions + the dashboard name/description live in `STARTER_QUESTIONS` /
     `DASHBOARD_NAME` / `DASHBOARD_DESCRIPTION` and are unit-tested against a stub of the REST
     contract (no live Metabase needed; idempotency asserted).
2. **UI surface = link-out.** A new **admin-gated** "Executive BI" page (`apps/analyst_ui/src/pages/BI.tsx`,
   Reference group) lists the provisioned dashboard(s) with title + description and an **"Open in
   Metabase"** action that opens the dashboard in a **new tab** (`target="_blank" rel="noopener
   noreferrer"`). The Metabase base URL comes from `VITE_METABASE_URL` (DEV ONLY default
   `http://localhost:3000`). The page states plainly that BI opens in Metabase and is not embedded.
   There is no gateway endpoint enumerating Metabase content — the UI list mirrors the provisioner
   (the matched source-of-truth pair); adding a live enumeration would not change the link-out call.

## Consequences

- `docker compose --profile bi up` (or `all`) on a fresh volume now yields a working dashboard, not
  just a connected-but-empty Metabase. Module G's "dashboards authored" box is satisfied.
- **License-clean:** no paid Metabase feature is touched; the AGPL self-host stays unmodified; no
  data is made public. The link-out is a plain hyperlink — the SPA never embeds Metabase.
- **Access control** is layered: the UI page is admin-gated (ergonomics), and Metabase enforces its
  own login on the other side of the link (the analyst authenticates to Metabase directly). Fine-
  grained, role-based PII limits *inside* Metabase (the issue's "respect role-based PII limits")
  remain a Metabase-side configuration concern and are **not** done here — the starter questions are
  deliberately aggregate-only to avoid surfacing raw subject PII. Recorded as follow-up.
- **Dashboard deep-link is by id.** The executive dashboard is the first/only one provisioned on a
  fresh instance, so the UI links to `/dashboard/1`. If an operator authors many dashboards and the
  ids shift, the link could point elsewhere; a future improvement is to resolve the id via
  `GET /api/dashboard` at runtime (would need a gateway proxy to avoid exposing a Metabase session
  to the browser). Acceptable for the pilot link-out.
- We now own a few more REST calls against Metabase's `card`/`dashboard` endpoints; like ADR 0011
  they pin to what v0.51 serves and are covered by the stubbed unit tests in the fast gate, so a
  breaking Metabase upgrade is caught in tests, not at boot.
