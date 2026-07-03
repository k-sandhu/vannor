"""Multi-factor customer risk-rating engine (issue #290, audit R1).

The headline correctness fix: a customer's CDD risk **rating** must be a
multi-factor assessment (FATF R.10), **not** the top sanctions-match similarity
score. Before this module, ``customer_repo.onboard`` set ``risk =
risk_band(top_score)`` — so a clean customer in a high-risk geography auto-rated
*low*, and a 70%% false-positive name match inflated an otherwise-clean customer
to *medium*. Both are wrong.

This module is **pure** (no DB, no I/O, deterministic): given a customer's
attributes and its onboarding screening result, it produces a transparent,
weighted :class:`RatingResult` — a 0..100 score, a band, and the list of factors
that produced it (each with its weight, contribution and a human detail string).
That rationale is what the analyst sees and what the rating-history row stores.

Design rules (so the engine is defensible and testable):

* **The screening match is ONE bounded input, never the whole score.** A
  *sanctions* or *PEP* topic on a real, high-confidence hit is a strong FLAG
  factor (it should drive the rating up). But the raw match *similarity* — which
  can be a false positive — contributes only a small, capped amount, and only
  when the match is reasonably strong. A lone weak/moderate name match with no
  risk topics therefore cannot force a customer to *high*.
* **A clean customer can still rate medium/high on inherent factors alone** —
  high-risk geography (reusing the monitoring ``HIGH_RISK_COUNTRIES`` list) plus
  a high-risk occupation/business activity can reach *medium* with no hit at all.
* **Weights are documented constants**; the band comes from configurable
  thresholds (mirrors ``settings.risk_band`` style, but over the 0..100 factor
  score rather than the 0..1 similarity).

The result is intentionally additive and capped at 100. Factors that do not
apply contribute 0 but are *not* emitted (we only surface factors that moved the
needle, plus the always-present geography/screening anchors), keeping the
rationale readable.
"""

from __future__ import annotations

from dataclasses import dataclass, field

# --- factor catalogue --------------------------------------------------------
# Every factor key is stable (stored in history JSON + surfaced in the UI). The
# label is a short English noun phrase; the UI maps the key to an i18n string and
# falls back to this label. ``weight`` is the maximum points the factor can add.

FACTOR_GEOGRAPHY = "geography"
FACTOR_OCCUPATION = "occupation"
FACTOR_ENTITY_TYPE = "entity_type"
FACTOR_PEP = "pep"
FACTOR_SANCTIONS = "sanctions"
FACTOR_ADVERSE_TOPICS = "adverse_topics"
FACTOR_SCREENING_MATCH = "screening_match"

# Maximum points each factor can contribute. These are deliberately tuned so:
#   * geography (35) + occupation (20) can reach 55 → medium with NO hit at all;
#   * a confirmed sanctions flag on a strong match (70) alone clears the high
#     threshold — a true sanctions match is the single most decision-relevant
#     CDD signal and must rate high on its own;
#   * a PEP flag (40) alone reaches medium (PEP is enhanced-diligence, not
#     automatically high);
#   * the raw screening-match similarity is capped low (15) and gated on a strong
#     match, so a lone false-positive (no risk topics) can never reach high.
_WEIGHTS: dict[str, float] = {
    FACTOR_GEOGRAPHY: 35.0,
    FACTOR_OCCUPATION: 20.0,
    FACTOR_ENTITY_TYPE: 10.0,
    FACTOR_PEP: 40.0,
    FACTOR_SANCTIONS: 70.0,
    FACTOR_ADVERSE_TOPICS: 30.0,
    FACTOR_SCREENING_MATCH: 15.0,
}

# Band thresholds over the 0..100 factor score. Defaults are chosen so the
# scenarios above land where compliance expects: a high-risk jurisdiction alone
# (35) clears ``medium`` (a clean customer in a sanctioned-exposure geography is
# never "low risk"); a sanctions flag (50) clears ``high``. ``rate_customer``
# accepts overrides so an operator can retune without a code change.
DEFAULT_HIGH_THRESHOLD = 70.0
DEFAULT_MEDIUM_THRESHOLD = 35.0

# High-risk-occupation / business-activity keywords (substring match, lower-cased).
# Deliberately small + transparent — the pilot's first slice, not an exhaustive
# taxonomy. These are the classic cash-intensive / sanctions-exposure / opacity
# occupations a first-pass CDD model flags for enhanced diligence.
HIGH_RISK_OCCUPATION_KEYWORDS: tuple[str, ...] = (
    "cash",
    "money service",
    "money services",
    "msb",
    "exchange",
    "currency exchange",
    "remittance",
    "hawala",
    "casino",
    "gambling",
    "betting",
    "crypto",
    "virtual asset",
    "precious metal",
    "gold",
    "jewel",
    "arms",
    "weapon",
    "defen",  # defence / defense
    "real estate",
    "art dealer",
    "antiqu",
    "import",
    "export",
    "shell",
    "nominee",
    "trust",
)

# Topic prefixes that are strong adverse signals beyond sanctions/PEP.
_ADVERSE_TOPIC_PREFIXES: tuple[str, ...] = ("crime", "wanted", "debarment")

# A screening match only contributes its (capped, similarity-scaled) points when
# it is reasonably confident — below this, a name match is treated as noise so a
# weak false positive cannot move the rating.
_SCREENING_MATCH_FLOOR = 0.7


@dataclass(frozen=True)
class RatingFactor:
    """One contributing factor in a rating, with its transparent rationale."""

    key: str
    label: str
    weight: float
    contribution: float
    detail: str


@dataclass(frozen=True)
class RatingResult:
    """The engine's output: a banded score plus the factors that produced it."""

    score: float  # 0..100, rounded
    band: str  # high | medium | low
    factors: list[RatingFactor] = field(default_factory=list)

    @property
    def reasons(self) -> list[str]:
        """Short display labels for the factors that actually contributed (>0)."""
        return [f.label for f in self.factors if f.contribution > 0]


def _band(score: float, *, high: float, medium: float) -> str:
    if score >= high:
        return "high"
    if score >= medium:
        return "medium"
    return "low"


def _geography_factor(
    nationality: str | None, country: str | None, high_risk: set[str]
) -> RatingFactor:
    codes = [c.strip().upper() for c in (nationality, country) if c and c.strip()]
    hit = next((c for c in codes if c[:2] in high_risk or c in high_risk), None)
    weight = _WEIGHTS[FACTOR_GEOGRAPHY]
    if hit:
        return RatingFactor(
            key=FACTOR_GEOGRAPHY,
            label="High-risk geography",
            weight=weight,
            contribution=weight,
            detail=f"Nationality/country '{hit}' is on the high-risk jurisdiction list",
        )
    shown = codes[0] if codes else "unknown"
    return RatingFactor(
        key=FACTOR_GEOGRAPHY,
        label="Geography",
        weight=weight,
        contribution=0.0,
        detail=f"Jurisdiction '{shown}' is not on the high-risk list",
    )


def _occupation_factor(occupation: str | None, business_activity: str | None) -> RatingFactor | None:
    weight = _WEIGHTS[FACTOR_OCCUPATION]
    haystacks = [s.lower() for s in (occupation, business_activity) if s and s.strip()]
    if not haystacks:
        return None  # nothing captured → no factor (don't penalise missing data)
    for text in haystacks:
        for kw in HIGH_RISK_OCCUPATION_KEYWORDS:
            if kw in text:
                source = occupation if (occupation and kw in occupation.lower()) else business_activity
                return RatingFactor(
                    key=FACTOR_OCCUPATION,
                    label="High-risk occupation/activity",
                    weight=weight,
                    contribution=weight,
                    detail=f"'{(source or '').strip()}' matches high-risk activity '{kw}'",
                )
    return RatingFactor(
        key=FACTOR_OCCUPATION,
        label="Occupation/activity",
        weight=weight,
        contribution=0.0,
        detail="Occupation/business activity is not high-risk",
    )


def _entity_type_factor(schema: str | None) -> RatingFactor | None:
    # Legal entities (companies/orgs) carry more inherent ML risk than a natural
    # person (opacity of beneficial ownership). A small, bounded uplift.
    if not schema or schema.strip().lower() == "person":
        return None
    weight = _WEIGHTS[FACTOR_ENTITY_TYPE]
    return RatingFactor(
        key=FACTOR_ENTITY_TYPE,
        label="Legal entity",
        weight=weight,
        contribution=weight,
        detail=f"Entity type '{schema}' carries higher inherent risk than a natural person",
    )


def _topic_factors(topics: list[str], match_strong: bool) -> list[RatingFactor]:
    """PEP / sanctions / adverse-media FLAG factors from a hit's FtM topics.

    These are flags, not similarity: a confirmed sanctions/PEP topic on a real
    hit is a strong driver. We only treat the topics as decision-relevant when
    the match is reasonably strong (``match_strong``) — topics riding a weak,
    likely-false-positive name match are not given full weight.
    """
    factors: list[RatingFactor] = []
    lowered = [t.lower() for t in topics]
    is_sanction = any(t == "sanction" or t.startswith("sanction") for t in lowered)
    is_pep = any("pep" in t for t in lowered)
    adverse = [t for t in lowered if any(t.startswith(p) for p in _ADVERSE_TOPIC_PREFIXES)]

    if is_sanction:
        w = _WEIGHTS[FACTOR_SANCTIONS]
        contrib = w if match_strong else w * 0.5
        factors.append(
            RatingFactor(
                key=FACTOR_SANCTIONS,
                label="Sanctions exposure",
                weight=w,
                contribution=contrib,
                detail=(
                    "Screening hit carries a sanctions topic"
                    + ("" if match_strong else " (weak match — half weight pending review)")
                ),
            )
        )
    if is_pep:
        w = _WEIGHTS[FACTOR_PEP]
        contrib = w if match_strong else w * 0.5
        factors.append(
            RatingFactor(
                key=FACTOR_PEP,
                label="PEP exposure",
                weight=w,
                contribution=contrib,
                detail=(
                    "Screening hit carries a PEP topic"
                    + ("" if match_strong else " (weak match — half weight pending review)")
                ),
            )
        )
    if adverse:
        w = _WEIGHTS[FACTOR_ADVERSE_TOPICS]
        contrib = w if match_strong else w * 0.5
        factors.append(
            RatingFactor(
                key=FACTOR_ADVERSE_TOPICS,
                label="Adverse media / crime topics",
                weight=w,
                contribution=contrib,
                detail="Screening hit carries crime/wanted/debarment topics: "
                + ", ".join(sorted(set(adverse))),
            )
        )
    return factors


def _screening_match_factor(top_score: float) -> RatingFactor:
    """The raw match *similarity* as a small, capped input.

    Below the floor, the match is treated as noise (0 contribution) so a weak
    false positive does not move the rating. At/above the floor it contributes a
    small amount scaled across [floor, 1.0], capped at its weight — never enough
    to reach ``high`` on its own.
    """
    weight = _WEIGHTS[FACTOR_SCREENING_MATCH]
    if top_score < _SCREENING_MATCH_FLOOR:
        return RatingFactor(
            key=FACTOR_SCREENING_MATCH,
            label="Screening match",
            weight=weight,
            contribution=0.0,
            detail=(
                f"Top match {int(top_score * 100)}% is below the {int(_SCREENING_MATCH_FLOOR * 100)}%"
                " confidence floor — treated as a possible false positive, not a rating driver"
            ),
        )
    span = 1.0 - _SCREENING_MATCH_FLOOR
    scaled = (top_score - _SCREENING_MATCH_FLOOR) / span if span > 0 else 1.0
    contrib = round(min(weight, weight * scaled), 1)
    return RatingFactor(
        key=FACTOR_SCREENING_MATCH,
        label="Screening match",
        weight=weight,
        contribution=contrib,
        detail=f"Top match similarity {int(top_score * 100)}% (bounded input)",
    )


def rate_customer(
    *,
    nationality: str | None = None,
    country: str | None = None,
    schema: str | None = "Person",
    occupation: str | None = None,
    business_activity: str | None = None,
    top_score: float = 0.0,
    topics: list[str] | None = None,
    high_risk_countries: set[str] | None = None,
    high_threshold: float = DEFAULT_HIGH_THRESHOLD,
    medium_threshold: float = DEFAULT_MEDIUM_THRESHOLD,
) -> RatingResult:
    """Rate a customer from its CDD attributes + onboarding screening signal.

    All inputs are plain values (no ORM/DB), so this is trivially unit-testable
    and reusable from re-rating jobs later. The screening signal is split into a
    flag component (``topics``) and a bounded similarity component (``top_score``)
    — see the module docstring.
    """
    topics = topics or []
    high_risk = high_risk_countries or set()
    match_strong = top_score >= _SCREENING_MATCH_FLOOR

    factors: list[RatingFactor] = [
        _geography_factor(nationality, country, high_risk),
    ]
    occ = _occupation_factor(occupation, business_activity)
    if occ is not None:
        factors.append(occ)
    ent = _entity_type_factor(schema)
    if ent is not None:
        factors.append(ent)
    factors.extend(_topic_factors(topics, match_strong))
    factors.append(_screening_match_factor(top_score))

    raw = sum(f.contribution for f in factors)
    score = round(min(100.0, raw), 1)
    band = _band(score, high=high_threshold, medium=medium_threshold)
    return RatingResult(score=score, band=band, factors=factors)
