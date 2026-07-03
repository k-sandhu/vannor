"""Cross-entity structured query (issue #301).

The canonical AML investigative cut: every list endpoint filters only its own
table, so the most basic typology hunt — "cash > 10k to high-risk countries for
high-risk/PEP customers in the last 30 days" — is impossible because
``Transaction`` carries no risk/nationality and ``Customer`` is never joined to
it. This module is the missing JOIN.

``run_query`` builds ONE SQLAlchemy statement that inner-joins ``transactions``
to the OWNING ``customers`` row and ANDs a small structured predicate across both
tables (transaction amount/currency/direction/channel/counterparty-country/date;
customer risk/nationality/status **and the PEP / sanctions screening flags**). It
pages the rows (limit/offset) and returns a **true** matching total (a second
COUNT over the same predicate), so the UI can show "N of M" without walking the
whole book.

The PEP / sanctions flags are deliberately separate predicates from
``customerRisk``: the motivating AML cut is "cash > 10k to high-risk countries for
**PEP** customers", and ``customerRisk=high`` is NOT a PEP filter — a customer can
be high for geography/occupation/override while a PEP rates medium. The flags are
derived by the rating engine at onboarding and persisted on the customer; this
module filters on that persisted representation (see ``_apply_predicate``).

Bounded first slice: a join + a handful of range/set operators. Composite indexes
for the join, an OR/group predicate model, and find-similar are documented
follow-ups (issue #301) — and this stays **migration-free** (no new indexes).
"""

from __future__ import annotations

from sqlalchemy import Select, String, cast, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import Customer, Transaction
from .risk_rating import FACTOR_PEP, FACTOR_SANCTIONS
from .schemas import QueryRequest, QueryResultOut, QueryResultRow

# The PEP/sanctions flag is persisted on the customer as a rating-engine FLAG
# factor (``risk_rating._topic_factors``): a PEP-flagged customer carries a
# ``risk_factors`` entry whose ``key`` is ``FACTOR_PEP`` ("pep"); a
# sanctions-flagged one carries ``FACTOR_SANCTIONS`` ("sanctions"). The factor is
# emitted ONLY when the screening topic is present, so *presence of the key* is
# the flag — it does not depend on the band (a PEP can be medium; a high-risk
# customer need not be a PEP), which is exactly why ``customerRisk`` is not a
# substitute. We match on the persisted representation portably: the generic
# ``JSON`` column is text on SQLite / json on Postgres, so we cast to text and
# match the quoted key value (``"pep"`` / ``"sanctions"``) — a fragment that only
# occurs as a factor key (labels are "PEP exposure"/"Sanctions exposure", details
# are capitalized prose), is whitespace-independent, and is stored verbatim by
# both backends. No migration (no new column/index).
_PEP_FACTOR_FRAGMENT = f'"{FACTOR_PEP}"'
_SANCTIONS_FACTOR_FRAGMENT = f'"{FACTOR_SANCTIONS}"'


def _apply_predicate(stmt: Select, req: QueryRequest) -> Select:
    """AND every supplied predicate onto a statement already joined customers.

    Shared by the page query and the COUNT so the total can never drift from the
    rows. The join itself (``Transaction`` ⋈ ``Customer``) is applied by the
    caller — a payment with no resolved customer is intentionally excluded: a
    cross-entity cut is, by definition, over customer-linked activity.
    """
    # --- transaction predicates ----------------------------------------------
    if req.amount_op == "gte" and req.amount is not None:
        stmt = stmt.where(Transaction.amount >= req.amount)
    elif req.amount_op == "lte" and req.amount is not None:
        stmt = stmt.where(Transaction.amount <= req.amount)
    elif req.amount_op == "eq" and req.amount is not None:
        stmt = stmt.where(Transaction.amount == req.amount)
    elif req.amount_op == "between" and req.amount is not None and req.amount_max is not None:
        stmt = stmt.where(Transaction.amount >= req.amount, Transaction.amount <= req.amount_max)

    if req.currency:
        stmt = stmt.where(func.lower(Transaction.currency) == req.currency.lower())
    if req.direction:
        stmt = stmt.where(Transaction.direction == req.direction)
    if req.channel:
        stmt = stmt.where(Transaction.channel == req.channel)
    if req.counterparty_countries:
        codes = [c.strip().upper() for c in req.counterparty_countries if c and c.strip()]
        if codes:
            stmt = stmt.where(func.upper(Transaction.counterparty_country).in_(codes))
    if req.date_from is not None:
        stmt = stmt.where(Transaction.ts >= req.date_from)
    if req.date_to is not None:
        stmt = stmt.where(Transaction.ts <= req.date_to)

    # --- customer predicates (the join) --------------------------------------
    if req.customer_risk:
        stmt = stmt.where(Customer.risk.in_(req.customer_risk))
    if req.customer_nationalities:
        codes = [c.strip().upper() for c in req.customer_nationalities if c and c.strip()]
        if codes:
            stmt = stmt.where(func.upper(Customer.nationality).in_(codes))
    if req.customer_status:
        stmt = stmt.where(Customer.status == req.customer_status)
    # PEP / sanctions screening flags — filter on the persisted rating-engine FLAG
    # factor (see the module note). Each is an independent AND-ed membership test:
    # ``customerPep=true`` keeps only PEP-flagged customers, ``customerSanctions``
    # only sanctions-flagged ones; a false/omitted flag adds no constraint.
    if req.customer_pep:
        stmt = stmt.where(
            cast(Customer.risk_factors, String).like(f"%{_PEP_FACTOR_FRAGMENT}%")
        )
    if req.customer_sanctions:
        stmt = stmt.where(
            cast(Customer.risk_factors, String).like(f"%{_SANCTIONS_FACTOR_FRAGMENT}%")
        )

    return stmt


def _to_row(txn: Transaction, customer: Customer) -> QueryResultRow:
    return QueryResultRow(
        id=txn.id,
        ref=txn.ref,
        ts=txn.ts,
        amount=txn.amount,
        currency=txn.currency,
        direction=txn.direction,
        channel=txn.channel,
        counterparty_name=txn.counterparty_name,
        counterparty_country=txn.counterparty_country,
        description=txn.description,
        customer_id=customer.id,
        customer_ref=customer.ref,
        customer_name=customer.name,
        customer_risk=customer.risk,
        customer_nationality=customer.nationality,
        customer_status=customer.status,
    )


async def run_query(session: AsyncSession, req: QueryRequest) -> QueryResultOut:
    """Execute the cross-entity predicate and return a paged result + true total."""
    # True total over the full predicate (no limit/offset) — one COUNT join.
    count_stmt = _apply_predicate(
        select(func.count()).select_from(Transaction).join(
            Customer, Transaction.customer_id == Customer.id
        ),
        req,
    )
    total = int((await session.scalar(count_stmt)) or 0)

    # The page: newest payment first, stable secondary order on id so paging is
    # deterministic when timestamps collide.
    rows_stmt = (
        _apply_predicate(
            select(Transaction, Customer).join(
                Customer, Transaction.customer_id == Customer.id
            ),
            req,
        )
        .order_by(Transaction.ts.desc(), Transaction.id.desc())
        .limit(req.limit)
        .offset(req.offset)
    )
    result = await session.execute(rows_stmt)
    rows = [_to_row(txn, customer) for txn, customer in result.all()]

    return QueryResultOut(rows=rows, total=total, limit=req.limit, offset=req.offset)
