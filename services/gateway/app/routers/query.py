"""Cross-entity structured query (issue #301, audit §6 query pillar).

``POST /query`` is the canonical AML investigative cut: a structured predicate
that JOINS a payment to its OWNING customer so a single filter can span both
tables ("cash > 10k to high-risk countries for high-risk/PEP customers in the
last 30 days") — impossible on the per-table list endpoints because
``Transaction`` carries no risk/nationality. The predicate is a bounded set of
AND-ed range/set operators (no free-text DSL, no OR-of-groups, no graph — all
documented follow-ups). The join, paging and true total live in
:mod:`app.query_repo`; this router is thin (role floor → repo).

Role floor (ADR 0008): any known business role (analyst/manager/auditor/admin)
may run a query; the ``ingest`` service account is rejected (it is a write-only
feed identity, not an investigator). POST is used (not GET) because the predicate
is a structured body, not a flat query string, and the request must not leak
subject-shaped filters into access logs (AGENTS.md invariant 4).
"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from .. import query_repo
from ..auth import require_user_role
from ..db import get_session
from ..schemas import QueryRequest, QueryResultOut

router = APIRouter(tags=["query"])


@router.post("/query", response_model=QueryResultOut)
async def run_query(
    req: QueryRequest,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> QueryResultOut:
    """Run a cross-entity structured predicate over transactions ⋈ customers.

    All predicate fields are optional and AND-ed; an empty body returns a
    bounded, newest-first page of the whole customer-linked book. Returns the
    page rows plus a true matching total for "N of M" paging."""
    return await query_repo.run_query(session, req)
