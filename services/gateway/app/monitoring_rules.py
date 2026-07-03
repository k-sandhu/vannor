"""Pure validation for configurable monitoring-rule parameters (ADR 0017).

A monitoring rule is a *parameterized instance of one of the three known
typologies* — never a free-form DSL. This module is the guardrail: it defines a
bounded Pydantic params model per typology (positive thresholds, counts >= 1, a
window inside ``MAX_MONITORING_WINDOW_MS``, ISO-2 country codes) and a single
``validate_params`` dispatcher that the rule store (create/edit) and the
simulation candidate path both call. No DB, no I/O — a sibling to
:mod:`app.monitoring` (which *runs* the rules; this *validates* them).

An unknown typology or an out-of-bounds value raises :class:`InvalidRule`, which
the routes translate into a ``422``.
"""

from __future__ import annotations

from pydantic import ConfigDict, Field, ValidationError, field_validator, model_validator
from pydantic.alias_generators import to_camel

from .config import settings
from .monitoring import HIGH_RISK_COUNTRY, STRUCTURING, TYPOLOGIES, VELOCITY
from .schemas import CamelModel


class InvalidRule(ValueError):
    """A rule's typology or params failed validation (route → 422)."""


def _check_window(value: int | None) -> int:
    """Normalize + bound a look-back window (epoch-ms). ``None`` → the configured
    default so ``windowMs`` is optional on a create request."""
    window = settings.monitoring_window_ms if value is None else int(value)
    if window <= 0:
        raise ValueError("windowMs must be > 0")
    if window > settings.max_monitoring_window_ms:
        raise ValueError(f"windowMs exceeds the maximum of {settings.max_monitoring_window_ms}")
    return window


class _WindowedParams(CamelModel):
    """Shared optional look-back window, normalized + bounded after validation.

    ``extra="forbid"`` makes this a real guardrail: an unknown or mistyped params
    key (e.g. ``windowms`` instead of ``windowMs``) raises a ``422`` instead of
    being silently dropped and falling back to the engine default. Re-declares
    ``alias_generator``/``populate_by_name`` because assigning ``model_config`` on
    a subclass *replaces* the inherited dict in Pydantic v2 — omitting them would
    break camelCase aliasing."""

    model_config = ConfigDict(
        alias_generator=to_camel, populate_by_name=True, extra="forbid"
    )

    window_ms: int | None = None

    @model_validator(mode="after")
    def _normalize_window(self) -> "_WindowedParams":
        self.window_ms = _check_window(self.window_ms)
        return self


class StructuringParams(_WindowedParams):
    """Structuring / smurfing: ``minCount`` sub-threshold cash credits in window."""

    amount_threshold: float = Field(..., gt=0)
    min_count: int = Field(..., ge=1, le=10_000)


class VelocityParams(_WindowedParams):
    """Velocity: more than ``minCount`` transfers in window summing > ``sumThreshold``."""

    min_count: int = Field(..., ge=1, le=10_000)
    sum_threshold: float = Field(..., gt=0)


class HighRiskCountryParams(_WindowedParams):
    """High-risk cross-border: a transfer to/from one of ``countries`` (ISO-2)."""

    # Bounded: the ISO-3166 alpha-2 space is ~250 codes, so 250 is a generous cap
    # that also caps the per-anchor set rebuild cost during a simulation replay.
    countries: list[str] = Field(..., min_length=1, max_length=250)

    @field_validator("countries")
    @classmethod
    def _iso2(cls, value: list[str]) -> list[str]:
        out: list[str] = []
        for code in value:
            s = str(code).strip().upper()
            if len(s) != 2 or not s.isalpha():
                raise ValueError(f"invalid ISO-2 country code: {code!r}")
            if s not in out:
                out.append(s)
        if not out:
            raise ValueError("countries must not be empty")
        return out


_PARAMS_MODELS: dict[str, type[_WindowedParams]] = {
    STRUCTURING: StructuringParams,
    VELOCITY: VelocityParams,
    HIGH_RISK_COUNTRY: HighRiskCountryParams,
}


def _first_error(exc: ValidationError) -> str:
    err = exc.errors()[0]
    loc = ".".join(str(p) for p in err.get("loc", ()))
    return f"{loc}: {err.get('msg')}" if loc else str(err.get("msg"))


def validate_params(typology: str, raw: dict | None) -> dict:
    """Validate + normalize a rule's params for its typology.

    Returns a normalized **camelCase** params dict (the shape stored in the DB
    JSON column and read by :mod:`app.monitoring`). Raises :class:`InvalidRule`
    on an unknown typology or any out-of-bounds value.
    """
    model = _PARAMS_MODELS.get(typology)
    if model is None:
        raise InvalidRule(
            f"unknown typology {typology!r}; allowed: {', '.join(TYPOLOGIES)}"
        )
    try:
        parsed = model.model_validate(raw or {})
    except ValidationError as exc:
        raise InvalidRule(_first_error(exc)) from exc
    return parsed.model_dump(by_alias=True)
