"""Graph / network link-analysis read API (Module C, issue #315, ADR 0016).

The proposal's monitoring "graph" promise — *surface hidden links between
accounts* — as a read-only investigative surface over the shared-counterparty
graph (``app.graph`` / ``app.graph_repo``). Two customers paying the same
counterparty are linked even when they never transact directly; this router lets
an analyst see those networks, walk a customer's ego network, and find the path
connecting two entities.

Thin like the other routers: role floor → repo. Role floor (ADR 0008): any known
business role may explore the graph; the ``ingest`` service account (a write-only
feed identity) is rejected. Migration-free — every response is computed from the
existing customer/transaction/alert rows.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession

from .. import graph_repo
from ..auth import require_user_role
from ..config import settings
from ..db import get_session
from ..schemas import NetworkGraphOut, NetworkOverviewOut, NetworkPathOut

router = APIRouter(tags=["network"])


@router.get("/network/overview", response_model=NetworkOverviewOut)
async def network_overview(
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> NetworkOverviewOut:
    """Graph-wide counts + the highest-risk networks (the landing view).

    A network is a connected component with two or more customers linked through
    shared counterparties — the hidden links between accounts."""
    return await graph_repo.overview(session)


@router.get("/network/path", response_model=NetworkPathOut)
async def network_path(
    from_id: str = Query(..., alias="from", min_length=1, description="source node id"),
    to_id: str = Query(..., alias="to", min_length=1, description="target node id"),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> NetworkPathOut:
    """Shortest connection path between two entities (customers or counterparties).

    ``from``/``to`` are node ids (a customer id, or a ``cp:<key>`` counterparty
    id). ``found=false`` when the two are in different networks. Declared before
    ``/network/{network_id}`` so the literal path isn't captured as an id."""
    return await graph_repo.find_path(session, from_id, to_id)


@router.get("/network/customers/{customer_id}", response_model=NetworkGraphOut)
async def customer_network(
    customer_id: str,
    depth: int | None = Query(
        None,
        ge=1,
        le=settings.network_ego_max_depth,
        description="BFS hops from the customer (defaults to NETWORK_EGO_DEPTH)",
    ),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> NetworkGraphOut:
    """A customer's ego network (BFS subgraph) + its whole-network risk summary.

    A known customer with no linked transactions returns a friendly single-node
    graph ("no links found"); only an **unknown** customer id is a 404."""
    result = await graph_repo.customer_network(
        session, customer_id, depth or settings.network_ego_depth
    )
    if result is None:
        raise HTTPException(
            status_code=404, detail="customer not found in the transaction graph"
        )
    return result


@router.get("/network/{network_id}", response_model=NetworkGraphOut)
async def network_detail(
    network_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> NetworkGraphOut:
    """A whole network (connected component) by its stable id (404 if unknown)."""
    result = await graph_repo.network_by_id(session, network_id)
    if result is None:
        raise HTTPException(status_code=404, detail="network not found")
    return result
