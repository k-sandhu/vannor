"""Admin: system & dependency health dashboard (issue #38, audit §5.2 / 8.4).

The unauthenticated ``/health/ready`` probe checks only the two hard runtime
dependencies (DB + yente) and deliberately exposes no detail — it must not leak
the dependency topology to anonymous callers. This router is the *operator's*
view behind the admin role floor: it probes every dependency (DB, yente,
Elasticsearch-via-yente, MinIO, Keycloak/JWKS, the Keycloak **admin** REST path,
the assistant provider config, and the migration head) with a short per-check
timeout and reports each as ``ok`` / ``degraded`` / ``down`` with a human
``detail`` + latency, plus an ``overall`` = the worst dependency. It closes
codebase finding 8.4 (readiness under-reports dependencies).

JWKS health and admin-token health are orthogonal — the admin REST path
(client-credentials, behind ``keycloak_admin``) is a distinct row so it can read
``down`` while JWKS reads ``ok``, instead of admin user management + case
assignment 502-ing behind a green board.

Best-effort by construction: no individual check raises, and the aggregate is
never a 500 — a dependency being down is the *signal*, returned in the body.

Admin-only (ADR 0008 role floor): analyst/manager/auditor and the ``ingest``
service account all get 403; only ``admin`` reaches it.
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, Request

from .. import observability
from ..auth import require_role
from ..keycloak_admin import get_admin
from ..models import now_ms
from ..schemas import DependencyHealthOut, SystemHealthOut
from ..storage import get_storage

router = APIRouter(prefix="/admin/system", tags=["admin"])

_admin_only = require_role("admin")

# Worst-wins ordering for the aggregate ``overall`` status.
_SEVERITY = {"ok": 0, "degraded": 1, "down": 2}


def _to_out(name: str, check: observability.DependencyCheck) -> DependencyHealthOut:
    return DependencyHealthOut(
        name=name,
        status=check.status,
        detail=check.detail,
        latency_ms=check.latency_ms,
    )


@router.get("/health", response_model=SystemHealthOut)
async def system_health(
    request: Request,
    user: dict = Depends(_admin_only),
) -> SystemHealthOut:
    """Admin-only aggregate dependency health.

    Probes every dependency concurrently (short timeout each) and returns each
    result plus the worst-of ``overall``. Never 500s — a down dependency is the
    signal, surfaced in the body so the admin board can act on it."""
    http = request.app.state.http
    storage = get_storage()

    # Run the I/O-bound checks concurrently so one slow dependency doesn't
    # serialize the whole board. ``check_storage`` / ``check_assistant`` are
    # cheap/sync — wrap them so the gather is uniform.
    async def _sync(fn, *args) -> observability.DependencyCheck:
        return fn(*args)

    names_and_checks = [
        ("database", observability.check_db()),
        ("yente", observability.check_yente(http)),
        ("elasticsearch", observability.check_elasticsearch(http)),
        ("minio", _sync(observability.check_storage, storage)),
        ("keycloak", observability.check_keycloak(http)),
        ("keycloak-admin", observability.check_keycloak_admin(get_admin())),
        ("assistant", _sync(observability.check_assistant)),
        ("migrations", observability.check_migrations()),
    ]
    results = await asyncio.gather(*(c for _, c in names_and_checks))
    dependencies = [_to_out(name, res) for (name, _), res in zip(names_and_checks, results)]

    overall = "ok"
    for dep in dependencies:
        if _SEVERITY.get(dep.status, 0) > _SEVERITY.get(overall, 0):
            overall = dep.status

    return SystemHealthOut(
        overall=overall,
        dependencies=dependencies,
        checked_ts=now_ms(),
    )
