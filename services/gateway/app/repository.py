"""Data-access layer for screening history, cases and analytics.

Pure async functions over an ``AsyncSession`` — the route layer owns the session
and the HTTP concerns (auth, status codes); this module owns persistence and the
mapping to API schemas.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import case_sm
from .config import settings
from .models import Alert, Case, CaseEvent, Customer, ScreeningRun, new_id, now_ms
from .schemas import (
    ActivityPoint,
    AnalyticsSummary,
    CaseCreate,
    CaseEventOut,
    CaseNoteOut,
    CaseOut,
    HistoryItem,
    RiskDistribution,
    ScreenHit,
    ScreenRequest,
    ScreenResponse,
)

MAX_STORED_HITS = 25

# Case statuses that are still "active" (open work). A disposed case
# (confirmed/cleared) is never overdue — the SLA clock stops at disposition.
_ACTIVE_CASE_STATUSES = {"open", "in_review", "escalated"}


# --- screening history -------------------------------------------------------


async def record_run(
    session: AsyncSession, req: ScreenRequest, result: ScreenResponse, user: str
) -> ScreeningRun:
    """Persist one screening run + capped hit snapshot."""
    top_score = max((h.score for h in result.hits), default=0.0)
    run = ScreeningRun(
        id=new_id(),
        ts=now_ms(),
        source=req.source or "adhoc",
        user=user,
        subject_name=req.name,
        entity_schema=req.entity_schema,
        dataset=result.dataset,
        birth_date=req.birth_date,
        nationality=req.nationality,
        total=result.total,
        top_score=top_score,
        top_risk=settings.risk_band(top_score),
        hits=[h.model_dump(by_alias=True) for h in result.hits[:MAX_STORED_HITS]],
    )
    session.add(run)
    await session.commit()
    return run


def to_history_item(run: ScreeningRun) -> HistoryItem:
    return HistoryItem(
        id=run.id,
        ts=run.ts,
        source=run.source,
        query=ScreenRequest(
            name=run.subject_name,
            birth_date=run.birth_date,
            nationality=run.nationality,
            entity_schema=run.entity_schema,
            dataset=run.dataset,
        ),
        total=run.total,
        top_score=run.top_score,
        top_risk=run.top_risk,
        hits=[ScreenHit.model_validate(h) for h in (run.hits or [])],
    )


async def list_runs(
    session: AsyncSession, limit: int = 200, offset: int = 0, q: str | None = None
) -> list[HistoryItem]:
    stmt = select(ScreeningRun).order_by(ScreeningRun.ts.desc())
    if q:
        stmt = stmt.where(ScreeningRun.subject_name.ilike(f"%{q.strip()}%"))
    rows = (await session.scalars(stmt.limit(limit).offset(offset))).all()
    return [to_history_item(r) for r in rows]


# --- cases -------------------------------------------------------------------


async def _latest_run_for_case(session: AsyncSession, data: CaseCreate) -> str | None:
    """Best-effort link from a case-opening hit back to its stored screen."""
    rows = (
        await session.scalars(
            select(ScreeningRun)
            .where(ScreeningRun.subject_name == data.subject_query.name)
            .order_by(ScreeningRun.ts.desc())
            .limit(50)
        )
    ).all()
    for run in rows:
        if any(h.get("id") == data.entity_id for h in (run.hits or []) if isinstance(h, dict)):
            return run.id
    return None


async def create_case(session: AsyncSession, data: CaseCreate, actor: str) -> Case:
    seq = (await session.scalar(select(func.coalesce(func.max(Case.seq), 0)))) + 1
    now = now_ms()
    case = Case(
        id=new_id(),
        seq=seq,
        ref=f"CASE-{seq:04d}",
        created_ts=now,
        updated_ts=now,
        subject_name=data.subject_query.name,
        subject_query=data.subject_query.model_dump(),
        screening_run_id=data.screening_run_id or await _latest_run_for_case(session, data),
        entity_id=data.entity_id,
        entity_caption=data.entity_caption,
        entity_schema=data.entity_schema,
        score=data.score,
        risk=settings.risk_band(data.score),
        datasets=data.datasets,
        topics=data.topics,
        status="open",
        assignee=actor,
        opened_by=actor,
    )
    case.events.append(
        CaseEvent(
            id=new_id(), ts=now, actor=actor, type="created", to_status="open", is_system=True
        )
    )
    session.add(case)
    await session.commit()
    await session.refresh(case)
    return case


async def get_case(session: AsyncSession, case_id: str) -> Case | None:
    return await session.get(Case, case_id)


async def get_case_by_entity(session: AsyncSession, entity_id: str) -> Case | None:
    """The entity's current ACTIVE case, if any (the idempotency anchor).

    Only active statuses match (issue #14): a disposed (confirmed/cleared) case
    is a closed record, and a fresh screening hit on the same entity must open a
    NEW case rather than being swallowed by the old disposition forever. Newest
    first so the match is deterministic if duplicates ever exist.
    """
    return await session.scalar(
        select(Case)
        .where(Case.entity_id == entity_id, Case.status.in_(case_sm.ACTIVE_STATUSES))
        .order_by(Case.created_ts.desc())
        .limit(1)
    )


async def list_cases(
    session: AsyncSession,
    status: str | None = None,
    customer_id: str | None = None,
    q: str | None = None,
) -> list[Case]:
    stmt = select(Case)
    if customer_id:
        # Subquery (not join+DISTINCT): cases carry json columns, and Postgres
        # json has no equality operator, so SELECT DISTINCT over them errors.
        stmt = stmt.where(
            Case.id.in_(select(Alert.case_id).where(Alert.customer_id == customer_id))
        )
    if status:
        stmt = stmt.where(Case.status == status)
    if q:
        like = f"%{q.strip()}%"
        stmt = stmt.where(
            or_(
                Case.subject_name.ilike(like),
                Case.ref.ilike(like),
            )
        )
    return list((await session.scalars(stmt.order_by(Case.created_ts.desc()))).all())


async def transition_case(session: AsyncSession, case: Case, target: str, actor: str) -> Case:
    """Apply a state-machine transition and append an audit event.

    Raises ``case_sm.InvalidTransition`` for an illegal move (route → 409).
    """
    new_status = case_sm.next_status(case.status, target)  # validates
    now = now_ms()
    case.events.append(
        CaseEvent(
            id=new_id(),
            ts=now,
            actor=actor,
            type="status",
            from_status=case.status,
            to_status=new_status,
        )
    )
    case.status = new_status
    case.updated_ts = now
    await session.commit()
    await session.refresh(case)
    return case


async def add_note(session: AsyncSession, case: Case, actor: str, text: str) -> Case:
    now = now_ms()
    case.events.append(
        CaseEvent(id=new_id(), ts=now, actor=actor, type="note", text=text.strip())
    )
    case.updated_ts = now
    await session.commit()
    await session.refresh(case)
    return case


async def assign_case(
    session: AsyncSession, case: Case, assignee: str, actor: str, note: str | None = None
) -> Case:
    """Set the case owner and append an immutable ``assign`` audit event (#297).

    The route owns the role check (manager-can-assign-anyone, analyst-can-only-
    claim); this records the change. The from/to owners ride the event ``text``
    (``CaseEvent`` has no JSON ``detail`` column) so the decision log shows who
    handed the case to whom. A no-op re-assign to the same owner is still audited
    — an explicit re-claim is a legitimate record.

    An optional handoff ``note`` is appended as a decision-log ``note`` event in
    the **same transaction** as the ownership change, so the owner change and its
    explanatory note commit atomically: a note-write failure rolls the assignment
    back too, never leaving a half-applied handoff or a misleading partial-success
    (PR #314 review). A blank note is ignored."""
    now = now_ms()
    prev = case.assignee or ""
    case.events.append(
        CaseEvent(
            id=new_id(),
            ts=now,
            actor=actor,
            type="assign",
            text=f"{prev or '—'} → {assignee}",
        )
    )
    case.assignee = assignee
    if note and note.strip():
        case.events.append(
            CaseEvent(id=new_id(), ts=now, actor=actor, type="note", text=note.strip())
        )
    case.updated_ts = now
    await session.commit()
    await session.refresh(case)
    return case


def _notes_from_events(events: list[CaseEvent]) -> list[CaseNoteOut]:
    """Analyst notes only, in the UI's note shape. Status changes are *not*
    string-encoded here — they live in the ``events`` audit (issue #105)."""
    return [
        CaseNoteOut(ts=e.ts, author=e.actor, text=e.text)
        for e in events
        if e.type == "note" and e.text
    ]


def _case_sla(case: Case, *, now: int | None = None) -> tuple[str, int, bool]:
    """Server-owned SLA for a case (issue #297): (tier, due_ts, overdue).

    The tier is derived from the case's risk severity; the due timestamp is
    ``created_ts`` plus that tier's window; the case is overdue only while it is
    still active (a disposed case's clock has stopped).

    ``Case.risk`` is a 3-band value (high|medium|low) — ``risk_band`` never
    returns ``critical`` — so a critical alert escalated to a case would only ever
    band as ``high`` and silently get the 48h high window instead of the 24h
    critical one. We therefore promote the tier to ``critical`` from the case's
    stored match ``score`` when it clears ``alert_critical_threshold`` (the same
    cut-off ``severity_band`` uses for the critical alert tier), so the tightest
    SLA is actually reachable. Below that, the tier follows the risk band."""
    now = now_ms() if now is None else now
    if (case.score or 0.0) >= settings.alert_critical_threshold:
        tier = "critical"
    else:
        tier = settings.case_sla_tier(case.risk)
    due_ts = case.created_ts + settings.case_sla_window_ms(tier)
    overdue = case.status in _ACTIVE_CASE_STATUSES and now > due_ts
    return tier, due_ts, overdue


def to_case_out(case: Case) -> CaseOut:
    events = sorted(case.events, key=lambda e: e.ts)
    sla_tier, sla_due_ts, overdue = _case_sla(case)
    return CaseOut(
        id=case.id,
        ref=case.ref,
        created_ts=case.created_ts,
        updated_ts=case.updated_ts,
        subject_name=case.subject_name,
        subject_query=ScreenRequest.model_validate(case.subject_query),
        screening_run_id=case.screening_run_id,
        entity_id=case.entity_id,
        entity_caption=case.entity_caption,
        entity_schema=case.entity_schema,
        score=case.score,
        risk=case.risk,
        datasets=list(case.datasets or []),
        topics=list(case.topics or []),
        status=case.status,
        assignee=case.assignee,
        opened_by=case.opened_by,
        notes=_notes_from_events(events),
        events=[
            CaseEventOut(
                ts=e.ts,
                actor=e.actor,
                type=e.type,
                from_status=e.from_status,
                to_status=e.to_status,
                text=e.text,
            )
            for e in events
        ],
        allowed_targets=case_sm.allowed_targets(case.status),
        sla_tier=sla_tier,
        sla_due_ts=sla_due_ts,
        overdue=overdue,
    )


# --- analytics ---------------------------------------------------------------


async def analytics_summary(session: AsyncSession, days: int = 14) -> AnalyticsSummary:
    runs = (await session.scalars(select(ScreeningRun))).all()
    cases = (await session.scalars(select(Case))).all()

    dist = RiskDistribution()
    for r in runs:
        if r.total <= 0:
            continue
        if r.top_risk == "high":
            dist.high += 1
        elif r.top_risk == "medium":
            dist.medium += 1
        else:
            dist.low += 1

    cases_by_status: dict[str, int] = {s: 0 for s in case_sm.ALL_STATUSES}
    for c in cases:
        cases_by_status[c.status] = cases_by_status.get(c.status, 0) + 1
    open_cases = cases_by_status["open"] + cases_by_status["in_review"] + cases_by_status["escalated"]

    # Activity over the last `days` days (UTC), oldest → newest.
    today = datetime.now(timezone.utc).date()
    start = today - timedelta(days=days - 1)
    buckets: dict[str, int] = {(start + timedelta(days=i)).isoformat(): 0 for i in range(days)}
    for r in runs:
        d = datetime.fromtimestamp(r.ts / 1000, tz=timezone.utc).date()
        key = d.isoformat()
        if key in buckets:
            buckets[key] += 1

    # Alert roll-ups (open = not dismissed) for the Command Center (ADR 0007).
    open_statuses = ("new", "in_review", "escalated")
    alerts = (await session.scalars(select(Alert))).all()
    open_alerts = [a for a in alerts if a.status in open_statuses]
    alerts_by_typology: dict[str, int] = {}
    alerts_by_severity: dict[str, int] = {}
    for a in open_alerts:
        alerts_by_typology[a.typology] = alerts_by_typology.get(a.typology, 0) + 1
        alerts_by_severity[a.severity] = alerts_by_severity.get(a.severity, 0) + 1

    # Customer master roll-up (risk mix).
    customers = (await session.scalars(select(Customer))).all()
    customer_risk = {"high": 0, "medium": 0, "low": 0, "unscored": 0}
    for c in customers:
        customer_risk[c.risk if c.risk in customer_risk else "unscored"] += 1

    return AnalyticsSummary(
        screens=len(runs),
        total_candidates=sum(r.total for r in runs),
        open_cases=open_cases,
        high_risk=dist.high,
        risk_distribution=dist,
        cases_by_status=cases_by_status,
        activity=[ActivityPoint(date=k, count=v) for k, v in buckets.items()],
        open_alerts=len(open_alerts),
        alerts_by_typology=alerts_by_typology,
        alerts_by_severity=alerts_by_severity,
        customers_total=len(customers),
        customer_risk=customer_risk,
    )
