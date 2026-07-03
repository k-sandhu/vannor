"""Data-access + onboarding orchestration for the customer master (ADR 0007).

The onboarding gate lives here: :func:`onboard` records the screening run, creates
the customer, and decides the initial status — a clean screen auto-activates, a
hit leaves the customer ``pending`` and raises an onboarding alert. Promoting a
pending customer is a maker-checker disposition (:func:`decide`, manager-gated at
the route).
"""

from __future__ import annotations

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import alert_repo, repository as repo, risk_rating
from .config import settings
from .models import Customer, CustomerEvent, CustomerRiskRating, new_id, now_ms
from .risk_rating import RatingResult
from .schemas import (
    CustomerCreate,
    CustomerEventOut,
    CustomerKycUpdate,
    CustomerOut,
    RatingFactorOut,
    RiskRatingOut,
    ScreenRequest,
    ScreenResponse,
)


class InvalidCustomerTransition(Exception):
    """Raised when a customer disposition is not legal from the current status."""


def _top_hit(result: ScreenResponse):
    return max(result.hits, key=lambda h: h.score, default=None)


# Human-readable labels for the risk-reason chips, seeded from the screening hit's
# FtM topics (display context only — NOT a rating engine; see issue #269 / R1).
_TOPIC_LABELS = {
    "sanction": "Sanctions match",
    "role.pep": "PEP match",
    "pep": "PEP match",
    "crime": "Crime-linked",
    "crime.fraud": "Fraud-linked",
    "crime.fin": "Financial-crime-linked",
    "crime.terror": "Terrorism-linked",
    "wanted": "Wanted",
    "debarment": "Debarred",
}


def _risk_reasons_from_topics(topics: list[str]) -> list[str]:
    """Map a hit's topics to short, de-duplicated display labels (order-stable)."""
    reasons: list[str] = []
    for t in topics:
        label = _TOPIC_LABELS.get(t)
        if label is None and "pep" in t:
            label = "PEP match"
        elif label is None and t.startswith("sanction"):
            label = "Sanctions match"
        elif label is None and t.startswith("crime"):
            label = "Crime-linked"
        if label and label not in reasons:
            reasons.append(label)
    return reasons


def _factors_to_json(result: RatingResult) -> list[dict]:
    """Serialize the engine's factor breakdown for the JSON column / history."""
    return [
        {
            "key": f.key,
            "label": f.label,
            "weight": f.weight,
            "contribution": f.contribution,
            "detail": f.detail,
        }
        for f in result.factors
    ]


def rate(customer_or_data, result: ScreenResponse) -> RatingResult:
    """Run the factor-based rating engine for an onboarding customer.

    Accepts the onboarding ``CustomerCreate`` (or any object exposing the same
    attributes) plus the screening result, and returns the engine's transparent
    :class:`RatingResult`. The screening hit feeds in as ONE bounded input (top
    score + topics), never as the whole rating (audit R1)."""
    top = _top_hit(result)
    top_score = top.score if top else 0.0
    topics = list(top.topics or []) if top else []
    return risk_rating.rate_customer(
        nationality=getattr(customer_or_data, "nationality", None),
        country=getattr(customer_or_data, "country", None),
        schema=getattr(customer_or_data, "schema_", None) or "Person",
        occupation=getattr(customer_or_data, "occupation", None),
        business_activity=getattr(customer_or_data, "business_activity", None),
        top_score=top_score,
        topics=topics,
        high_risk_countries=settings.high_risk_country_set,
    )


def _typology_for(topics: list[str]) -> str:
    if any(t == "sanction" or t.startswith("sanction") for t in topics):
        return "sanctions"
    if any(t == "pep" or t.startswith("role.pep") or "pep" in t for t in topics):
        return "pep"
    return "sanctions"


async def _next_seq(session: AsyncSession) -> int:
    return (await session.scalar(select(func.coalesce(func.max(Customer.seq), 0)))) + 1


async def onboard(
    session: AsyncSession,
    data: CustomerCreate,
    screen_req: ScreenRequest,
    result: ScreenResponse,
    actor: str,
) -> Customer:
    """Create a customer from an onboarding screen (the run already happened).

    The route performs the yente call (it owns the HTTP client) and hands the
    result here; this keeps persistence + the gate decision in one place.
    """
    run = await repo.record_run(session, screen_req, result, actor)

    top = _top_hit(result)
    top_score = top.score if top else 0.0
    # The onboarding ALERT still keys off the raw screening score (it is a
    # sanctions-hit alert, a distinct concern from the CDD rating).
    flagged = top_score >= settings.risk_medium_threshold
    # Display-only context for the Workbench suitability header (issue #269):
    # why this customer looks risky, derived from the top hit's screening topics.
    risk_reasons = _risk_reasons_from_topics(list(top.topics or [])) if top else []

    # The CDD risk RATING is the factor engine's output (audit R1, issue #290) —
    # geography/occupation/entity-type/PEP-sanctions flags + the match as ONE
    # bounded input — NOT the top sanctions-match score. ``risk_score`` is the
    # 0..100 factor score; ``risk`` is the engine's band.
    rating = rate(data, result)

    seq = await _next_seq(session)
    now = now_ms()
    customer = Customer(
        id=new_id(),
        seq=seq,
        ref=f"CUST-{seq:06d}",
        created_ts=now,
        updated_ts=now,
        name=data.name,
        schema_=data.schema_,
        nationality=data.nationality,
        branch=data.branch,
        birth_date=data.birth_date,
        id_number=data.id_number,
        passport_number=data.passport_number,
        registration_number=data.registration_number,
        address=data.address,
        risk=rating.band,
        risk_score=rating.score,
        risk_factors=_factors_to_json(rating),
        risk_reasons=risk_reasons,
        status="pending",
        screening_run_id=run.id,
        screened_ts=now,
        created_by=actor,
    )
    # Effective-dated history: the computed rating at onboarding (append-only).
    customer.risk_ratings = [
        CustomerRiskRating(
            id=new_id(),
            ts=now,
            source="computed",
            band=rating.band,
            score=rating.score,
            factors=_factors_to_json(rating),
            actor=actor,
            rationale="Computed at onboarding from CDD factors",
        )
    ]
    customer.events.append(
        CustomerEvent(
            id=new_id(), ts=now, actor=actor, type="created", to_status="pending", is_system=True
        )
    )
    customer.events.append(
        CustomerEvent(
            id=new_id(),
            ts=now,
            actor=actor,
            type="screened",
            text=f"screened: {result.total} candidate(s), top {int(top_score * 100)}%",
            is_system=True,
        )
    )
    customer.events.append(
        CustomerEvent(
            id=new_id(),
            ts=now,
            actor=actor,
            type="risk_rating",
            text=(
                f"risk rated {rating.band} ({int(rating.score)}/100) from "
                f"{len(rating.reasons)} factor(s): {', '.join(rating.reasons) or 'none'}"
            )[:2000],
            is_system=True,
        )
    )

    if not flagged:
        # Clean enough to auto-activate — no manager needed.
        customer.status = "active"
        customer.events.append(
            CustomerEvent(
                id=new_id(),
                ts=now,
                actor=actor,
                type="decision",
                from_status="pending",
                to_status="active",
                text="auto-cleared (no screening hit above threshold)",
                is_system=True,
            )
        )

    session.add(customer)
    await session.commit()
    await session.refresh(customer)

    if flagged and top is not None:
        topics = list(top.topics or [])
        await alert_repo.create_alert(
            session,
            source="onboarding",
            typology=_typology_for(topics),
            severity=settings.severity_band(top_score),
            score=top_score,
            subject_name=data.name,
            customer_id=customer.id,
            entity_id=top.id,
            detail={
                "rule": "Onboarding screening hit",
                "caption": top.caption,
                "datasets": list(top.datasets or []),
                "topics": topics,
                "customerRef": customer.ref,
            },
        )

    return customer


async def decide(
    session: AsyncSession, customer: Customer, decision: str, actor: str, note: str | None
) -> Customer:
    """Maker-checker onboarding disposition: activate or reject a pending customer."""
    if customer.status != "pending":
        raise InvalidCustomerTransition(
            f"customer {customer.ref} is '{customer.status}', not 'pending'"
        )
    if decision not in ("activate", "reject"):
        raise InvalidCustomerTransition(f"unknown decision '{decision}'")
    target = "active" if decision == "activate" else "rejected"
    now = now_ms()
    customer.events.append(
        CustomerEvent(
            id=new_id(),
            ts=now,
            actor=actor,
            type="decision",
            from_status="pending",
            to_status=target,
            text=(note or "").strip() or None,
        )
    )
    customer.status = target
    customer.updated_ts = now
    await session.commit()
    await session.refresh(customer)
    return customer


async def set_risk_override(
    session: AsyncSession, customer: Customer, band: str, rationale: str, actor: str
) -> Customer:
    """Apply a manual manager override of the customer's risk band (maker-checker).

    The override supersedes the computed band for display, but the computed
    rating is retained (in ``risk_factors`` + the history table). An append-only
    ``customer_risk_ratings`` row and an immutable ``CustomerEvent`` record who
    overrode, when, to what, and why. Manager-gated at the route."""
    now = now_ms()
    prior = customer.risk
    customer.risk_override_band = band
    customer.risk_override_by = actor
    customer.risk_override_ts = now
    customer.risk_override_rationale = rationale
    # The effective band is the override.
    customer.risk = band
    customer.updated_ts = now
    customer.risk_ratings.append(
        CustomerRiskRating(
            id=new_id(),
            ts=now,
            source="override",
            band=band,
            score=customer.risk_score,
            factors=list(customer.risk_factors or []),
            actor=actor,
            rationale=rationale,
        )
    )
    customer.events.append(
        CustomerEvent(
            id=new_id(),
            ts=now,
            actor=actor,
            type="risk_rating",
            text=f"risk band overridden {prior} → {band}: {rationale}"[:2000],
        )
    )
    await session.commit()
    await session.refresh(customer)
    return customer


async def list_risk_ratings(
    session: AsyncSession, customer_id: str
) -> list[CustomerRiskRating]:
    """The customer's effective-dated rating history, newest first (append-only)."""
    stmt = (
        select(CustomerRiskRating)
        .where(CustomerRiskRating.customer_id == customer_id)
        .order_by(CustomerRiskRating.ts.desc())
    )
    return list((await session.scalars(stmt)).all())


def to_risk_rating_out(rating: CustomerRiskRating) -> RiskRatingOut:
    return RiskRatingOut(
        ts=rating.ts,
        source=rating.source,
        band=rating.band,
        score=rating.score,
        actor=rating.actor,
        rationale=rating.rationale,
        factors=[RatingFactorOut(**f) for f in (rating.factors or [])],
    )


async def update_kyc(
    session: AsyncSession, customer: Customer, data: CustomerKycUpdate, actor: str
) -> Customer:
    """Apply a KYC/EDD field update and append an immutable ``kyc`` audit event.

    Only fields present in the request (non-``None``) are written; this is a
    display/context update and does **not** touch the risk band or status. The
    audit row (``CustomerEvent type="kyc"``) records who changed what, when —
    the Module H invariant — with a compact summary of the changed fields."""
    now = now_ms()
    changed: list[str] = []
    # The editable subset (``note`` is audit metadata, not a stored field).
    for field in (
        "kyc_review_ts",
        "next_review_ts",
        "sof_status",
        "sow_status",
        "occupation",
        "business_activity",
        "expected_monthly_turnover",
        "expected_currencies",
    ):
        value = getattr(data, field)
        if value is not None and getattr(customer, field) != value:
            setattr(customer, field, value)
            changed.append(field)

    note = (data.note or "").strip()
    summary = ", ".join(changed) if changed else "no field changes"
    text = f"KYC updated: {summary}"
    if note:
        text = f"{text} — {note}"
    customer.events.append(
        CustomerEvent(
            id=new_id(),
            ts=now,
            actor=actor,
            type="kyc",
            text=text[:2000],
        )
    )
    customer.updated_ts = now
    await session.commit()
    await session.refresh(customer)
    return customer


async def get_customer(session: AsyncSession, customer_id: str) -> Customer | None:
    return await session.get(Customer, customer_id)


async def resolve_customer(session: AsyncSession, key: str) -> Customer | None:
    """Look up a customer by internal id or by ``CUST-…`` ref (ingest helper)."""
    found = await session.get(Customer, key)
    if found:
        return found
    return await session.scalar(select(Customer).where(Customer.ref == key).limit(1))


async def list_customers(
    session: AsyncSession,
    *,
    status: str | None = None,
    q: str | None = None,
    risk: str | None = None,
    limit: int = 200,
    offset: int = 0,
) -> list[Customer]:
    stmt = select(Customer).order_by(Customer.created_ts.desc())
    if status and status != "all":
        stmt = stmt.where(Customer.status == status)
    if risk:
        stmt = stmt.where(Customer.risk == risk)
    if q:
        like = f"%{q}%"
        stmt = stmt.where(or_(Customer.name.ilike(like), Customer.ref.ilike(like)))
    stmt = stmt.limit(limit).offset(offset)
    return list((await session.scalars(stmt)).all())


def to_customer_out(customer: Customer, *, open_alerts: int = 0, include_events: bool = False) -> CustomerOut:
    events: list[CustomerEventOut] = []
    if include_events:
        events = [
            CustomerEventOut(
                ts=e.ts,
                actor=e.actor,
                type=e.type,
                from_status=e.from_status,
                to_status=e.to_status,
                text=e.text,
            )
            for e in sorted(customer.events, key=lambda e: e.ts)
        ]
    return CustomerOut(
        id=customer.id,
        ref=customer.ref,
        created_ts=customer.created_ts,
        updated_ts=customer.updated_ts,
        name=customer.name,
        schema=customer.schema_,
        nationality=customer.nationality,
        branch=customer.branch,
        birth_date=customer.birth_date,
        id_number=customer.id_number,
        passport_number=customer.passport_number,
        registration_number=customer.registration_number,
        address=customer.address,
        risk=customer.risk,
        risk_score=customer.risk_score,
        risk_factors=[RatingFactorOut(**f) for f in (customer.risk_factors or [])],
        risk_override_band=customer.risk_override_band,
        risk_override_by=customer.risk_override_by,
        risk_override_ts=customer.risk_override_ts,
        risk_override_rationale=customer.risk_override_rationale,
        status=customer.status,
        screening_run_id=customer.screening_run_id,
        screened_ts=customer.screened_ts,
        kyc_review_ts=customer.kyc_review_ts,
        next_review_ts=customer.next_review_ts,
        risk_reasons=list(customer.risk_reasons or []),
        sof_status=customer.sof_status,
        sow_status=customer.sow_status,
        occupation=customer.occupation,
        business_activity=customer.business_activity,
        expected_monthly_turnover=customer.expected_monthly_turnover,
        expected_currencies=list(customer.expected_currencies or []),
        created_by=customer.created_by,
        open_alerts=open_alerts,
        events=events,
    )
