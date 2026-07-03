"""Transaction ingest + monitoring orchestration (Module C, ADR 0007).

``ingest_batch`` is the pipeline: store the batch (idempotent per ``ref``), then
run the pure typology rules in :mod:`app.monitoring` over each affected customer's
recent transactions and persist any detections as alerts (de-duplicated). It runs
**inline** today; :mod:`app.queue` is the seam where an ARQ worker would take over.
"""

from __future__ import annotations

import httpx
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from . import alert_repo, ctr_repo, customer_repo, graph_repo, monitoring, yente_client
from .config import settings
from .models import Alert, Transaction, new_id, now_ms
from .schemas import IngestResult, ScreenRequest, TransactionIn, TransactionOut

# How many of a customer's recent transactions to load for rule evaluation. The
# rules apply their own time window; this just bounds the read.
_EVAL_LOOKBACK = 500

# Interdiction confidence floor (issue #295): a counterparty yente hit below this
# score is treated as too weak to interdict a payment (avoids holding on noise).
_COUNTERPARTY_SCORE_FLOOR = 0.70

# Fail-closed review severity (issue #295): when a counterparty cannot be screened
# (yente errored), the unscreened payment is flagged for MANDATORY manual review.
# Counterparty screening is the compliance gate, not an incidental side effect —
# an unscreened payment is never treated as cleared.
_UNSCREENED_REVIEW_SEVERITY = "high"


async def _exists_ref(session: AsyncSession, ref: str) -> bool:
    return (
        await session.scalar(select(Transaction.id).where(Transaction.ref == ref).limit(1))
    ) is not None


async def _customer_txns(session: AsyncSession, customer_id: str) -> list[Transaction]:
    rows = (
        await session.scalars(
            select(Transaction)
            .where(Transaction.customer_id == customer_id)
            .order_by(Transaction.ts.desc())
            .limit(_EVAL_LOOKBACK)
        )
    ).all()
    return list(rows)


async def ingest_batch(
    session: AsyncSession,
    txns: list[TransactionIn],
    actor: str,
    http: httpx.AsyncClient | None = None,
) -> IngestResult:
    """Store a transaction batch and run monitoring over affected customers.

    ``http`` is the yente client used for **counterparty interdiction screening**
    (issue #295). The route owns it (``app.state.http``); when ``None`` (e.g. a
    unit test that doesn't exercise interdiction) the counterparty screen is
    skipped and only the pure typology rules run.
    """
    batch_id = new_id()
    now = now_ms()
    stored = duplicates = unmatched = 0
    # customer_id -> display name, for any customer touched by this batch
    affected: dict[str, str] = {}
    # (customer_id, business_day) pairs this batch's stored CASH transactions
    # land on — the specific days the CTR aggregation must recompute (a backdated
    # cash txn touches a prior day, not just "today"). issue #302 review P1.
    cash_days: set[tuple[str, str]] = set()
    # Stored (customer-linked) transactions from THIS batch, for counterparty
    # interdiction screening — (customer_id, name, ref, counterparty_name).
    stored_linked: list[tuple[str, str, str, str]] = []

    for t in txns:
        customer = (
            await customer_repo.resolve_customer(session, t.customer_id) if t.customer_id else None
        )
        if customer is None:
            # No customer key, or a key that didn't resolve — store it unlinked.
            unmatched += 1

        if await _exists_ref(session, t.ref):
            duplicates += 1
            continue

        session.add(
            Transaction(
                id=new_id(),
                ref=t.ref,
                customer_id=customer.id if customer else None,
                ts=t.ts or now,
                amount=t.amount,
                currency=t.currency,
                direction=t.direction,
                channel=t.channel,
                counterparty_name=t.counterparty_name,
                counterparty_country=t.counterparty_country,
                description=t.description,
                ingest_batch_id=batch_id,
                ingested_ts=now,
            )
        )
        stored += 1
        if customer is not None:
            affected[customer.id] = customer.name
            if (t.channel or "") == "cash":
                cash_days.add((customer.id, ctr_repo.business_day_of(t.ts or now)))
            if (t.counterparty_name or "").strip():
                stored_linked.append(
                    (customer.id, customer.name, t.ref, t.counterparty_name.strip())
                )

    await session.commit()

    created: list[Alert] = []
    # Live ingest runs the built-in default ruleset. Sandbox-only v1 (ADR 0017):
    # stored/edited monitoring rules drive the simulation surface, NOT live
    # alerting — so this path is byte-for-byte identical to pre-0017 behaviour.
    live_ruleset = monitoring.default_ruleset()
    for customer_id, name in affected.items():
        specs = monitoring.evaluate(await _customer_txns(session, customer_id), live_ruleset)
        for spec in specs:
            alert = await alert_repo.create_from_spec(
                session, spec, customer_id=customer_id, subject_name=name
            )
            if alert is not None:
                created.append(alert)

    # Objective threshold reporting (issue #302): aggregate each affected
    # (customer, business_day) CASH leg into a CTR obligation when it meets the
    # configured threshold — recomputed directly in SQL over the specific day(s)
    # this batch touched (so a backdated cash txn aggregates its own prior day,
    # and a same-day aggregate that only crosses the threshold past the 500th row
    # is still detected). Partitioned PER CURRENCY — currencies are never summed.
    # Independent of the suspicion-driven typology alerts above and of the
    # counterparty interdiction screen below — a CTR is a volume-driven filing,
    # not a suspicion. Idempotent per (customer, day, currency): a later same-day
    # cash batch grows the existing obligation, it never raises a duplicate.
    ctr_reports = await ctr_repo.aggregate_cash_ctrs(session, list(cash_days))

    # Payment-party interdiction (issue #295): screen each payment's counterparty
    # against the sanctions dataset. Runs after the typology rules so an inbox
    # ordering is stable. Skipped when no yente client was supplied.
    screening_failures = 0
    if http is not None and stored_linked:
        cp_alerts, screening_failures = await _screen_counterparties(
            session, stored_linked, http
        )
        created.extend(cp_alerts)

    # Network link analysis (issue #315, ADR 0016): the cross-account signal. A
    # counterparty now shared by >= NETWORK_FUNNEL_MIN_CUSTOMERS distinct customers
    # is a funnel/fan-out — a previously-hidden link between accounts that just
    # became visible. Raises (or grows) a ``shared_counterparty_network`` alert,
    # only on funnels this batch contributed to, deduped per counterparty. Runs
    # last so it can see the just-committed payments.
    network_alerts = await graph_repo.detect_and_alert_funnels(session, set(affected))
    created.extend(network_alerts)

    return IngestResult(
        batch_id=batch_id,
        received=len(txns),
        stored=stored,
        duplicates=duplicates,
        unmatched=unmatched,
        alerts_created=len(created),
        screening_failures=screening_failures,
        ctr_reports=len(ctr_reports),
        network_alerts=len(network_alerts),
        alerts=[alert_repo.to_alert_out(a) for a in created],
    )


async def _screen_counterparties(
    session: AsyncSession,
    linked: list[tuple[str, str, str, str]],
    http: httpx.AsyncClient,
) -> tuple[list[Alert], int]:
    """Screen each batch payment's counterparty against the sanctions dataset.

    ``linked`` is ``(customer_id, customer_name, txn_ref, counterparty_name)`` for
    every customer-linked payment in the batch that carried a counterparty.
    Returns ``(alerts, screening_failures)`` — the interdiction alerts raised and
    the count of counterparties that could not be screened (yente errored).

    **Dedup** (issue #295): screen each DISTINCT ``(customer_id, counterparty
    name)`` *once* — multiple payments to the same counterparty cost a single
    yente call, and a hit raises a single alert that carries every flagged
    payment's ref in ``detail.txnRefs``. A pre-existing open counterparty alert in
    the monitoring window is reused (its txnRefs grow) rather than re-alerted.

    **Fail closed** (issue #295 remediation): counterparty screening is the
    COMPLIANCE GATE, not an incidental side effect. When a counterparty cannot be
    screened because yente errored, the payment is NOT silently accepted — it
    raises a high-severity ``sanctions_counterparty`` review alert tagged
    ``detail.screeningFailed`` / ``detail.interdiction_unscreened`` so the
    unscreened payment goes to mandatory manual review, and the failure is counted
    back to the caller (surfaced in the ingest result). An unscreened payment is
    never returned as if the counterparty was cleared.

    Performance note: this is one yente call per distinct counterparty name. At
    pilot batch sizes that is acceptable; a batched/async yente match (one call,
    many queries) and moving the work onto the ARQ worker is the documented
    follow-up (``app/queue.py`` is the seam).
    """
    # Group the payment refs under each distinct (customer, counterparty) key,
    # preserving first-seen order so the screen order is deterministic.
    groups: dict[tuple[str, str], dict] = {}
    for customer_id, customer_name, ref, counterparty in linked:
        key = (customer_id, counterparty)
        grp = groups.setdefault(
            key, {"customer_id": customer_id, "name": counterparty, "refs": []}
        )
        if ref not in grp["refs"]:
            grp["refs"].append(ref)

    created: list[Alert] = []
    screening_failures = 0
    for grp in groups.values():
        customer_id = grp["customer_id"]
        counterparty = grp["name"]
        refs = grp["refs"]

        # Already an open counterparty alert for this customer+name in window?
        # Reuse it (append the new payment refs) — no duplicate alert, no re-screen.
        # This also covers a prior fail-closed review alert: a second unscreenable
        # payment to the same counterparty grows the open alert's refs rather than
        # raising a duplicate.
        existing = await alert_repo.find_open_counterparty_alert(
            session, customer_id, counterparty
        )
        if existing is not None:
            for ref in refs:
                await alert_repo.add_txn_ref(session, existing, ref)
            continue

        try:
            result = await yente_client.screen(
                ScreenRequest(name=counterparty, limit=5), http
            )
        except httpx.HTTPError:
            # FAIL CLOSED: a counterparty that could not be screened is flagged for
            # mandatory manual review, never accepted as cleared. The payment is
            # already stored and the typology alerts committed; this raises a
            # visible high-severity review alert and counts the failure back to
            # the caller (the ingest result surfaces it).
            screening_failures += 1
            alert = await alert_repo.create_alert(
                session,
                source="monitoring",
                typology=alert_repo.SANCTIONS_COUNTERPARTY,
                severity=_UNSCREENED_REVIEW_SEVERITY,
                score=0.0,
                subject_name=counterparty,
                customer_id=customer_id,
                detail={
                    "rule": "INT-001 Payment-Party Interdiction",
                    "screeningFailed": True,
                    "interdiction_unscreened": True,
                    "reason": "counterparty could not be screened (sanctions screening unavailable)",
                    "counterparty": counterparty,
                    "txnRefs": refs,
                },
            )
            created.append(alert)
            continue

        top = max(result.hits, key=lambda h: h.score, default=None)
        if top is None or top.score < _COUNTERPARTY_SCORE_FLOOR:
            continue

        alert = await alert_repo.create_alert(
            session,
            source="monitoring",
            typology=alert_repo.SANCTIONS_COUNTERPARTY,
            severity=settings.severity_band(top.score),
            score=top.score,
            subject_name=counterparty,
            customer_id=customer_id,
            entity_id=top.id,
            detail={
                "rule": "INT-001 Payment-Party Interdiction",
                "matchedEntity": top.caption or counterparty,
                "score": round(top.score, 4),
                "datasets": list(top.datasets or []),
                "topics": list(top.topics or []),
                "counterparty": counterparty,
                "txnRefs": refs,
            },
        )
        created.append(alert)

    return created, screening_failures


async def list_transactions(
    session: AsyncSession,
    *,
    customer_id: str | None = None,
    date_from: int | None = None,
    date_to: int | None = None,
    direction: str | None = None,
    channel: str | None = None,
    min_amount: float | None = None,
    country: str | None = None,
    limit: int = 200,
    offset: int = 0,
) -> list[Transaction]:
    stmt = select(Transaction).order_by(Transaction.ts.desc())
    if customer_id:
        stmt = stmt.where(Transaction.customer_id == customer_id)
    if date_from is not None:
        stmt = stmt.where(Transaction.ts >= date_from)
    if date_to is not None:
        stmt = stmt.where(Transaction.ts <= date_to)
    if direction:
        stmt = stmt.where(Transaction.direction == direction)
    if channel:
        stmt = stmt.where(Transaction.channel == channel)
    if min_amount is not None:
        stmt = stmt.where(Transaction.amount >= min_amount)
    if country:
        stmt = stmt.where(func.lower(Transaction.counterparty_country) == country.lower())
    return list((await session.scalars(stmt.limit(limit).offset(offset))).all())


# Interdiction state precedence for a payment (issue #295 remediation): a held
# payment outranks a merely-flagged one, which outranks a released (adjudicated)
# one. This is interdiction-ALERT adjudication state — NOT a settlement stop;
# there is no core-banking feed in this slice (the propagation is a follow-up).
_INTERDICTION_RANK = {"held": 3, "flagged": 2, "released": 1}


def _interdiction_state_of(status: str, typology: str) -> str | None:
    """Map a linked counterparty-sanctions alert's status to the payment's
    interdiction indicator, or None if the alert is not an interdiction one."""
    from . import alert_repo

    if typology != alert_repo.SANCTIONS_COUNTERPARTY:
        return None
    if status == "held":
        return "held"
    if status == "released":
        return "released"
    if status == "dismissed":
        return None  # a dismissed interdiction alert no longer holds the payment
    # new / in_review / escalated → an open interdiction alert is "flagged".
    return "flagged"


async def txn_context_by_ref(
    session: AsyncSession, txns: list[Transaction]
) -> tuple[dict[str, list[str]], dict[str, str]]:
    """For the given payments, map each ref → (linked monitoring alert ids,
    interdiction indicator). One query over the customers' monitoring alerts.

    The interdiction indicator is the worst-standing interdiction alert linked to
    the payment (held > flagged > released), derived from the alert's
    ``detail.txnRefs`` + status — so ``GET /transactions`` reflects that a payment
    has a held/released/flagged counterparty-sanctions alert (issue #295)."""
    refs = {t.ref for t in txns}
    customer_ids = {t.customer_id for t in txns if t.customer_id}
    if not refs or not customer_ids:
        return {ref: [] for ref in refs}, {}

    alerts = (
        await session.scalars(
            select(Alert).where(
                Alert.source == "monitoring",
                Alert.customer_id.in_(customer_ids),
            )
        )
    ).all()
    by_ref: dict[str, list[str]] = {ref: [] for ref in refs}
    interdiction: dict[str, str] = {}
    for alert in alerts:
        detail = alert.detail or {}
        txn_refs = detail.get("txnRefs") if isinstance(detail, dict) else None
        if not isinstance(txn_refs, list):
            continue
        state = _interdiction_state_of(alert.status, alert.typology)
        for ref in txn_refs:
            if not (isinstance(ref, str) and ref in by_ref):
                continue
            by_ref[ref].append(alert.id)
            if state is None:
                continue
            current = interdiction.get(ref)
            # Keep the worst-standing interdiction indicator for the payment.
            if current is None or _INTERDICTION_RANK[state] > _INTERDICTION_RANK[current]:
                interdiction[ref] = state
    return by_ref, interdiction


async def alert_ids_by_txn_ref(
    session: AsyncSession, txns: list[Transaction]
) -> dict[str, list[str]]:
    """Map transaction refs to monitoring alerts whose rule context names them."""
    by_ref, _ = await txn_context_by_ref(session, txns)
    return by_ref


def to_transaction_out(
    txn: Transaction,
    alert_ids: list[str] | None = None,
    interdiction_status: str | None = None,
) -> TransactionOut:
    return TransactionOut(
        id=txn.id,
        ref=txn.ref,
        customer_id=txn.customer_id,
        ts=txn.ts,
        amount=txn.amount,
        currency=txn.currency,
        direction=txn.direction,
        channel=txn.channel,
        counterparty_name=txn.counterparty_name,
        counterparty_country=txn.counterparty_country,
        description=txn.description,
        ingest_batch_id=txn.ingest_batch_id,
        ingested_ts=txn.ingested_ts,
        alert_ids=alert_ids or [],
        interdiction_status=interdiction_status,
    )
