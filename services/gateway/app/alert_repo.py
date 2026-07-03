"""Data-access for the first-class Alert entity (Module C/D, ADR 0007).

Alerts are *generated* (by the onboarding screen and the transaction monitor),
never POSTed directly. This module owns their persistence, the inbox queries, and
the two analyst/manager moves: escalate-to-case and dismiss. Pure async functions
over an ``AsyncSession`` — the route layer owns HTTP concerns.
"""

from __future__ import annotations

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import repository as repo
from .config import settings
from .graph import normalize_counterparty
from .models import Alert, Case, new_id, now_ms
from .monitoring import AlertSpec
from .schemas import AlertOut, CaseCreate, ScreenRequest

_OPEN_STATUSES = ("new", "in_review", "escalated", "held")


class AlertDispositionError(Exception):
    """An alert disposition would corrupt an existing adjudication record
    (issue #359, F1). Raised by the repo layer; the route maps it to 409."""

# Interdiction (issue #295): a payment-party screening hit. The counterparty to a
# transaction matched the sanctions dataset above the confidence floor — distinct
# from the onboarding customer screen (``sanctions``/``pep``) and the pure
# typology rules. Carries hold/release disposition (match adjudication).
SANCTIONS_COUNTERPARTY = "sanctions_counterparty"

# Network link analysis (issue #315, ADR 0016): a counterparty shared by several
# distinct customers — a funnel/fan-out that links accounts that never transact
# directly. A network-level monitoring alert (its ``subject_name`` is the shared
# counterparty; ``customer_id`` is null — it is about the link, not one account).
SHARED_COUNTERPARTY_NETWORK = "shared_counterparty_network"


async def _next_seq(session: AsyncSession) -> int:
    return (await session.scalar(select(func.coalesce(func.max(Alert.seq), 0)))) + 1


async def create_alert(
    session: AsyncSession,
    *,
    source: str,
    typology: str,
    severity: str,
    score: float,
    subject_name: str = "",
    customer_id: str | None = None,
    entity_id: str | None = None,
    detail: dict | None = None,
    commit: bool = True,
) -> Alert:
    """Insert one alert with a generated ``ALRT-NNNN`` ref."""
    seq = await _next_seq(session)
    now = now_ms()
    alert = Alert(
        id=new_id(),
        seq=seq,
        ref=f"ALRT-{seq:04d}",
        created_ts=now,
        updated_ts=now,
        source=source,
        typology=typology,
        severity=severity,
        score=score,
        subject_name=subject_name,
        customer_id=customer_id,
        entity_id=entity_id,
        detail=detail or {},
        status="new",
    )
    session.add(alert)
    if commit:
        await session.commit()
        await session.refresh(alert)
    return alert


async def find_open_monitoring_alert(
    session: AsyncSession, customer_id: str, typology: str
) -> Alert | None:
    """An existing, not-yet-dismissed monitoring alert of the same typology for
    this customer inside the monitoring window — used to de-duplicate."""
    cutoff = now_ms() - settings.monitoring_window_ms
    return await session.scalar(
        select(Alert)
        .where(
            Alert.customer_id == customer_id,
            Alert.typology == typology,
            Alert.source == "monitoring",
            Alert.status.in_(_OPEN_STATUSES),
            Alert.created_ts >= cutoff,
        )
        .limit(1)
    )


async def create_from_spec(
    session: AsyncSession,
    spec: AlertSpec,
    *,
    customer_id: str | None,
    subject_name: str,
    dedup: bool = True,
    commit: bool = True,
) -> Alert | None:
    """Persist a monitoring :class:`AlertSpec`, skipping duplicates.

    Returns ``None`` when an equivalent open alert already exists (dedup).
    """
    if dedup and customer_id:
        existing = await find_open_monitoring_alert(session, customer_id, spec.typology)
        if existing:
            return None
    return await create_alert(
        session,
        source=spec.source,
        typology=spec.typology,
        severity=spec.severity,
        score=spec.score,
        subject_name=subject_name,
        customer_id=customer_id,
        detail=spec.detail,
        commit=commit,
    )


async def get_alert(session: AsyncSession, alert_id: str) -> Alert | None:
    return await session.get(Alert, alert_id)


async def list_alerts(
    session: AsyncSession,
    *,
    status: str | None = None,
    severity: str | None = None,
    typology: str | None = None,
    source: str | None = None,
    customer_id: str | None = None,
    case_id: str | None = None,
    q: str | None = None,
    limit: int = 200,
    offset: int = 0,
) -> list[Alert]:
    stmt = select(Alert).order_by(Alert.created_ts.desc())
    if status and status != "all":
        if status == "open":
            stmt = stmt.where(Alert.status.in_(_OPEN_STATUSES))
        else:
            stmt = stmt.where(Alert.status == status)
    if severity:
        stmt = stmt.where(Alert.severity == severity)
    if typology:
        stmt = stmt.where(Alert.typology == typology)
    if source:
        stmt = stmt.where(Alert.source == source)
    if customer_id:
        stmt = stmt.where(Alert.customer_id == customer_id)
    if case_id:
        stmt = stmt.where(Alert.case_id == case_id)
    if q:
        like = f"%{q.strip()}%"
        stmt = stmt.where(
            or_(
                Alert.subject_name.ilike(like),
                Alert.ref.ilike(like),
            )
        )
    stmt = stmt.limit(limit).offset(offset)
    return list((await session.scalars(stmt)).all())


async def count_open_alerts(session: AsyncSession, customer_id: str) -> int:
    return int(
        await session.scalar(
            select(func.count())
            .select_from(Alert)
            .where(Alert.customer_id == customer_id, Alert.status.in_(_OPEN_STATUSES))
        )
        or 0
    )


async def open_alert_counts(
    session: AsyncSession, customer_ids: list[str]
) -> dict[str, int]:
    """Open-alert counts keyed by customer id (one query, for the list view)."""
    if not customer_ids:
        return {}
    rows = (
        await session.execute(
            select(Alert.customer_id, func.count())
            .where(Alert.customer_id.in_(customer_ids), Alert.status.in_(_OPEN_STATUSES))
            .group_by(Alert.customer_id)
        )
    ).all()
    return {cid: int(n) for cid, n in rows}


async def escalate(session: AsyncSession, alert: Alert, actor: str) -> tuple[Alert, Case, bool]:
    """Open (or reuse) a Case for this alert and link it. Idempotent per alert.

    Returns ``(alert, case, created)`` — ``created`` is False when an existing
    case was reused, so the route can answer 200 instead of 201 (issue #14)."""
    if alert.case_id:
        case = await repo.get_case(session, alert.case_id)
        if case:
            return alert, case, False

    entity_id = alert.entity_id or f"alert:{alert.ref}"
    subject = alert.subject_name or alert.detail.get("rule") or entity_id
    existing = await repo.get_case_by_entity(session, entity_id)
    created = existing is None
    if existing:
        case = existing
    else:
        case = await repo.create_case(
            session,
            CaseCreate(
                entity_id=entity_id,
                entity_caption=subject,
                entity_schema=None,
                score=alert.score,
                datasets=list(alert.detail.get("datasets", [])),
                topics=list(alert.detail.get("topics", [])),
                subject_query=ScreenRequest(name=subject),
            ),
            actor,
        )

    alert.case_id = case.id
    alert.status = "escalated"
    alert.assignee = actor
    alert.updated_ts = now_ms()
    await session.commit()
    await session.refresh(alert)
    return alert, case, created


async def dismiss(session: AsyncSession, alert: Alert, actor: str, reason: str) -> Alert:
    """Close an alert without escalation (manager-gated disposition).

    Defense-in-depth (issue #359, F1): never overwrite an existing adjudication
    record. If ``resolution``/``resolved_by`` are already set (e.g. a prior
    release), a dismiss must not clobber that maker-checker disposition — the
    route already rejects held/released alerts, this is the last line of defense.
    """
    if alert.resolution or alert.resolved_by:
        raise AlertDispositionError(
            f"alert {alert.ref} already has a recorded disposition; refusing to overwrite it"
        )
    now = now_ms()
    alert.status = "dismissed"
    alert.resolved_by = actor
    alert.resolved_ts = now
    alert.resolution = reason.strip()
    alert.updated_ts = now
    await session.commit()
    await session.refresh(alert)
    return alert


# --- interdiction: counterparty screening + hold/release (issue #295) ---------


async def find_open_counterparty_alert(
    session: AsyncSession, customer_id: str, counterparty_name: str
) -> Alert | None:
    """An existing open ``sanctions_counterparty`` alert for this customer+
    counterparty inside the monitoring window — used to de-duplicate. The
    counterparty is matched on the alert's ``subject_name`` (the screened name)."""
    cutoff = now_ms() - settings.monitoring_window_ms
    return await session.scalar(
        select(Alert)
        .where(
            Alert.customer_id == customer_id,
            Alert.typology == SANCTIONS_COUNTERPARTY,
            Alert.source == "monitoring",
            Alert.subject_name == counterparty_name,
            Alert.status.in_(_OPEN_STATUSES),
            Alert.created_ts >= cutoff,
        )
        .limit(1)
    )


async def find_open_network_alert(
    session: AsyncSession, counterparty_name: str
) -> Alert | None:
    """An existing open ``shared_counterparty_network`` alert for this shared
    counterparty inside the monitoring window — used to de-duplicate (issue #315).

    A network alert is about the *link* (the shared counterparty), not one
    account, so it is deduped on the counterparty alone, not per customer. The
    match is on the **normalized counterparty key** (case/whitespace-folded — the
    same key the graph topology uses), not the raw display name, so a widened
    funnel whose latest payment spells the party differently (``ACME LLC`` vs
    ``acme  llc``) grows the existing alert instead of raising a duplicate. The key
    rides ``detail.counterpartyKey``; alerts predating this fall back to a
    normalized ``subject_name``. Open network alerts in-window are few, so the
    key match runs in Python (no JSON-column query, staying SQLite/PG portable)."""
    key = normalize_counterparty(counterparty_name)
    if key is None:
        return None
    cutoff = now_ms() - settings.monitoring_window_ms
    candidates = (
        await session.scalars(
            select(Alert).where(
                Alert.typology == SHARED_COUNTERPARTY_NETWORK,
                Alert.source == "monitoring",
                Alert.status.in_(_OPEN_STATUSES),
                Alert.created_ts >= cutoff,
            )
        )
    ).all()
    for a in candidates:
        detail = a.detail if isinstance(a.detail, dict) else {}
        a_key = detail.get("counterpartyKey") or normalize_counterparty(a.subject_name)
        if a_key == key:
            return a
    return None


async def add_txn_ref(session: AsyncSession, alert: Alert, ref: str) -> Alert:
    """Record another flagged payment on an existing counterparty alert's
    ``detail.txnRefs`` (the same sanctioned counterparty, a new transaction).

    Re-assigns ``detail`` (not in-place mutation) so SQLAlchemy's JSON change
    tracking persists it."""
    detail = dict(alert.detail or {})
    refs = list(detail.get("txnRefs") or [])
    if ref not in refs:
        refs.append(ref)
        detail["txnRefs"] = refs
        alert.detail = detail
        alert.updated_ts = now_ms()
        await session.commit()
        await session.refresh(alert)
    return alert


async def hold(session: AsyncSession, alert: Alert, actor: str) -> Alert:
    """Mark a flagged payment **held** (manager-gated interdiction-alert adjudication).

    This is the *alert* disposition — it does **not** stop settlement on a core-
    banking feed (no settlement system in this slice; that propagation is a
    documented follow-up). The route enforces the state machine: legal only from
    an open pre-escalation status (idempotent from ``held``), never from
    ``escalated`` or a terminal disposition. ``assignee`` records who placed the
    hold; the alert stays open (``held`` is an open status) so it can still be
    escalated to a case if the match is a true positive."""
    now = now_ms()
    alert.status = "held"
    alert.assignee = actor
    alert.updated_ts = now
    await session.commit()
    await session.refresh(alert)
    return alert


async def release(session: AsyncSession, alert: Alert, actor: str, rationale: str) -> Alert:
    """Release a held payment as a false positive (match adjudication).

    Requires a non-empty false-positive ``rationale`` (enforced at the route as a
    422) recorded in ``resolution``. Manager-gated; only legal from ``held``."""
    now = now_ms()
    alert.status = "released"
    alert.resolved_by = actor
    alert.resolved_ts = now
    alert.resolution = rationale.strip()
    alert.updated_ts = now
    await session.commit()
    await session.refresh(alert)
    return alert


def to_alert_out(alert: Alert) -> AlertOut:
    return AlertOut(
        id=alert.id,
        ref=alert.ref,
        created_ts=alert.created_ts,
        updated_ts=alert.updated_ts,
        source=alert.source,
        typology=alert.typology,
        severity=alert.severity,
        score=alert.score,
        customer_id=alert.customer_id,
        subject_name=alert.subject_name,
        entity_id=alert.entity_id,
        detail=dict(alert.detail or {}),
        status=alert.status,
        case_id=alert.case_id,
        assignee=alert.assignee,
        resolved_by=alert.resolved_by,
        resolved_ts=alert.resolved_ts,
        resolution=alert.resolution,
    )
