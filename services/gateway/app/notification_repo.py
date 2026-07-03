"""Derived, per-caller notification feed (issue #303).

A **migration-free** operational feed: the gateway computes "what needs my
attention" from records that already exist — cases assigned to me (so a fresh
assignment/reassignment pings its new owner immediately, the work-routing half
of #303), overdue/due-soon cases I own, SARs approaching their statutory
deadline, interdiction holds awaiting a manager, cases awaiting manager
approval, and critical new alerts. There is no new table and no persisted
read/unread state on the server; this is a pure read over
``cases``/``alerts``/``sar_reports`` keyed off the verified caller identity.

Each owned case yields **at most one** item, by precedence: overdue → due soon
→ a plain "assigned to you" reminder (active case, SLA not yet near) — so a fresh
assignment shows up at once without an overdue case double-reporting.

ANTI-TIPPING-OFF / need-to-know (an AML invariant, docs/AUDIT_CONSOLIDATION.md
§6, R4). A SAR is confidential: that a case has progressed to a Suspicious
Activity Report must **not** be broadcast to staff outside need-to-know. So any
notification *about a SAR-subject case* (the SAR deadline items **and** the
overdue/due-soon item for a case that carries a SAR) is surfaced **only** to the
case owner (``assignee``) and to managers — never to another analyst, even one
who would otherwise see the case's SLA. The scoping is enforced here, in the
derivation, not left to the UI.

Pure async functions over an ``AsyncSession`` — the route owns auth + HTTP.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .config import settings
from .models import Alert, Case, SarReport, now_ms
from .repository import _ACTIVE_CASE_STATUSES, _case_sla
from .schemas import NotificationOut, NotificationTarget

# Alert statuses that mean "still open work" for the critical-alert item.
_NEW_ALERT_STATUS = "new"
# Interdiction holds awaiting a manager release decision.
_HELD_ALERT_STATUS = "held"
# A case awaiting manager approval sits in ``escalated``.
_ESCALATED_CASE_STATUS = "escalated"

# Severity ordering so the feed leads with the most urgent item.
_SEVERITY_RANK = {"critical": 0, "high": 1, "medium": 2, "low": 3, "info": 4}


def _is_manager(roles: list[str]) -> bool:
    return bool({"manager_l2", "admin"} & set(roles))


def _case_target(case: Case) -> NotificationTarget:
    """Deep-link descriptor to a case (mirrors the assistant ``links`` shape)."""
    return NotificationTarget(type="case", id=case.id, ref=case.ref, label=case.subject_name)


def _alert_target(alert: Alert) -> NotificationTarget:
    return NotificationTarget(
        type="alert", id=alert.id, ref=alert.ref, label=alert.subject_name or alert.ref
    )


async def build_feed(
    session: AsyncSession,
    *,
    username: str,
    roles: list[str],
    now: int | None = None,
    limit: int = 50,
) -> list[NotificationOut]:
    """Compute the caller's notification feed from existing state.

    ``username`` / ``roles`` come from the verified JWT (the route passes them
    in). The result is ordered most-urgent first (severity, then soonest
    deadline) and capped at ``limit``.
    """
    now = now_ms() if now is None else now
    manager = _is_manager(roles)
    soon_ms = settings.notification_due_soon_ms

    cases = list((await session.scalars(select(Case))).all())
    alerts = list((await session.scalars(select(Alert))).all())
    # Which cases carry a SAR — that case's items are SAR-confidential (need-to-know).
    sar_case_ids = set(
        (await session.scalars(select(SarReport.case_id))).all()
    )
    sars_by_case = {s.case_id: s for s in (await session.scalars(select(SarReport))).all()}

    items: list[NotificationOut] = []

    # --- cases assigned to me: overdue / due soon / freshly assigned ----------
    # Work-routing (#303, the "a reassigned case pings its new owner" half): a
    # case I own surfaces in my bell as soon as it is mine, not only once its SLA
    # is near. **One item per case** with a clear precedence — overdue, else due
    # soon, else a plain "assigned to you" reminder for an active case with hours
    # still on the clock — so an overdue assigned case reads as overdue, never
    # also as a bare assignment (no duplicate item for the same case).
    # Need-to-know: a case carrying a SAR is confidential — only its owner and
    # managers learn anything about it here. (For a mine-scoped item the caller is
    # the owner anyway, but a manager can also own/see others' cases, so we keep
    # the gate explicit rather than implicit in the "assigned to me" filter.)
    for case in cases:
        if case.assignee != username:
            continue
        has_sar = case.id in sar_case_ids
        if has_sar and not (manager or case.assignee == username):
            continue  # belt-and-braces; never broadens beyond owner/manager
        active = case.status in _ACTIVE_CASE_STATUSES
        _tier, due_ts, overdue = _case_sla(case, now=now)
        if overdue:
            items.append(
                NotificationOut(
                    type="case_overdue",
                    severity="high",
                    title_key="notifCaseOverdue",
                    title_args={"ref": case.ref},
                    detail=case.subject_name,
                    ts=due_ts,
                    target=_case_target(case),
                )
            )
        elif active and 0 <= due_ts - now <= soon_ms:
            items.append(
                NotificationOut(
                    type="case_due_soon",
                    severity="medium",
                    title_key="notifCaseDueSoon",
                    title_args={"ref": case.ref},
                    detail=case.subject_name,
                    ts=due_ts,
                    target=_case_target(case),
                )
            )
        elif active:
            # Fresh/standing assignment: active, mine, but not yet near its SLA.
            # Surfaces the routing immediately. ``ts`` is the assignment/update
            # timestamp (``assign_case`` touches ``updated_ts``); the shared sort
            # keeps these last (lowest severity) ordered by that timestamp, soonest
            # (longest-waiting) first — the same soonest-first rule deadline items use.
            items.append(
                NotificationOut(
                    type="case_assigned",
                    severity="low",
                    title_key="notifCaseAssigned",
                    title_args={"ref": case.ref},
                    detail=case.subject_name,
                    ts=case.updated_ts,
                    target=_case_target(case),
                )
            )

    # --- SARs due soon / overdue (need-to-know scoped) ------------------------
    # A draft SAR with a filing deadline approaching. SAR-confidential: surfaced
    # only to the owning case's assignee and to managers.
    for case in cases:
        sar = sars_by_case.get(case.id)
        if sar is None or sar.status != "draft" or sar.filing_due_ts is None:
            continue
        if not (manager or case.assignee == username):
            continue  # anti-tipping-off: outside need-to-know → nothing
        remaining = sar.filing_due_ts - now
        if remaining < 0:
            items.append(
                NotificationOut(
                    type="sar_overdue",
                    severity="critical",
                    title_key="notifSarOverdue",
                    title_args={"ref": case.ref},
                    detail=case.subject_name,
                    ts=sar.filing_due_ts,
                    target=_case_target(case),
                )
            )
        elif remaining <= soon_ms:
            items.append(
                NotificationOut(
                    type="sar_due_soon",
                    severity="high",
                    title_key="notifSarDueSoon",
                    title_args={"ref": case.ref},
                    detail=case.subject_name,
                    ts=sar.filing_due_ts,
                    target=_case_target(case),
                )
            )

    if manager:
        # --- interdiction holds awaiting a manager release decision -----------
        for alert in alerts:
            if alert.status != _HELD_ALERT_STATUS:
                continue
            items.append(
                NotificationOut(
                    type="interdiction_hold",
                    severity="critical",
                    title_key="notifInterdictionHold",
                    title_args={"ref": alert.ref},
                    detail=alert.subject_name or alert.ref,
                    ts=alert.updated_ts,
                    target=_alert_target(alert),
                )
            )

        # --- cases awaiting manager approval (escalated) ----------------------
        for case in cases:
            if case.status != _ESCALATED_CASE_STATUS:
                continue
            # A SAR-bearing escalated case is still confidential — but a manager
            # is inside need-to-know, so it surfaces. (Kept explicit for parity.)
            items.append(
                NotificationOut(
                    type="case_escalated",
                    severity="high",
                    title_key="notifCaseEscalated",
                    title_args={"ref": case.ref},
                    detail=case.subject_name,
                    ts=case.updated_ts,
                    target=_case_target(case),
                )
            )

    # --- critical new alerts (everyone with the role floor) -------------------
    for alert in alerts:
        if alert.status != _NEW_ALERT_STATUS or alert.severity != "critical":
            continue
        items.append(
            NotificationOut(
                type="critical_alert",
                severity="critical",
                title_key="notifCriticalAlert",
                title_args={"ref": alert.ref},
                detail=alert.subject_name or alert.ref,
                ts=alert.created_ts,
                target=_alert_target(alert),
            )
        )

    # Most urgent first: by severity rank, then soonest deadline / newest event.
    items.sort(key=lambda n: (_SEVERITY_RANK.get(n.severity, 9), n.ts))
    return items[:limit]
