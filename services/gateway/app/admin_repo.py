"""User-lifecycle audit trail (Module H, ADR 0008).

Append-only writes + reads for ``admin_events``. There is deliberately no
update or delete path — this is the immutable record of who changed which
account, when. Never store credentials in ``detail``.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import AdminEvent
from .schemas import AdminEventOut


async def record_event(
    session: AsyncSession,
    *,
    actor: str,
    action: str,
    target_username: str,
    target_id: str = "",
    detail: dict | None = None,
    ts: int | None = None,
) -> AdminEvent:
    """Append one immutable audit event. Pass an explicit ``ts`` when the caller
    needs the event timestamp to match a value it already minted (e.g. the
    watchlist-publish version, issue #291) — otherwise the model default stamps
    ``now_ms()`` at insert."""
    ev = AdminEvent(
        actor=actor,
        action=action,
        target_username=target_username,
        target_id=target_id,
        detail=detail or {},
    )
    if ts is not None:
        ev.ts = ts
    session.add(ev)
    await session.commit()
    return ev


async def list_events(
    session: AsyncSession, *, limit: int = 100, offset: int = 0
) -> list[AdminEventOut]:
    rows = (
        (
            await session.execute(
                select(AdminEvent)
                .order_by(AdminEvent.id.desc())  # integer pk = total order, newest first
                .limit(limit)
                .offset(offset)
            )
        )
        .scalars()
        .all()
    )
    return [to_event_out(e) for e in rows]


async def latest_event(session: AsyncSession, *, action: str) -> AdminEvent | None:
    """The most recent append-only event for one ``action`` (or ``None``).

    Used to surface a "last requested" stamp (e.g. sanctions refresh, issue #271)
    without a second stored value — the audit log is the source of truth. The
    integer primary key gives a total order, so this is deterministic even within
    one millisecond."""
    return (
        await session.execute(
            select(AdminEvent)
            .where(AdminEvent.action == action)
            .order_by(AdminEvent.id.desc())
            .limit(1)
        )
    ).scalar_one_or_none()


def to_event_out(e: AdminEvent) -> AdminEventOut:
    return AdminEventOut(
        id=e.id,
        ts=e.ts,
        actor=e.actor,
        action=e.action,
        target_username=e.target_username,
        detail=e.detail or {},
    )
