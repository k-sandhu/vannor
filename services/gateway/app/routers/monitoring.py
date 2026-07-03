"""Configurable monitoring rules + historical simulation ("The Laboratory", ADR 0017).

The Module C / E surface that lets compliance staff *determine the checks* run on
transactions and *simulate them against history* before they touch live money.

Two RBAC tiers (maker-checker):
- **Rule CRUD** (create / edit / enable / disable) is **manager-gated**
  (``manager_l2``/``admin``) — editing the checks the engine runs is a control
  change; the append-only ``monitoring_rule_changes`` log is the checker trail.
- **Simulation** is **role-floored** (any analyst/manager/auditor/admin;
  ``ingest`` → 403) — a dry-run writes nothing, so any investigator may run it.

**Sandbox-only v1:** stored rules drive ``POST /monitoring/simulate``, not live
ingest (which keeps running ``monitoring.default_ruleset``). Thin router → repos.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from .. import rule_repo, simulation
from ..auth import require_role, require_user_role
from ..db import get_session
from ..monitoring_rules import InvalidRule
from ..rule_repo import RuleConflict
from ..schemas import (
    MonitoringRuleCreate,
    MonitoringRuleOut,
    MonitoringRuleUpdate,
    SimulateRequest,
    SimulationResult,
)

router = APIRouter(prefix="/monitoring", tags=["monitoring"])

_manager_only = require_role("manager_l2", "admin")


def _actor(user: dict) -> str:
    return user.get("preferred_username") or ""


@router.get("/rules", response_model=list[MonitoringRuleOut])
async def list_rules(
    enabled: bool | None = Query(None),
    typology: str | None = Query(None),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[MonitoringRuleOut]:
    """List monitoring rules (seeds the built-in defaults on first read)."""
    await rule_repo.seed_defaults_if_empty(session)
    rules = await rule_repo.list_rules(session, enabled=enabled, typology=typology)
    return [rule_repo.to_rule_out(r) for r in rules]


@router.post("/simulate", response_model=SimulationResult)
async def simulate(
    req: SimulateRequest,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> SimulationResult:
    """Run a dry-run historical simulation (Champion/Challenger). Writes nothing.

    Declared before ``/rules/{id}`` is not required (distinct path), but kept near
    the read surface. Bad ad-hoc params → 422 (via ``InvalidRule``)."""
    try:
        return await simulation.run_simulation(session, req)
    except InvalidRule as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc


@router.get("/rules/{rule_id}", response_model=MonitoringRuleOut)
async def get_rule(
    rule_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> MonitoringRuleOut:
    """One rule plus its append-only change log."""
    rule = await rule_repo.get_rule(session, rule_id)
    if rule is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "rule not found")
    changes = await rule_repo.list_changes(session, rule_id)
    return rule_repo.to_rule_out(rule, changes)


@router.post(
    "/rules", response_model=MonitoringRuleOut, status_code=status.HTTP_201_CREATED
)
async def create_rule(
    data: MonitoringRuleCreate,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> MonitoringRuleOut:
    """Create a monitoring rule. **Manager-gated.** 422 bad params/typology, 409 dup key."""
    try:
        rule = await rule_repo.create_rule(session, data, _actor(user))
    except InvalidRule as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    except RuleConflict as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    return rule_repo.to_rule_out(rule)


@router.patch("/rules/{rule_id}", response_model=MonitoringRuleOut)
async def update_rule(
    rule_id: str,
    patch: MonitoringRuleUpdate,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> MonitoringRuleOut:
    """Patch a rule's tunables. **Manager-gated.** 404 unknown, 422 bad params."""
    rule = await rule_repo.get_rule(session, rule_id)
    if rule is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "rule not found")
    try:
        rule = await rule_repo.update_rule(session, rule, patch, _actor(user))
    except InvalidRule as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    return rule_repo.to_rule_out(rule)


@router.post("/rules/{rule_id}/enable", response_model=MonitoringRuleOut)
async def enable_rule(
    rule_id: str,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> MonitoringRuleOut:
    """Enable a rule (include it in the stored candidate set). **Manager-gated.**"""
    rule = await rule_repo.get_rule(session, rule_id)
    if rule is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "rule not found")
    rule = await rule_repo.set_enabled(session, rule, True, _actor(user))
    return rule_repo.to_rule_out(rule)


@router.post("/rules/{rule_id}/disable", response_model=MonitoringRuleOut)
async def disable_rule(
    rule_id: str,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> MonitoringRuleOut:
    """Disable a rule (drop it from the stored candidate set). **Manager-gated.**"""
    rule = await rule_repo.get_rule(session, rule_id)
    if rule is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "rule not found")
    rule = await rule_repo.set_enabled(session, rule, False, _actor(user))
    return rule_repo.to_rule_out(rule)
