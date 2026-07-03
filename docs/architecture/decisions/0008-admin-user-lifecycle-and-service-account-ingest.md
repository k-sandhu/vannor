# 0008. Admin user lifecycle via a Keycloak-admin adapter + service-account ingestion auth

- Status: Accepted
- Date: 2026-06-09
- Deciders: k-sandhu + coding agent (issues #84, #85, #86)

## Context

Users existed only in the static realm import (`infra/keycloak/aml-demo-realm.json`):
onboarding or offboarding an analyst meant editing JSON and recreating the Keycloak container.
The `admin` realm role was defined but hollow — it granted exactly what `manager_l2` grants
(`_MANAGER_ROLES`), so the platform had no administrative privilege tier at all.

Separately, the only authentication path for an external system (core banking, nightly batch
jobs) to push data into the ingestion endpoints was the **password grant with a human demo
user**. Direct Access Grants should be disabled on the public UI client before any real
deployment (issue #17), but there was no machine-to-machine auth story and no documentation
telling an integrator how to get data into the platform at all (issue #86).

Constraints in play:

- **Keycloak is an adapter boundary** (AGENTS.md): provider-specific code must stay behind one
  module, like `yente_client.py` does for yente. No Keycloak SDK — its admin REST API is plain
  HTTP and httpx is already here.
- **Audit invariant**: every lifecycle action must write an append-only event; offboarding must
  not destroy the trail.
- **No secrets in logs / no invented credentials**: the adapter must never log or echo
  passwords/tokens; dev secrets live in the realm JSON + `.env.example` under the `# DEV ONLY`
  convention (same tier as the existing `demo1234` users).
- Today every data route accepted **any** valid realm JWT regardless of roles, so a new
  service-account token would implicitly get access to cases, watchlist, alerts — far more
  than a feed needs.

## Decision

1. **`services/gateway/app/keycloak_admin.py` is the only place that talks to the Keycloak
   admin REST API.** It authenticates with **client credentials** on a new confidential
   `gateway-admin` client whose service account carries least-privilege `realm-management`
   roles (`manage-users`, `view-users`, `query-users`, `view-realm`) — **not** the master-realm
   bootstrap admin. Unconfigured (empty secret) → the admin endpoints return 503; Keycloak
   network failures → 502 (same convention as yente).

2. **Admin-gated user-lifecycle surface** (`admin` role only — the first real privilege
   separation from `manager_l2`): `GET/POST /admin/users`,
   `POST /admin/users/{id}/disable|enable`, `PUT /admin/users/{id}/roles`,
   `GET /admin/events`. **Offboarding = disable + revoke active sessions, never delete** — the
   identity (and its audit trail) must survive the person's departure. Assignable roles are
   whitelisted to the five business roles (`analyst_l1`, `manager_l2`, `auditor`, `admin`,
   `ingest`); the API refuses to touch Keycloak built-ins (no privilege escalation through
   `realm-management` composites). Every action appends an `admin_events` row (no
   update/delete path), mirroring `case_events`/`watchlist_changes`.

3. **Machine-to-machine ingestion auth**: a confidential `core-ingest` client (service account,
   client-credentials grant) whose service account holds a new realm role **`ingest`**.

4. **A role floor on data routes.** Authentication alone no longer suffices: data routes now
   require at least one *known* role. The floor is `analyst_l1 | manager_l2 | auditor | admin`;
   the three feed routes (`POST /screen`, `POST /customers`, `POST /transactions`) additionally
   accept `ingest`. An `ingest`-only token is rejected (403) everywhere else — least privilege
   for feeds. `/me` stays open to any authenticated principal (it only echoes the caller's own
   identity) and `/health` stays unauthenticated.

5. **The integration story is documented, not implied**: `docs/INTEGRATION.md` (per-feed
   endpoints, auth for humans and systems, idempotency, limits, worked curl examples) plus an
   in-app **Data Integration** page and a **Users & Roles** page under an admin-only nav group
   (the sidebar becomes role-aware). A demo `admin1` user (role `admin`) joins the realm import.

## Consequences

- Admins onboard/offboard users from the console; access ends at disable time (sessions
  revoked), not at token expiry. The trade-off of N+1 role lookups in `GET /admin/users` is
  accepted at pilot scale.
- A token with a fresh realm role but none of the known five now gets 403 instead of data
  access — an intentional tightening; new roles must be wired into the floor deliberately.
- The `ingest` service account is the auth prerequisite for the real core-banking feed (#39) and
  removes the last reason to keep ROPC enabled on `analyst-ui` (#17).
- The realm import now carries two dev client secrets (`# DEV ONLY`, same trust tier as the
  demo passwords); production deployments must rotate them (RUNBOOK).
- Re-importing the realm requires recreating the Keycloak DB volume (Keycloak only imports a
  realm it doesn't already have) — documented in the RUNBOOK.
- MFA and AD/LDAP federation remain out of scope here (issue #40).
