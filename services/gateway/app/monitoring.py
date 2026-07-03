"""Transaction-monitoring typology rules (Module C "The Brain", ADR 0007 / 0017).

Pure functions over a customer's transactions — **no DB, no I/O** — so the
behaviour is unit-testable in isolation and the orchestration (read txns, persist
alerts) stays in ``transaction_repo``. Each rule that fires returns an
:class:`AlertSpec`; the repo turns specs into ``Alert`` rows.

Three pilot typologies, matching the console's rule library:

* **Structuring / Smurfing** — ``minCount`` cash credits, each below the
  reporting threshold, inside the window.
* **Velocity of funds** — more than ``minCount`` transfers inside the window
  summing over ``sumThreshold``.
* **High-risk cross-border** — a wire to/from a flagged jurisdiction.

**Parameterized rules (ADR 0017, "The Laboratory").** A rule is no longer a
hard-coded function: each rule reads its thresholds, window, severity and score
off a :class:`RuleConfig` instead of the global ``settings``. :func:`evaluate`
runs an arbitrary *ruleset* (a list of ``RuleConfig``) so the same pure engine
powers both live ingest (``default_ruleset()`` — reproduces today's behaviour
exactly) and the dry-run historical *simulation* (a candidate ruleset). The
``anchor_ts`` argument lets a backtest re-anchor the window on a moving cursor
instead of the latest transaction (see :func:`_in_window`).

The seeded defaults (:func:`default_ruleset`) are byte-for-byte equivalent to the
former hard-coded rules, so existing tests and live alerting do not change.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol

from .config import settings

# Typology identifiers — the only three a rule may use ("parameterized instance
# of a known typology", not a free DSL). Shared with monitoring_rules + rule_repo.
STRUCTURING = "structuring"
VELOCITY = "velocity"
HIGH_RISK_COUNTRY = "high_risk_country"
TYPOLOGIES = (STRUCTURING, VELOCITY, HIGH_RISK_COUNTRY)


class _Txn(Protocol):
    """The transaction shape the rules read (a subset of the ORM model)."""

    ref: str
    ts: int
    amount: float
    direction: str
    channel: str
    counterparty_country: str | None


@dataclass(frozen=True)
class RuleConfig:
    """A resolved, ready-to-run monitoring rule (the pure engine's input).

    Built from a stored ``MonitoringRule`` (``rule_repo.to_config``), an explicit
    simulation candidate (``RuleConfigIn``), or the built-in :func:`default_ruleset`.
    ``params`` carries the typology-specific thresholds (camelCase keys, as stored
    in the DB JSON column); ``window_ms`` is the look-back window.
    """

    rule_key: str
    typology: str
    name: str
    severity: str
    score: float
    params: dict = field(default_factory=dict)
    window_ms: int = 24 * 3_600_000


@dataclass
class AlertSpec:
    """A detected condition, ready to be persisted as an ``Alert``."""

    typology: str
    severity: str
    score: float
    source: str = "monitoring"
    rule_key: str = ""
    detail: dict = field(default_factory=dict)


_TRANSFER_CHANNELS = {"transfer", "wire"}


def _in_window(txns: list[_Txn], window_ms: int, anchor_ts: int | None = None) -> list[_Txn]:
    """Transactions within ``window_ms`` of an anchor.

    ``anchor_ts`` defaults to the most recent transaction in scope — which is how
    live ingest behaves (the latest txn is ~now). A historical *backtest* passes a
    moving ``anchor_ts`` so it can ask "what would the window ending at day N have
    contained", instead of only ever scoring the final window (see
    :mod:`app.simulation`)."""
    if not txns:
        return []
    anchor = anchor_ts if anchor_ts is not None else max(t.ts for t in txns)
    cutoff = anchor - window_ms
    return [t for t in txns if cutoff <= t.ts <= anchor]


def rule_structuring(
    txns: list[_Txn], cfg: RuleConfig, anchor_ts: int | None = None
) -> AlertSpec | None:
    amount_threshold = float(cfg.params.get("amountThreshold", settings.struct_amount_threshold))
    min_count = int(cfg.params.get("minCount", settings.struct_min_count))
    hits = [
        t
        for t in _in_window(txns, cfg.window_ms, anchor_ts)
        if t.direction == "credit"
        and t.channel == "cash"
        and 0 < t.amount < amount_threshold
    ]
    if len(hits) < min_count:
        return None
    return AlertSpec(
        typology=cfg.typology,
        severity=cfg.severity,
        score=cfg.score,
        rule_key=cfg.rule_key,
        detail={
            "rule": cfg.name,
            "ruleKey": cfg.rule_key,
            "count": len(hits),
            "threshold": amount_threshold,
            "windowHours": cfg.window_ms // 3_600_000,
            "txnRefs": [t.ref for t in hits],
            "total": round(sum(t.amount for t in hits), 2),
        },
    )


def rule_velocity(
    txns: list[_Txn], cfg: RuleConfig, anchor_ts: int | None = None
) -> AlertSpec | None:
    min_count = int(cfg.params.get("minCount", settings.velocity_min_count))
    sum_threshold = float(cfg.params.get("sumThreshold", settings.velocity_sum_threshold))
    hits = [t for t in _in_window(txns, cfg.window_ms, anchor_ts) if t.channel in _TRANSFER_CHANNELS]
    total = sum(t.amount for t in hits)
    if len(hits) <= min_count or total <= sum_threshold:
        return None
    return AlertSpec(
        typology=cfg.typology,
        severity=cfg.severity,
        score=cfg.score,
        rule_key=cfg.rule_key,
        detail={
            "rule": cfg.name,
            "ruleKey": cfg.rule_key,
            "count": len(hits),
            "sum": round(total, 2),
            "threshold": sum_threshold,
            "windowHours": cfg.window_ms // 3_600_000,
            "txnRefs": [t.ref for t in hits],
        },
    )


def rule_high_risk_country(
    txns: list[_Txn], cfg: RuleConfig, anchor_ts: int | None = None
) -> AlertSpec | None:
    raw = cfg.params.get("countries")
    flagged = (
        {str(c).strip().upper() for c in raw if str(c).strip()}
        if raw
        else settings.high_risk_country_set
    )
    hits = [
        t
        for t in _in_window(txns, cfg.window_ms, anchor_ts)
        if t.channel in _TRANSFER_CHANNELS
        and (t.counterparty_country or "").upper() in flagged
    ]
    if not hits:
        return None
    countries = sorted({(t.counterparty_country or "").upper() for t in hits})
    return AlertSpec(
        typology=cfg.typology,
        severity=cfg.severity,
        score=cfg.score,
        rule_key=cfg.rule_key,
        detail={
            "rule": cfg.name,
            "ruleKey": cfg.rule_key,
            "countries": countries,
            "count": len(hits),
            "txnRefs": [t.ref for t in hits],
        },
    )


# Dispatch a rule config to its pure evaluator by typology.
_RULE_FNS = {
    STRUCTURING: rule_structuring,
    VELOCITY: rule_velocity,
    HIGH_RISK_COUNTRY: rule_high_risk_country,
}


def default_ruleset() -> list[RuleConfig]:
    """The built-in ruleset — reproduces the former hard-coded behaviour exactly.

    This is what **live ingest** runs (sandbox-only v1: stored rules do not change
    live alerting, ADR 0017) and the Champion in a Champion/Challenger simulation.
    The keys/names/severities/scores match the pre-0017 literals so existing tests
    and the live inbox are unchanged.
    """
    window = settings.monitoring_window_ms
    return [
        RuleConfig(
            rule_key=STRUCTURING,
            typology=STRUCTURING,
            name="STR-001 Structuring / Smurfing",
            severity="high",
            score=0.88,
            params={
                "amountThreshold": settings.struct_amount_threshold,
                "minCount": settings.struct_min_count,
                "windowMs": window,
            },
            window_ms=window,
        ),
        RuleConfig(
            rule_key=VELOCITY,
            typology=VELOCITY,
            name="VEL-003 Velocity of Funds",
            severity="high",
            score=0.81,
            params={
                "minCount": settings.velocity_min_count,
                "sumThreshold": settings.velocity_sum_threshold,
                "windowMs": window,
            },
            window_ms=window,
        ),
        RuleConfig(
            rule_key=HIGH_RISK_COUNTRY,
            typology=HIGH_RISK_COUNTRY,
            name="XBR-007 High-Risk Cross-Border",
            severity="medium",
            score=0.74,
            params={
                "countries": sorted(settings.high_risk_country_set),
                "windowMs": window,
            },
            window_ms=window,
        ),
    ]


def evaluate(
    txns: list[_Txn], ruleset: list[RuleConfig], *, anchor_ts: int | None = None
) -> list[AlertSpec]:
    """Run every rule in ``ruleset`` over a customer's transactions.

    Returns all the specs that fire. Unknown typologies are skipped defensively
    (the rule store only admits the three known typologies, but the engine never
    raises on data it does not recognize). ``anchor_ts`` is threaded to each rule
    for backtest windowing."""
    specs: list[AlertSpec] = []
    for cfg in ruleset:
        fn = _RULE_FNS.get(cfg.typology)
        if fn is None:
            continue
        spec = fn(txns, cfg, anchor_ts)
        if spec is not None:
            specs.append(spec)
    return specs
