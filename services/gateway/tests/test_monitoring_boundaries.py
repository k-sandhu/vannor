"""Negative/boundary tests for the live-monitoring typologies (issue #364).

The existing suites assert each rule FIRES on a clearly-over-threshold pattern
but never that it does NOT fire just below, at the threshold, or outside the
window — the exact edges where a drifted default silently changes live alert
volume. Also pins default_ruleset() parity for velocity + high_risk_country
(previously only structuring's parity was asserted), completing ADR 0017's
"live-parity firewall" across all three rules.
"""

from dataclasses import dataclass

from app.config import settings
from app.monitoring import (
    HIGH_RISK_COUNTRY,
    STRUCTURING,
    VELOCITY,
    default_ruleset,
    evaluate,
)


@dataclass
class Txn:
    ref: str
    ts: int
    amount: float
    direction: str = "credit"
    channel: str = "cash"
    counterparty_country: str | None = None


NOW = 1_750_000_000_000  # fixed anchor (epoch-ms) — no wall-clock in these tests
WINDOW = settings.monitoring_window_ms


def _rules(typology: str):
    return [r for r in default_ruleset() if r.typology == typology]


def _cash(n: int, amount: float, *, start=NOW, step=60_000) -> list[Txn]:
    return [Txn(ref=f"C{i}", ts=start - i * step, amount=amount) for i in range(n)]


# --- structuring: strict edges --------------------------------------------------


def test_structuring_does_not_fire_below_min_count():
    txns = _cash(settings.struct_min_count - 1, settings.struct_amount_threshold - 1)
    assert evaluate(txns, _rules(STRUCTURING), anchor_ts=NOW) == []


def test_structuring_fires_at_exactly_min_count():
    txns = _cash(settings.struct_min_count, settings.struct_amount_threshold - 1)
    specs = evaluate(txns, _rules(STRUCTURING), anchor_ts=NOW)
    assert [s.typology for s in specs] == [STRUCTURING]
    assert specs[0].detail["count"] == settings.struct_min_count


def test_structuring_ignores_amounts_at_or_over_the_reporting_threshold():
    """A deposit AT the threshold is a reportable transaction, not structuring —
    the rule's whole premise is staying strictly below it."""
    txns = _cash(settings.struct_min_count, settings.struct_amount_threshold)
    assert evaluate(txns, _rules(STRUCTURING), anchor_ts=NOW) == []


def test_structuring_window_edge_is_inclusive_then_excludes():
    n = settings.struct_min_count
    amount = settings.struct_amount_threshold - 1
    at_edge = [Txn(ref=f"E{i}", ts=NOW if i else NOW - WINDOW, amount=amount) for i in range(n)]
    assert evaluate(at_edge, _rules(STRUCTURING), anchor_ts=NOW), "edge txn is in-window"

    past_edge = [
        Txn(ref=f"P{i}", ts=NOW if i else NOW - WINDOW - 1, amount=amount) for i in range(n)
    ]
    assert evaluate(past_edge, _rules(STRUCTURING), anchor_ts=NOW) == []


# --- velocity: strict edges ------------------------------------------------------


def _transfers(n: int, amount: float) -> list[Txn]:
    return [
        Txn(ref=f"T{i}", ts=NOW - i * 60_000, amount=amount, channel="transfer")
        for i in range(n)
    ]


def test_velocity_does_not_fire_at_exactly_min_count():
    # Strictly MORE than minCount transfers are required (len > min_count).
    n = settings.velocity_min_count
    txns = _transfers(n, (settings.velocity_sum_threshold / n) * 2)
    assert evaluate(txns, _rules(VELOCITY), anchor_ts=NOW) == []


def test_velocity_does_not_fire_at_exactly_sum_threshold():
    n = settings.velocity_min_count + 1
    txns = _transfers(n, settings.velocity_sum_threshold / n)  # sums to exactly the threshold
    assert evaluate(txns, _rules(VELOCITY), anchor_ts=NOW) == []


def test_velocity_fires_just_over_both_edges():
    n = settings.velocity_min_count + 1
    txns = _transfers(n, settings.velocity_sum_threshold / n + 1)
    specs = evaluate(txns, _rules(VELOCITY), anchor_ts=NOW)
    assert [s.typology for s in specs] == [VELOCITY]


# --- high-risk cross-border: channel + case edges --------------------------------


def test_high_risk_country_ignores_non_transfer_channels():
    country = sorted(settings.high_risk_country_set)[0]
    cash_to_flagged = [Txn(ref="X1", ts=NOW, amount=500.0, channel="cash", counterparty_country=country)]
    assert evaluate(cash_to_flagged, _rules(HIGH_RISK_COUNTRY), anchor_ts=NOW) == []


def test_high_risk_country_matches_case_insensitively():
    country = sorted(settings.high_risk_country_set)[0].lower()
    wire = [Txn(ref="X2", ts=NOW, amount=500.0, channel="wire", counterparty_country=country)]
    specs = evaluate(wire, _rules(HIGH_RISK_COUNTRY), anchor_ts=NOW)
    assert [s.typology for s in specs] == [HIGH_RISK_COUNTRY]


def test_clean_country_does_not_fire():
    wire = [Txn(ref="X3", ts=NOW, amount=500.0, channel="wire", counterparty_country="CH")]
    assert evaluate(wire, _rules(HIGH_RISK_COUNTRY), anchor_ts=NOW) == []


# --- default_ruleset parity (ADR 0017 live-parity firewall, rules 2 and 3) -------


def test_default_velocity_rule_reproduces_the_pre_0017_literals():
    (rule,) = _rules(VELOCITY)
    assert rule.name == "VEL-003 Velocity of Funds"
    assert rule.severity == "high"
    assert rule.score == 0.81
    assert rule.params["minCount"] == settings.velocity_min_count
    assert rule.params["sumThreshold"] == settings.velocity_sum_threshold
    assert rule.window_ms == settings.monitoring_window_ms


def test_default_high_risk_country_rule_reproduces_the_pre_0017_literals():
    (rule,) = _rules(HIGH_RISK_COUNTRY)
    assert rule.name == "XBR-007 High-Risk Cross-Border"
    assert rule.severity == "medium"
    assert rule.score == 0.74
    assert rule.params["countries"] == sorted(settings.high_risk_country_set)
    assert rule.window_ms == settings.monitoring_window_ms
