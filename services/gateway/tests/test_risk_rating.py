"""Multi-factor risk-rating engine (issue #290, audit R1).

The engine is pure — these tests pass plain values and assert the band + the
transparent factor rationale. The headline invariants:

* a clean customer in a high-risk geography/occupation rates **above low**
  (decoupled from any screening hit);
* a lone, weak false-positive name match does **not** force ``high``;
* a real sanctions/PEP hit drives the rating up (preserving the onboarding-gate
  behaviour the existing customer tests assert);
* the result is deterministic and the factor weights are surfaced for audit.
"""

from app import risk_rating as rr

# The monitoring high-risk-country set the engine reuses at the call site.
HIGH_RISK = {"IR", "KP", "SY", "CU", "SD"}


def test_clean_low_risk_customer_rates_low():
    """A US natural person, no high-risk occupation, no hit → low."""
    result = rr.rate_customer(
        nationality="us",
        schema="Person",
        occupation="Teacher",
        top_score=0.0,
        topics=[],
        high_risk_countries=HIGH_RISK,
    )
    assert result.band == "low"
    assert result.score < rr.DEFAULT_MEDIUM_THRESHOLD


def test_clean_high_risk_geography_rates_above_low():
    """The core R1 fix: a CLEAN customer (no hit) in a high-risk jurisdiction
    must NOT auto-rate low just because the screening score was 0."""
    result = rr.rate_customer(
        nationality="ir",
        schema="Person",
        occupation="Teacher",
        top_score=0.0,
        topics=[],
        high_risk_countries=HIGH_RISK,
    )
    assert result.band != "low"
    # The geography factor is the driver, surfaced in the rationale.
    geo = next(f for f in result.factors if f.key == rr.FACTOR_GEOGRAPHY)
    assert geo.contribution > 0


def test_high_risk_geography_plus_occupation_reaches_medium():
    """Geography + a cash-intensive occupation reach at least medium with no hit."""
    result = rr.rate_customer(
        nationality="ir",
        occupation="Currency exchange operator",
        top_score=0.0,
        topics=[],
        high_risk_countries=HIGH_RISK,
    )
    assert result.band in ("medium", "high")
    occ = next(f for f in result.factors if f.key == rr.FACTOR_OCCUPATION)
    assert occ.contribution > 0


def test_false_positive_match_does_not_force_high():
    """A clean US customer with only a WEAK name match (no risk topics) must not
    be rated high — the raw similarity is a bounded, gated input."""
    result = rr.rate_customer(
        nationality="us",
        schema="Person",
        occupation="Teacher",
        top_score=0.7,  # a borderline name match, no topics
        topics=[],
        high_risk_countries=HIGH_RISK,
    )
    assert result.band != "high"


def test_even_a_strong_lone_match_without_topics_is_not_high():
    """Even a high-similarity name match, with NO sanctions/PEP/adverse topics,
    cannot reach high on the match alone — match is capped well below high."""
    result = rr.rate_customer(
        nationality="us",
        occupation="Teacher",
        top_score=0.98,
        topics=[],
        high_risk_countries=HIGH_RISK,
    )
    match = next(f for f in result.factors if f.key == rr.FACTOR_SCREENING_MATCH)
    assert match.contribution <= match.weight
    assert result.band != "high"


def test_sanctions_pep_hit_rates_high():
    """The onboarding-gate behaviour the customer tests rely on: a strong
    sanctions+PEP hit (the Putin case) rates high."""
    result = rr.rate_customer(
        nationality="ru",
        schema="Person",
        top_score=0.95,
        topics=["role.pep", "sanction"],
        high_risk_countries=HIGH_RISK,
    )
    assert result.band == "high"
    keys = {f.key for f in result.factors if f.contribution > 0}
    assert rr.FACTOR_SANCTIONS in keys
    assert rr.FACTOR_PEP in keys


def test_weak_match_with_topics_is_half_weighted():
    """Topics riding a weak match are half-weighted (pending review), so a 60%
    name match tagged sanctions does not alone clear high."""
    weak = rr.rate_customer(top_score=0.6, topics=["sanction"], high_risk_countries=HIGH_RISK)
    strong = rr.rate_customer(top_score=0.95, topics=["sanction"], high_risk_countries=HIGH_RISK)
    weak_sanc = next(f for f in weak.factors if f.key == rr.FACTOR_SANCTIONS)
    strong_sanc = next(f for f in strong.factors if f.key == rr.FACTOR_SANCTIONS)
    assert weak_sanc.contribution < strong_sanc.contribution


def test_score_is_capped_at_100():
    result = rr.rate_customer(
        nationality="ir",
        schema="Company",
        occupation="Casino and currency exchange",
        top_score=1.0,
        topics=["sanction", "role.pep", "crime.fraud"],
        high_risk_countries=HIGH_RISK,
    )
    assert result.score <= 100.0
    assert result.band == "high"


def test_factors_are_transparent_and_deterministic():
    args = dict(nationality="ir", occupation="Teacher", top_score=0.0, high_risk_countries=HIGH_RISK)
    a = rr.rate_customer(**args)
    b = rr.rate_customer(**args)
    assert a.score == b.score and a.band == b.band
    # Every factor carries a key, label, weight, contribution and a detail string.
    for f in a.factors:
        assert f.key and f.label and f.detail
        assert 0.0 <= f.contribution <= f.weight
    # reasons() lists only the factors that actually moved the score.
    assert all(label for label in a.reasons)


def test_company_entity_type_adds_bounded_risk():
    person = rr.rate_customer(nationality="us", schema="Person", high_risk_countries=HIGH_RISK)
    company = rr.rate_customer(nationality="us", schema="Company", high_risk_countries=HIGH_RISK)
    assert company.score > person.score
    ent = next(f for f in company.factors if f.key == rr.FACTOR_ENTITY_TYPE)
    assert ent.contribution > 0
