"""Historical rule simulation — the dry-run backtest ("The Laboratory", ADR 0017).

Replays a *candidate* ruleset over historical transactions to answer the
proposal's "replay 90+ days of history to predict alert volume", and diffs it
against a *champion* (Champion/Challenger). **It writes nothing** — it calls only
the pure :func:`app.monitoring.evaluate` (which returns specs, never persists) and
never touches ``alert_repo`` or commits the session. That read-only contract is
the whole point ("before they touch live money") and is asserted by a test.

**Replay is an approximation (stated honestly).** The live ``_in_window`` anchors
on the latest transaction; replaying a customer's whole history in one shot would
only ever score the final window. So per customer we step a moving ``anchor_ts``
across the activity (one anchor per distinct timestamp, or per day when a customer
is very active) and count distinct alerts using the **same open-alert dedup the
live monitor applies** (``alert_repo.find_open_monitoring_alert``): a rule fires a
new alert only once per window-cycle, suppressed while a prior one is still in the
window. This applies the candidate ruleset to past data (exactly what
Champion/Challenger wants); it is *not* a point-in-time re-run of whatever rules
were live back then, and it ignores the interdiction / CTR side effects. Those
caveats ride back in ``SimulationResult.notes``.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import monitoring, rule_repo
from .config import settings
from .models import Customer, Transaction, now_ms
from .monitoring import RuleConfig
from .schemas import (
    PerCustomerSim,
    SimDiff,
    SimDiffRef,
    SimFire,
    SimRunResult,
    SimulateRequest,
    SimulationResult,
    SimWindow,
)

_DAY_MS = 86_400_000
# Cap distinct anchor points per customer so a very active account does not make
# the replay quadratic; beyond this we anchor once per day (bounded cost).
_MAX_ANCHORS_PER_CUSTOMER = 750
# Cap on sample refs / diff detail surfaced (the UI shows a sample, not the world).
_SAMPLE_CAP = 10
_DIFF_DETAIL_CAP = 50

_APPROXIMATION_NOTE = (
    "Replay approximation: the candidate ruleset is applied to past transactions "
    "with a moving window anchor; it is not a point-in-time re-run of historically "
    "live rules, and it ignores interdiction/CTR side effects."
)


# --- pure replay -------------------------------------------------------------


@dataclass
class _Alert:
    refs: set[str] = field(default_factory=set)


@dataclass
class _RuleFires:
    typology: str
    severity: str
    name: str
    alerts: list[_Alert] = field(default_factory=list)


def _anchor_points(txns: list[Transaction]) -> list[int]:
    """Moving window anchors for one customer: each distinct timestamp, or one per
    day (the day's last txn) when there are too many to step individually."""
    ts_sorted = sorted({t.ts for t in txns})
    if len(ts_sorted) <= _MAX_ANCHORS_PER_CUSTOMER:
        return ts_sorted
    by_day: dict[int, int] = {}
    for ts in ts_sorted:  # ascending → keeps the largest ts within each day
        by_day[ts // _DAY_MS] = ts
    return sorted(by_day.values())


def _replay_customer(
    txns: list[Transaction], ruleset: list[RuleConfig]
) -> dict[str, _RuleFires]:
    """Replay one customer's transactions, counting distinct would-fire alerts.

    Dedup **mirrors the live monitor's open-alert rule** exactly
    (``alert_repo.find_open_monitoring_alert``): once an alert for a rule fires at
    an anchor it stays "open", so the live engine suppresses a new alert of that
    rule while the prior one is still inside the rule's window
    (``created_ts >= anchor - window``). Here we step anchors in time order and
    fire a new distinct alert for a rule only when the previous counted alert is
    *older than the window* — so a contiguous run yields one alert per
    window-cycle (not one per anchor, and not collapsed to a single alert by
    transitive ref overlap). The count is a faithful per-rule episode estimate,
    consistent with how the live inbox would actually have filled."""
    windows = {cfg.rule_key: cfg.window_ms for cfg in ruleset}
    out: dict[str, _RuleFires] = {}
    last_anchor: dict[str, int] = {}  # rule_key -> anchor of the last counted alert
    for anchor in _anchor_points(txns):
        for spec in monitoring.evaluate(txns, ruleset, anchor_ts=anchor):
            rk = spec.rule_key
            window = windows.get(rk, settings.monitoring_window_ms)
            prev = last_anchor.get(rk)
            if prev is not None and (anchor - prev) <= window:
                continue  # a prior alert is still "open" in-window — live dedup suppresses it
            refs = {r for r in (spec.detail.get("txnRefs") or []) if isinstance(r, str)}
            rf = out.get(rk)
            if rf is None:
                rf = _RuleFires(
                    typology=spec.typology,
                    severity=spec.severity,
                    name=str(spec.detail.get("rule") or rk),
                )
                out[rk] = rf
            rf.alerts.append(_Alert(refs=refs))
            last_anchor[rk] = anchor
    return out


def _replay_all(
    by_customer: dict[str, list[Transaction]], ruleset: list[RuleConfig]
) -> dict[str, dict[str, _RuleFires]]:
    return {cid: _replay_customer(txns, ruleset) for cid, txns in by_customer.items()}


def _aggregate(
    fires_by_customer: dict[str, dict[str, _RuleFires]], names: dict[str, str]
) -> SimRunResult:
    by_typology: dict[str, int] = {}
    by_severity: dict[str, int] = {}
    per_customer: list[PerCustomerSim] = []
    total = 0
    for cid, fires in fires_by_customer.items():
        sim_fires: list[SimFire] = []
        for rule_key, rf in fires.items():
            n = len(rf.alerts)
            if n == 0:
                continue
            total += n
            by_typology[rf.typology] = by_typology.get(rf.typology, 0) + n
            by_severity[rf.severity] = by_severity.get(rf.severity, 0) + n
            sample = sorted({r for al in rf.alerts for r in al.refs})[:_SAMPLE_CAP]
            sim_fires.append(
                SimFire(
                    rule_key=rule_key,
                    typology=rf.typology,
                    severity=rf.severity,
                    name=rf.name,
                    count=n,
                    sample_txn_refs=sample,
                )
            )
        if sim_fires:
            sim_fires.sort(key=lambda f: f.count, reverse=True)
            per_customer.append(
                PerCustomerSim(customer_id=cid, name=names.get(cid, cid), fired=sim_fires)
            )
    per_customer.sort(key=lambda c: sum(f.count for f in c.fired), reverse=True)
    return SimRunResult(
        total=total,
        by_typology=by_typology,
        by_severity=by_severity,
        per_customer=per_customer,
    )


def _fired_keys(fires_by_customer: dict[str, dict[str, _RuleFires]]) -> dict[tuple[str, str], str]:
    """``(customer_id, rule_key) -> typology`` for every rule that fired at least
    once — the presence set used for the Champion/Challenger diff."""
    keys: dict[tuple[str, str], str] = {}
    for cid, fires in fires_by_customer.items():
        for rule_key, rf in fires.items():
            if rf.alerts:
                keys[(cid, rule_key)] = rf.typology
    return keys


def _diff(
    candidate: dict[str, dict[str, _RuleFires]],
    champion: dict[str, dict[str, _RuleFires]],
) -> SimDiff:
    cand = _fired_keys(candidate)
    champ = _fired_keys(champion)
    added = [k for k in cand if k not in champ]
    removed = [k for k in champ if k not in cand]
    return SimDiff(
        added=len(added),
        removed=len(removed),
        added_detail=[
            SimDiffRef(customer_id=c, rule_key=r, typology=cand[(c, r)])
            for (c, r) in added[:_DIFF_DETAIL_CAP]
        ],
        removed_detail=[
            SimDiffRef(customer_id=c, rule_key=r, typology=champ[(c, r)])
            for (c, r) in removed[:_DIFF_DETAIL_CAP]
        ],
    )


# --- orchestration (load history, run replays, build the result) -------------


def _resolve_window(req: SimulateRequest) -> tuple[int, int, int]:
    to_ts = req.to_ts if req.to_ts is not None else now_ms()
    if req.from_ts is not None:
        from_ts = req.from_ts
    else:
        days = req.days or settings.simulation_default_days
        from_ts = to_ts - days * _DAY_MS
    days_span = max(1, round((to_ts - from_ts) / _DAY_MS))
    return from_ts, to_ts, days_span


async def _resolve_ruleset(
    session: AsyncSession, named: str, rule_ids: list[str] | None, configs: list
) -> list[RuleConfig]:
    if configs:
        return [rule_repo.config_from_in(c) for c in configs]
    if rule_ids:
        return await rule_repo.configs_for_rule_ids(session, rule_ids)
    if named == "live":
        return monitoring.default_ruleset()
    return await rule_repo.stored_ruleset(session, enabled_only=True)


async def _load_history(
    session: AsyncSession, *, from_ts: int, to_ts: int, customer_id: str | None
) -> tuple[dict[str, list[Transaction]], bool]:
    """One windowed query → transactions grouped by customer (customer-less rows
    skipped). Bounded by ``simulation_max_txns``; the boolean flags truncation."""
    cap = settings.simulation_max_txns
    stmt = (
        select(Transaction)
        .where(
            Transaction.customer_id.is_not(None),
            Transaction.ts >= from_ts,
            Transaction.ts <= to_ts,
        )
        .order_by(Transaction.customer_id, Transaction.ts)
        .limit(cap + 1)
    )
    if customer_id:
        stmt = stmt.where(Transaction.customer_id == customer_id)
    rows = list((await session.scalars(stmt)).all())
    truncated = len(rows) > cap
    if truncated:
        rows = rows[:cap]
    by_customer: dict[str, list[Transaction]] = {}
    for txn in rows:
        by_customer.setdefault(txn.customer_id, []).append(txn)
    return by_customer, truncated


async def _customer_names(session: AsyncSession, ids: list[str]) -> dict[str, str]:
    if not ids:
        return {}
    rows = (
        await session.execute(
            select(Customer.id, Customer.name).where(Customer.id.in_(ids))
        )
    ).all()
    return {cid: name for cid, name in rows}


async def run_simulation(session: AsyncSession, req: SimulateRequest) -> SimulationResult:
    """Run a dry-run historical simulation. **Persists nothing.**"""
    from_ts, to_ts, days_span = _resolve_window(req)

    candidate_rules = await _resolve_ruleset(
        session, req.candidate, req.rule_ids, req.configs or []
    )
    champion_rules: list[RuleConfig] | None = None
    if req.compare_to != "none":
        champion_rules = await _resolve_ruleset(session, req.compare_to, None, [])

    by_customer, truncated = await _load_history(
        session, from_ts=from_ts, to_ts=to_ts, customer_id=req.customer_id
    )
    scanned_txns = sum(len(v) for v in by_customer.values())
    names = await _customer_names(session, list(by_customer.keys()))

    candidate_fires = _replay_all(by_customer, candidate_rules)
    candidate_result = _aggregate(candidate_fires, names)

    champion_result: SimRunResult | None = None
    diff: SimDiff | None = None
    if champion_rules is not None:
        champion_fires = _replay_all(by_customer, champion_rules)
        champion_result = _aggregate(champion_fires, names)
        diff = _diff(candidate_fires, champion_fires)

    notes = [_APPROXIMATION_NOTE]
    if truncated:
        notes.append(
            f"Scan truncated at {settings.simulation_max_txns} transactions — coverage "
            "stops at a customer-id boundary (customers sorting after the cut-off were "
            "not scanned at all), so the per-customer breakdown is complete only for the "
            "customers listed and the totals are a lower bound."
        )

    return SimulationResult(
        scanned_txns=scanned_txns,
        scanned_customers=len(by_customer),
        truncated=truncated,
        window=SimWindow(from_ts=from_ts, to_ts=to_ts, days=days_span),
        candidate=candidate_result,
        champion=champion_result,
        diff=diff,
        notes=notes,
    )
