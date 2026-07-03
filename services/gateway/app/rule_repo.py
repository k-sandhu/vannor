"""Data-access for the configurable monitoring-rule store (ADR 0017).

A ``MonitoringRule`` is a manager-editable, parameterized instance of one of the
three pilot typologies. Every mutation writes an append-only
``MonitoringRuleChange`` audit row (mirrors ``watchlist_repo``). Params are
validated through :mod:`app.monitoring_rules` (422 on bad input).

**Sandbox-only v1:** stored rules feed the *simulation* surface, not live ingest.
:func:`stored_ruleset` resolves the enabled stored rules into
``monitoring.RuleConfig``s for a simulation candidate; live ingest keeps using
``monitoring.default_ruleset``.

Seeding (:func:`seed_defaults_if_empty`) is idempotent **and race-safe** under the
multi-worker startup (issue #46): the UNIQUE ``rule_key`` constraint — not the
empty-check — is the guarantee, so a losing worker rolls back cleanly.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from . import monitoring, monitoring_rules
from .config import settings
from .models import MonitoringRule, MonitoringRuleChange, new_id, now_ms
from .monitoring import RuleConfig
from .schemas import (
    MonitoringRuleCreate,
    MonitoringRuleOut,
    MonitoringRuleUpdate,
    RuleChangeOut,
    RuleConfigIn,
)


class RuleConflict(ValueError):
    """A rule with the same ``rule_key`` already exists (route → 409)."""


# --- mapping -----------------------------------------------------------------


def to_config(rule: MonitoringRule) -> RuleConfig:
    """Resolve a stored rule into the pure engine's input config."""
    params = dict(rule.params or {})
    window = int(params.get("windowMs") or settings.monitoring_window_ms)
    return RuleConfig(
        rule_key=rule.rule_key,
        typology=rule.typology,
        name=rule.name,
        severity=rule.severity,
        score=rule.score,
        params=params,
        window_ms=window,
    )


def config_from_in(cfg_in: RuleConfigIn) -> RuleConfig:
    """Resolve an ad-hoc simulation candidate config (validates its params)."""
    params = monitoring_rules.validate_params(cfg_in.typology, cfg_in.params)
    window = int(params.get("windowMs") or settings.monitoring_window_ms)
    return RuleConfig(
        rule_key=cfg_in.rule_key,
        typology=cfg_in.typology,
        name=cfg_in.name,
        severity=cfg_in.severity,
        score=cfg_in.score,
        params=params,
        window_ms=window,
    )


def to_change_out(change: MonitoringRuleChange) -> RuleChangeOut:
    return RuleChangeOut(
        id=change.id,
        ts=change.ts,
        actor=change.actor,
        type=change.type,
        detail=dict(change.detail or {}),
    )


def to_rule_out(
    rule: MonitoringRule, changes: list[MonitoringRuleChange] | None = None
) -> MonitoringRuleOut:
    return MonitoringRuleOut(
        id=rule.id,
        rule_key=rule.rule_key,
        name=rule.name,
        typology=rule.typology,
        params=dict(rule.params or {}),
        severity=rule.severity,
        score=rule.score,
        enabled=rule.enabled,
        version=rule.version,
        created_ts=rule.created_ts,
        created_by=rule.created_by,
        updated_ts=rule.updated_ts,
        updated_by=rule.updated_by,
        changes=[to_change_out(c) for c in changes] if changes is not None else None,
    )


def _audit(rule_id: str, actor: str, type_: str, detail: dict) -> MonitoringRuleChange:
    return MonitoringRuleChange(
        id=new_id(),
        rule_id=rule_id,
        ts=now_ms(),
        actor=actor,
        type=type_,
        detail=detail,
    )


# --- seed --------------------------------------------------------------------


async def seed_defaults_if_empty(session: AsyncSession) -> int:
    """Seed the store with the three built-in defaults if it is empty.

    Idempotent + race-safe: the empty-check is an optimization; the UNIQUE
    ``rule_key`` constraint is the actual guarantee. If a concurrent worker won
    the race, the commit raises ``IntegrityError`` and we roll back to its state.
    Returns the number seeded (0 if already present / lost the race).
    """
    existing = await session.scalar(select(MonitoringRule.id).limit(1))
    if existing:
        return 0
    now = now_ms()
    count = 0
    for cfg in monitoring.default_ruleset():
        rule = MonitoringRule(
            id=new_id(),
            rule_key=cfg.rule_key,
            name=cfg.name,
            typology=cfg.typology,
            params=dict(cfg.params),
            severity=cfg.severity,
            score=cfg.score,
            enabled=True,
            version=1,
            created_ts=now,
            created_by="system",
            updated_ts=now,
            updated_by="system",
        )
        session.add(rule)
        session.add(_audit(rule.id, "system", "created", {"source": "seed"}))
        count += 1
    try:
        await session.commit()
    except IntegrityError:
        # Another worker seeded first — adopt its rows, report nothing seeded.
        await session.rollback()
        return 0
    return count


# --- queries -----------------------------------------------------------------


async def get_rule(session: AsyncSession, rule_id: str) -> MonitoringRule | None:
    return await session.get(MonitoringRule, rule_id)


async def get_rule_by_key(session: AsyncSession, rule_key: str) -> MonitoringRule | None:
    return await session.scalar(
        select(MonitoringRule).where(MonitoringRule.rule_key == rule_key).limit(1)
    )


async def list_rules(
    session: AsyncSession,
    *,
    enabled: bool | None = None,
    typology: str | None = None,
) -> list[MonitoringRule]:
    stmt = select(MonitoringRule).order_by(MonitoringRule.created_ts.asc())
    if enabled is not None:
        stmt = stmt.where(MonitoringRule.enabled == enabled)
    if typology:
        stmt = stmt.where(MonitoringRule.typology == typology)
    return list((await session.scalars(stmt)).all())


async def list_changes(session: AsyncSession, rule_id: str) -> list[MonitoringRuleChange]:
    return list(
        (
            await session.scalars(
                select(MonitoringRuleChange)
                .where(MonitoringRuleChange.rule_id == rule_id)
                .order_by(MonitoringRuleChange.ts.asc())
            )
        ).all()
    )


async def stored_ruleset(
    session: AsyncSession, *, enabled_only: bool = True
) -> list[RuleConfig]:
    """The candidate ruleset from the store, as ``RuleConfig``s.

    **Does NOT seed** — seeding is owned by startup (lifespan), ``GET
    /monitoring/rules`` and rule creation, so the read-only simulation path
    (``POST /monitoring/simulate``) provably writes nothing (ADR 0017). An
    unseeded store yields an empty candidate (an honest "no rules" result), never
    a silent write triggered by a dry-run."""
    rules = await list_rules(session, enabled=True if enabled_only else None)
    return [to_config(r) for r in rules]


async def configs_for_rule_ids(
    session: AsyncSession, rule_ids: list[str]
) -> list[RuleConfig]:
    """Resolve specific stored rule ids into configs (missing ids are skipped)."""
    if not rule_ids:
        return []
    rows = (
        await session.scalars(
            select(MonitoringRule).where(MonitoringRule.id.in_(rule_ids))
        )
    ).all()
    by_id = {r.id: r for r in rows}
    return [to_config(by_id[rid]) for rid in rule_ids if rid in by_id]


# --- mutations (manager-gated; each writes an audit row) ----------------------


async def create_rule(
    session: AsyncSession, data: MonitoringRuleCreate, actor: str
) -> MonitoringRule:
    """Create a rule. Raises ``InvalidRule`` (422) / ``RuleConflict`` (409)."""
    params = monitoring_rules.validate_params(data.typology, data.params)
    if await get_rule_by_key(session, data.rule_key) is not None:
        raise RuleConflict(f"rule_key {data.rule_key!r} already exists")
    now = now_ms()
    rule = MonitoringRule(
        id=new_id(),
        rule_key=data.rule_key,
        name=data.name,
        typology=data.typology,
        params=params,
        severity=data.severity,
        score=data.score,
        enabled=data.enabled,
        version=1,
        created_ts=now,
        created_by=actor,
        updated_ts=now,
        updated_by=actor,
    )
    session.add(rule)
    session.add(
        _audit(rule.id, actor, "created", {"ruleKey": rule.rule_key, "typology": rule.typology})
    )
    try:
        await session.commit()
    except IntegrityError as exc:  # lost a create race on the same key
        await session.rollback()
        raise RuleConflict(f"rule_key {data.rule_key!r} already exists") from exc
    await session.refresh(rule)
    return rule


async def update_rule(
    session: AsyncSession, rule: MonitoringRule, patch: MonitoringRuleUpdate, actor: str
) -> MonitoringRule:
    """Patch a rule's tunables (validates params). Raises ``InvalidRule`` (422)."""
    changed: list[str] = []
    if patch.name is not None and patch.name != rule.name:
        rule.name = patch.name
        changed.append("name")
    if patch.severity is not None and patch.severity != rule.severity:
        rule.severity = patch.severity
        changed.append("severity")
    if patch.score is not None and patch.score != rule.score:
        rule.score = patch.score
        changed.append("score")
    if patch.params is not None:
        params = monitoring_rules.validate_params(rule.typology, patch.params)
        if params != dict(rule.params or {}):
            rule.params = params
            changed.append("params")
    if changed:
        rule.version += 1
        rule.updated_ts = now_ms()
        rule.updated_by = actor
        session.add(_audit(rule.id, actor, "updated", {"changed": changed}))
        await session.commit()
        await session.refresh(rule)
    return rule


async def set_enabled(
    session: AsyncSession, rule: MonitoringRule, enabled: bool, actor: str
) -> MonitoringRule:
    if rule.enabled != enabled:
        rule.enabled = enabled
        rule.version += 1
        rule.updated_ts = now_ms()
        rule.updated_by = actor
        session.add(_audit(rule.id, actor, "enabled" if enabled else "disabled", {}))
        await session.commit()
        await session.refresh(rule)
    return rule
