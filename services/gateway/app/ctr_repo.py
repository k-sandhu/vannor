"""CTR / threshold currency reporting repository (issue #302).

The **objective**-reporting stream, parallel to the suspicion-driven SAR
(``sar_repo``). Many jurisdictions require an automatic Currency/Cash
Transaction Report when a customer's same-business-day cash activity meets or
exceeds a fixed threshold, *independent of any suspicion*.

This module owns the ``ctr_reports`` persistence and two pieces of orchestration:

1. **Detection / aggregation** (``aggregate_cash_ctrs``) — run during transaction
   ingest, alongside the existing monitoring orchestration. For each
   ``(customer, business_day)`` **touched by this ingest batch** it aggregates
   that customer's ``channel == "cash"`` transactions on that UTC business day
   **directly in SQL** (a ``SUM`` / ``GROUP BY currency`` over the day window —
   **no row-count lookback cap**, so a same-day aggregate that only crosses the
   threshold at the 501st cash transaction, or a backdated cash transaction into a
   prior day, is still detected). The aggregate is partitioned **per currency**:
   when a ``(customer, business_day, currency)`` aggregate meets
   ``settings.ctr_threshold`` it creates — or updates — exactly one CTR obligation
   for that triple. Idempotent: more same-day same-currency cash grows the
   existing row's ``amount`` / ``txn_refs``, it never raises a second report (the
   ``(customer_id, business_day, currency)`` UNIQUE constraint backs this).
   Under-threshold currencies create nothing; non-cash transactions are ignored.
   Currencies are **never summed across** — a 6,000 USD + 5,000 EUR cash day is
   two independent sub-threshold legs, not an 11,000-unit CTR (a base-currency
   conversion policy is a documented follow-up).

2. **Decision** (``decide``) — the terminal manager-gated file / exempt
   disposition (the route owns the role gate + HTTP status codes), appending an
   immutable ``CtrEvent`` so the obligation's audit trail records who filed /
   exempted it, when, and why.

**Performance note** (mirrors the interdiction aggregation, issue #295): this
runs one bounded SQL aggregate per ``(customer, business_day)`` the batch
touched (the WHERE clause is pinned to that customer + cash channel + the single
UTC-day window, so the scan is naturally small — no global lookback). Moving the
aggregation onto the ARQ worker (``app/queue.py`` is the seam) is the documented
follow-up.
"""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from .config import settings
from .models import CtrEvent, CtrReport, Transaction, new_id, now_ms

_CASH_CHANNEL = "cash"


class CtrNotAllowed(Exception):
    """Raised when a CTR action is not legal in the report's current state
    (e.g. deciding a report that has already been filed/exempted)."""


def business_day_of(ts_ms: int) -> str:
    """The UTC business day (``YYYY-MM-DD``) a transaction's epoch-ms falls on.

    UTC keeps the aggregation deterministic and timezone-independent for the
    pilot; a configurable reporting timezone is a documented follow-up.
    """
    return datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")


def _business_day_start_ms(business_day: str) -> int:
    """Epoch-ms of 00:00:00 UTC on the given ``YYYY-MM-DD``."""
    dt = datetime.strptime(business_day, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def _business_day_window_ms(business_day: str) -> tuple[int, int]:
    """Half-open epoch-ms window ``[start, end)`` of a UTC ``YYYY-MM-DD``."""
    start = _business_day_start_ms(business_day)
    return start, start + 24 * 3600 * 1000


def _filing_due_ts(business_day: str) -> int:
    return _business_day_start_ms(business_day) + settings.ctr_filing_window_ms


async def get_for_day(
    session: AsyncSession,
    customer_id: str,
    business_day: str,
    currency: str,
) -> CtrReport | None:
    return await session.scalar(
        select(CtrReport).where(
            CtrReport.customer_id == customer_id,
            CtrReport.business_day == business_day,
            CtrReport.currency == currency,
        )
    )


async def _day_currency_aggregates(
    session: AsyncSession, customer_id: str, business_day: str
) -> dict[str, tuple[float, list[str]]]:
    """Aggregate a customer's cash on one UTC business day, **per currency**.

    A dedicated SQL ``SUM`` / ``GROUP BY currency`` over the cash transactions in
    that single day window — **no row-count lookback cap** (the WHERE clause is
    pinned to the customer, the cash channel, and the one UTC-day window, so the
    scan is bounded by the day, not an arbitrary recent-row limit). Currencies are
    never summed together: each is its own objective obligation judged against the
    threshold independently. Returns ``{currency: (total, ordered_refs)}``.
    """
    start_ms, end_ms = _business_day_window_ms(business_day)
    base = (
        Transaction.customer_id == customer_id,
        Transaction.channel == _CASH_CHANNEL,
        Transaction.ts >= start_ms,
        Transaction.ts < end_ms,
    )

    totals = (
        await session.execute(
            select(Transaction.currency, func.sum(Transaction.amount))
            .where(*base)
            .group_by(Transaction.currency)
        )
    ).all()

    out: dict[str, tuple[float, list[str]]] = {}
    for currency, total in totals:
        # Oldest-first ref order so the audit reads naturally. A second small,
        # bounded query (one day's cash of one currency) keeps the refs aligned
        # with the SQL-summed total.
        refs = list(
            (
                await session.scalars(
                    select(Transaction.ref)
                    .where(*base, Transaction.currency == currency)
                    .order_by(Transaction.ts.asc(), Transaction.ref.asc())
                )
            ).all()
        )
        out[currency] = (float(total or 0.0), refs)
    return out


async def aggregate_cash_ctrs(
    session: AsyncSession,
    affected_days: list[tuple[str, str]],
) -> list[CtrReport]:
    """Detect / update CTR obligations for the ``(customer, business_day)`` pairs
    a batch touched.

    For each affected ``(customer, business_day)`` it aggregates that day's cash
    **directly in SQL, per currency** (no lookback cap) and, for any currency
    whose aggregate meets ``settings.ctr_threshold``, creates or updates the
    single ``(customer, business_day, currency)`` CTR obligation. Returns the
    reports that were created or grown (for the ingest result / logging).

    Idempotent by construction: the aggregate is recomputed from the stored cash
    transactions, so re-running over the same data yields the same amount and ref
    set — a report is only updated when the recomputed figures actually changed.
    A report already **decided** (filed/exempt) is never silently re-opened; its
    figures are frozen at decision time (a documented bound — continuing-activity
    linkage is a follow-up).
    """
    threshold = settings.ctr_threshold
    touched: list[CtrReport] = []

    # De-dupe the affected (customer, day) pairs — a batch may touch the same day
    # via several transactions.
    for customer_id, business_day in sorted(set(affected_days)):
        by_currency = await _day_currency_aggregates(session, customer_id, business_day)
        for currency, (total, refs) in by_currency.items():
            if total < threshold:
                continue
            report = await get_for_day(session, customer_id, business_day, currency)
            if report is None:
                report = await _create(
                    session,
                    customer_id=customer_id,
                    business_day=business_day,
                    amount=total,
                    currency=currency,
                    refs=refs,
                )
                touched.append(report)
            elif _changed(report, total, refs):
                # A decided report is terminal — its figures are frozen.
                if report.status != "draft":
                    continue
                _grow(report, amount=total, refs=refs)
                touched.append(report)

    if touched:
        await session.commit()
        for report in touched:
            await session.refresh(report)
    return touched


def _changed(report: CtrReport, amount: float, refs: list[str]) -> bool:
    return report.amount != amount or list(report.txn_refs or []) != refs


async def _create(
    session: AsyncSession,
    *,
    customer_id: str,
    business_day: str,
    amount: float,
    currency: str,
    refs: list[str],
) -> CtrReport:
    now = now_ms()
    report = CtrReport(
        id=new_id(),
        customer_id=customer_id,
        business_day=business_day,
        status="draft",
        created_ts=now,
        updated_ts=now,
        amount=amount,
        currency=currency,
        txn_refs=refs,
        filing_due_ts=_filing_due_ts(business_day),
    )
    report.events.append(
        CtrEvent(
            id=new_id(),
            ts=now,
            actor="system",
            type="detected",
            text=(
                f"CTR obligation detected: {amount:,.2f} {currency} cash on "
                f"{business_day} across {len(refs)} transaction(s) "
                f"(threshold {settings.ctr_threshold:,.0f})"
            )[:2000],
        )
    )
    session.add(report)
    return report


def _grow(report: CtrReport, *, amount: float, refs: list[str]) -> None:
    now = now_ms()
    report.amount = amount
    report.txn_refs = refs
    report.updated_ts = now
    report.events.append(
        CtrEvent(
            id=new_id(),
            ts=now,
            actor="system",
            type="updated",
            text=(
                f"CTR aggregate updated: {amount:,.2f} {report.currency} cash "
                f"across {len(refs)} transaction(s)"
            )[:2000],
        )
    )


async def get(session: AsyncSession, ctr_id: str) -> CtrReport | None:
    return await session.get(CtrReport, ctr_id)


async def list_reports(
    session: AsyncSession,
    *,
    status: str | None = None,
    customer_id: str | None = None,
    overdue: bool | None = None,
    limit: int = 200,
    offset: int = 0,
) -> list[CtrReport]:
    stmt = select(CtrReport).order_by(CtrReport.filing_due_ts.asc(), CtrReport.created_ts.desc())
    if status and status != "all":
        stmt = stmt.where(CtrReport.status == status)
    if customer_id:
        stmt = stmt.where(CtrReport.customer_id == customer_id)
    if overdue:
        # Overdue = still a draft past its filing deadline (a decided report's
        # clock has stopped).
        stmt = stmt.where(
            CtrReport.status == "draft",
            CtrReport.filing_due_ts.is_not(None),
            CtrReport.filing_due_ts < now_ms(),
        )
    return list((await session.scalars(stmt.limit(limit).offset(offset))).all())


async def decide(
    session: AsyncSession,
    report: CtrReport,
    decision: str,
    actor: str,
    filed_ref: str | None = None,
    rationale: str | None = None,
) -> CtrReport:
    """Terminal file / exempt disposition (manager-gated at the route).

    Sets the report status + decision + decided_ts and appends an immutable
    ``CtrEvent``. Once decided, the report is terminal — re-deciding raises
    ``CtrNotAllowed``.
    """
    if report.status != "draft":
        raise CtrNotAllowed("this CTR has already been decided")
    now = now_ms()
    report.decision = decision
    report.actor = actor
    report.decided_ts = now
    report.updated_ts = now
    if decision == "file":
        report.status = "filed"
        report.filed_ref = (filed_ref or "").strip()
        note = f"CTR filed (ref {report.filed_ref})"
    else:  # exempt
        report.status = "exempt"
        report.rationale = (rationale or "").strip()
        note = f"CTR exempted: {report.rationale}"
    report.events.append(
        CtrEvent(
            id=new_id(),
            ts=now,
            actor=actor,
            type="decision",
            text=note[:2000],
        )
    )
    await session.commit()
    await session.refresh(report)
    return report


def to_ctr_out(report: CtrReport):
    from .schemas import CtrReportOut

    return CtrReportOut(
        id=report.id,
        customer_id=report.customer_id,
        business_day=report.business_day,
        status=report.status,
        created_ts=report.created_ts,
        updated_ts=report.updated_ts,
        amount=report.amount,
        currency=report.currency,
        txn_refs=list(report.txn_refs or []),
        filing_due_ts=report.filing_due_ts,
        decision=report.decision,
        decided_ts=report.decided_ts,
        filed_ref=report.filed_ref,
        rationale=report.rationale,
        actor=report.actor,
    )
