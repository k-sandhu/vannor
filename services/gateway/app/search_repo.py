"""Unified global search across all gateway entities (ADR 0009).

One case-insensitive contains-match per entity type over the columns users
actually identify records by (names, refs, ids), returned as fixed-order
groups with true totals. Plain ``ILIKE`` on Postgres/SQLite — no index, no
search engine; see the ADR for the escape hatches if pilot scale is outgrown.

The query string is subject PII (names are what analysts search): it is never
logged and never persisted — search is a read, like the list endpoints.
"""

from __future__ import annotations

from sqlalchemy import ColumnElement, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import Alert, Case, Customer, ScreeningRun, Transaction, WatchlistEntry
from .schemas import SearchGroup, SearchHit, SearchResponse

_ESCAPE = "\\"


def _pattern(q: str) -> str:
    """Contains-pattern with LIKE wildcards in the user's text neutralized."""
    escaped = (
        q.replace(_ESCAPE, _ESCAPE + _ESCAPE).replace("%", _ESCAPE + "%").replace("_", _ESCAPE + "_")
    )
    return f"%{escaped}%"


def _match(pattern: str, *columns) -> ColumnElement[bool]:
    return or_(*(c.ilike(pattern, escape=_ESCAPE) for c in columns))


def _customer_hit(c: Customer) -> SearchHit:
    return SearchHit(
        type="customer", id=c.id, ref=c.ref, title=c.name, status=c.status, risk=c.risk,
        ts=c.created_ts,
    )


def _case_hit(c: Case) -> SearchHit:
    return SearchHit(
        type="case", id=c.id, ref=c.ref, title=c.entity_caption, status=c.status, risk=c.risk,
        ts=c.created_ts,
    )


def _alert_hit(a: Alert) -> SearchHit:
    return SearchHit(
        type="alert", id=a.id, ref=a.ref, title=a.subject_name, status=a.status,
        severity=a.severity, typology=a.typology, ts=a.created_ts,
    )


def _watchlist_hit(e: WatchlistEntry) -> SearchHit:
    return SearchHit(type="watchlist", id=e.id, title=e.name, status=e.status, ts=e.created_ts)


def _transaction_hit(t: Transaction) -> SearchHit:
    return SearchHit(
        type="transaction", id=t.id, ref=t.ref,
        title=t.counterparty_name or t.description or t.ref,
        amount=t.amount, currency=t.currency, channel=t.channel, ts=t.ts,
    )


def _screening_hit(r: ScreeningRun) -> SearchHit:
    return SearchHit(
        type="screening", id=r.id, title=r.subject_name, risk=r.top_risk, total=r.total, ts=r.ts,
    )


def _specs(pattern: str):
    """(type, model, where, recency column, row→hit) per group, in display order."""
    return [
        ("customer", Customer,
         _match(pattern, Customer.name, Customer.ref, Customer.id_number,
                Customer.passport_number, Customer.registration_number, Customer.address),
         Customer.created_ts, _customer_hit),
        ("case", Case,
         _match(pattern, Case.ref, Case.subject_name, Case.entity_caption, Case.entity_id),
         Case.created_ts, _case_hit),
        ("alert", Alert, _match(pattern, Alert.ref, Alert.subject_name, Alert.typology),
         Alert.created_ts, _alert_hit),
        ("watchlist", WatchlistEntry,
         _match(pattern, WatchlistEntry.id, WatchlistEntry.name, WatchlistEntry.notes,
                WatchlistEntry.id_number, WatchlistEntry.passport_number,
                WatchlistEntry.registration_number, WatchlistEntry.address),
         WatchlistEntry.created_ts, _watchlist_hit),
        ("transaction", Transaction,
         _match(pattern, Transaction.ref, Transaction.counterparty_name, Transaction.description),
         Transaction.ts, _transaction_hit),
        ("screening", ScreeningRun, _match(pattern, ScreeningRun.subject_name),
         ScreeningRun.ts, _screening_hit),
    ]


async def search(session: AsyncSession, q: str, *, limit: int = 5) -> SearchResponse:
    pattern = _pattern(q)
    groups: list[SearchGroup] = []
    for type_, model, where, recency, to_hit in _specs(pattern):
        total = await session.scalar(select(func.count()).select_from(model).where(where)) or 0
        hits: list[SearchHit] = []
        if total:
            rows = await session.scalars(
                select(model).where(where).order_by(recency.desc()).limit(limit)
            )
            hits = [to_hit(row) for row in rows]
        groups.append(SearchGroup(type=type_, total=total, hits=hits))
    return SearchResponse(query=q, groups=groups)
