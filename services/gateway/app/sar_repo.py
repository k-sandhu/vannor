"""SAR/STR filing repository (issue #296).

Owns the ``sar_reports`` persistence + the orchestration around it: deriving the
case confirmation timestamp, computing the statutory filing deadline, gathering
the evidence context for the narrative draft (case + source alert + linked
transactions + customer), and the terminal file / no-file decision (which
appends a ``CaseEvent`` so the case audit trail records the disposition).

Pure narrative assembly lives in ``app/sar.py``; this module feeds it the loaded
records. The route owns auth (manager gate) and HTTP status codes.
"""

from __future__ import annotations

import hashlib

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import sar
from .config import settings
from .models import Alert, Case, CaseEvent, Customer, SarReport, new_id, now_ms
from .schemas import SarReportOut


def _narrative_fingerprint(narrative: str) -> str:
    """A short content hash + length so the append-only audit can reconstruct /
    version the artifact without copying the whole narrative into every event."""
    digest = hashlib.sha256((narrative or "").encode("utf-8")).hexdigest()[:12]
    return f"sha256:{digest} len={len(narrative or '')}"


def _audit_case(
    case: Case, *, actor: str, text: str, ts: int | None = None
) -> None:
    """Append an immutable ``CaseEvent`` of type ``sar`` to the case audit trail.

    Drafting the filing object and every narrative edit must be reconstructable
    from the append-only log — not just inferable from the mutable
    ``sar_reports`` row. ``CaseEvent`` is reused (no new migration)."""
    stamp = now_ms() if ts is None else ts
    case.events.append(
        CaseEvent(
            id=new_id(),
            ts=stamp,
            actor=actor or "",
            type="sar",
            text=text[:2000],
        )
    )
    case.updated_ts = stamp


class SarNotAllowed(Exception):
    """Raised when a SAR action is not legal in the case's current state
    (e.g. drafting a SAR on a case that is not ``confirmed``)."""


def confirmed_ts(case: Case) -> int | None:
    """The timestamp the case entered ``confirmed`` (latest such transition).

    Read off the immutable audit trail (``CaseEvent`` with ``to_status ==
    'confirmed'``); falls back to ``updated_ts`` if the case is confirmed but the
    event is somehow absent. ``None`` when the case is not confirmed.
    """
    if case.status != "confirmed":
        return None
    stamps = [
        e.ts for e in (case.events or []) if e.type == "status" and e.to_status == "confirmed"
    ]
    if stamps:
        return max(stamps)
    return case.updated_ts


def _filing_due_ts(case: Case) -> int | None:
    base = confirmed_ts(case)
    if base is None:
        return None
    return base + settings.sar_filing_window_ms


async def _context_for(session: AsyncSession, case: Case) -> sar.SarNarrativeContext:
    """Gather the case evidence the narrative draft reads (no model leaks out)."""
    # Source alert (one per case via Alert.case_id) → typology + linked txns + customer.
    alert = await session.scalar(
        select(Alert).where(Alert.case_id == case.id).order_by(Alert.created_ts).limit(1)
    )
    transaction_refs: list[str] = []
    customer: Customer | None = None
    alert_typology = alert_severity = None
    if alert is not None:
        alert_typology = alert.typology
        alert_severity = alert.severity
        detail = alert.detail if isinstance(alert.detail, dict) else {}
        refs = detail.get("txnRefs")
        if isinstance(refs, list):
            transaction_refs = [str(r) for r in refs]
        if alert.customer_id:
            customer = await session.get(Customer, alert.customer_id)

    return sar.SarNarrativeContext(
        case_ref=case.ref,
        subject_name=case.subject_name,
        entity_caption=case.entity_caption,
        entity_schema=case.entity_schema,
        score=case.score or 0.0,
        risk=case.risk,
        topics=list(case.topics or []),
        datasets=list(case.datasets or []),
        alert_typology=alert_typology,
        alert_severity=alert_severity,
        transaction_refs=transaction_refs,
        customer_ref=customer.ref if customer else None,
        customer_risk=customer.risk if customer else None,
        customer_nationality=customer.nationality if customer else None,
        customer_occupation=customer.occupation if customer else None,
    )


async def get_sar(session: AsyncSession, case_id: str) -> SarReport | None:
    return await session.scalar(select(SarReport).where(SarReport.case_id == case_id))


async def create_sar(session: AsyncSession, case: Case, actor: str = "") -> SarReport:
    """Create (or return the existing) SAR draft for a confirmed case.

    Idempotent per case (``case_id`` is UNIQUE). Raises ``SarNotAllowed`` if the
    case is not ``confirmed`` — confirming suspicion is the regulatory trigger,
    so a SAR cannot be drafted before it. Drafting the filing object appends an
    immutable ``CaseEvent`` (type ``sar``) attributing it to ``actor`` and
    recording the initial narrative fingerprint, so the artifact is auditable
    from the append-only log, not just the mutable ``sar_reports`` row.
    """
    existing = await get_sar(session, case.id)
    if existing is not None:
        return existing
    if case.status != "confirmed":
        raise SarNotAllowed(
            "a SAR can only be drafted from a confirmed case "
            f"(case is '{case.status}')"
        )
    ctx = await _context_for(session, case)
    now = now_ms()
    narrative = sar.build_narrative(ctx)
    report = SarReport(
        id=new_id(),
        case_id=case.id,
        status="draft",
        created_ts=now,
        updated_ts=now,
        narrative=narrative,
        filing_due_ts=_filing_due_ts(case),
    )
    session.add(report)
    _audit_case(
        case,
        actor=actor,
        text=f"SAR draft created [{_narrative_fingerprint(narrative)}]",
        ts=now,
    )
    await session.commit()
    await session.refresh(report)
    return report


async def update_narrative(
    session: AsyncSession,
    report: SarReport,
    narrative: str,
    case: Case,
    actor: str = "",
) -> SarReport:
    """Edit the draft narrative. Allowed only while the SAR is still a draft.

    Each edit appends an immutable ``CaseEvent`` (type ``sar``) attributed to
    ``actor`` carrying the new narrative's fingerprint (content hash + length),
    so every revision of this regulated artifact is reconstructable/versionable
    from the append-only audit trail."""
    if report.status != "draft":
        raise SarNotAllowed("the SAR narrative can only be edited while it is a draft")
    now = now_ms()
    report.narrative = narrative
    report.updated_ts = now
    _audit_case(
        case,
        actor=actor,
        text=f"SAR narrative edited [{_narrative_fingerprint(narrative)}]",
        ts=now,
    )
    await session.commit()
    await session.refresh(report)
    return report


async def decide(
    session: AsyncSession,
    case: Case,
    report: SarReport,
    decision: str,
    actor: str,
    filed_ref: str | None = None,
    rationale: str | None = None,
) -> SarReport:
    """Terminal file / no-file disposition (manager-gated at the route).

    Sets the SAR status + decision + filed_ts, and appends a ``CaseEvent`` so the
    case decision log records who filed / declined to file, when, and why. Once
    decided, the SAR is terminal — re-deciding raises ``SarNotAllowed``.
    """
    if report.status != "draft":
        raise SarNotAllowed("this SAR has already been decided")
    now = now_ms()
    report.decision = decision
    report.actor = actor
    report.filed_ts = now
    report.updated_ts = now
    if decision == "file":
        report.status = "filed"
        report.filed_ref = (filed_ref or "").strip()
        note = f"SAR filed (ref {report.filed_ref})"
    else:  # no_file
        report.status = "no_file"
        report.rationale = (rationale or "").strip()
        note = f"SAR not filed: {report.rationale}"
    # Append to the case audit trail (the disposition is a case lifecycle event).
    case.events.append(
        CaseEvent(
            id=new_id(),
            ts=now,
            actor=actor,
            type="note",
            text=note[:2000],
        )
    )
    case.updated_ts = now
    await session.commit()
    await session.refresh(report)
    return report


def to_sar_out(report: SarReport) -> SarReportOut:
    return SarReportOut(
        id=report.id,
        case_id=report.case_id,
        status=report.status,
        created_ts=report.created_ts,
        updated_ts=report.updated_ts,
        narrative=report.narrative,
        filing_due_ts=report.filing_due_ts,
        decision=report.decision,
        filed_ts=report.filed_ts,
        filed_ref=report.filed_ref,
        rationale=report.rationale,
        actor=report.actor,
    )
