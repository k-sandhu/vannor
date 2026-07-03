"""Graph / network link-analysis orchestration (Module C, issue #315, ADR 0016).

Loads the customer master + the ingested transactions, builds the pure
:mod:`app.graph` shared-counterparty graph, and projects it to the read API
(``GET /network/*``). Also runs the funnel detection that raises a
``shared_counterparty_network`` alert during ingest (the active "surface hidden
links" signal), de-duplicated like the interdiction screen.

Read-only and **migration-free** — every projection is computed from existing
rows (customers, transactions, alerts), so no schema change. At pilot data
volumes the whole linked book is built in process; a windowed/streamed build (or
moving to a real graph store) is the documented follow-up (ADR 0016).
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from . import alert_repo, graph as graphlib
from .config import settings
from .models import Alert, Customer, Transaction, now_ms
from .risk_rating import FACTOR_PEP, FACTOR_SANCTIONS
from .schemas import (
    GraphEdgeOut,
    GraphNodeOut,
    NetworkCustomerOut,
    NetworkGraphOut,
    NetworkOverviewOut,
    NetworkPathOut,
    NetworkSummaryOut,
    SharedCounterpartyOut,
)

# Rank for ordering networks worst-first (mirrors the UI risk tone order).
_RISK_RANK = {"high": 3, "medium": 2, "low": 1}


# --- loading -----------------------------------------------------------------


def _customer_flags(customer: Customer) -> list[str]:
    """Screening flags (``pep``/``sanctions``) persisted on the customer.

    Derived from the rating-engine FLAG factors (same representation the cross-
    entity query filters on — ``risk_factors`` key membership), so a PEP/sanctioned
    customer is marked consistently across the app regardless of its CDD band."""
    flags: list[str] = []
    for f in customer.risk_factors or []:
        key = f.get("key") if isinstance(f, dict) else None
        if key == FACTOR_PEP and "pep" not in flags:
            flags.append("pep")
        elif key == FACTOR_SANCTIONS and "sanctions" not in flags:
            flags.append("sanctions")
    return flags


async def _alert_context(
    session: AsyncSession,
) -> tuple[set[str], set[str]]:
    """One pass over monitoring alerts → (flagged txn refs, sanctioned cp keys).

    ``flagged_refs`` are the transaction refs any monitoring alert names (so an
    edge can render as flagged). ``sanctioned_keys`` are the normalized
    counterparty keys a *real* sanctions interdiction matched (a fail-closed,
    could-not-screen alert is not proof of a sanctioned party, so it is excluded)."""
    flagged_refs: set[str] = set()
    sanctioned_keys: set[str] = set()
    alerts = (
        await session.scalars(select(Alert).where(Alert.source == "monitoring"))
    ).all()
    for a in alerts:
        # An adjudicated false-positive is no longer a live signal: a released
        # interdiction (manager ruled it a false positive) or a dismissed alert
        # must NOT keep painting its counterparty sanctioned / its payments flagged
        # — that would undercut the maker-checker disposition. Only still-open
        # alerts contribute graph signal.
        if a.status in ("released", "dismissed"):
            continue
        detail = a.detail if isinstance(a.detail, dict) else {}
        for ref in detail.get("txnRefs", []) or []:
            if isinstance(ref, str):
                flagged_refs.add(ref)
        if a.typology == alert_repo.SANCTIONS_COUNTERPARTY and not detail.get(
            "screeningFailed"
        ):
            key = graphlib.normalize_counterparty(a.subject_name)
            if key:
                sanctioned_keys.add(key)
    return flagged_refs, sanctioned_keys


async def build(session: AsyncSession) -> graphlib.Graph:
    """Load the linked book and build the shared-counterparty graph."""
    customers = list(
        (
            await session.scalars(
                select(Customer).order_by(Customer.created_ts).limit(
                    settings.network_load_limit
                )
            )
        ).all()
    )
    payments = list(
        (
            await session.scalars(
                select(Transaction)
                .where(Transaction.customer_id.isnot(None))
                .order_by(Transaction.ts.desc())
                .limit(settings.network_load_limit)
            )
        ).all()
    )
    flagged_refs, sanctioned_keys = await _alert_context(session)
    customer_flags = {c.id: _customer_flags(c) for c in customers}
    return graphlib.build_graph(
        customers,
        payments,
        flagged_refs=flagged_refs,
        sanctioned_keys=sanctioned_keys,
        customer_flags=customer_flags,
    )


# --- projection helpers ------------------------------------------------------


def _node_out(node: graphlib.GraphNode) -> GraphNodeOut:
    return GraphNodeOut(
        id=node.id,
        kind=node.kind,
        label=node.label,
        degree=node.degree,
        ref=node.ref,
        risk=node.risk,
        nationality=node.nationality,
        status=node.status,
        flags=list(node.flags),
        country=node.country,
        sanctioned=node.sanctioned,
    )


def _edge_out(edge: graphlib.GraphEdge) -> GraphEdgeOut:
    return GraphEdgeOut(
        source=edge.source,
        target=edge.target,
        txn_count=edge.txn_count,
        total_amount=round(edge.total_amount, 2),
        currencies=list(edge.currencies),
        txn_refs=list(edge.txn_refs),
        flagged=edge.flagged,
        last_ts=edge.last_ts,
    )


def _network_id(graph: graphlib.Graph, component: set[str]) -> str:
    """A stable id for a component, derived from its smallest customer node id.

    Stable across calls (deterministic from membership), so the UI can select a
    network and re-fetch it without the server holding state."""
    customer_ids = sorted(
        n for n in component if graph.nodes[n].kind == graphlib.CUSTOMER
    )
    anchor = customer_ids[0] if customer_ids else min(component)
    return f"net:{anchor}"


def _summary(graph: graphlib.Graph, component: set[str]) -> NetworkSummaryOut:
    score = graphlib.score_network(
        graph, component, funnel_min=settings.network_funnel_min_customers
    )
    customers = sorted(
        (graph.nodes[n] for n in component if graph.nodes[n].kind == graphlib.CUSTOMER),
        key=lambda c: (_RISK_RANK.get(c.risk or "", 0) * -1, c.ref or ""),
    )
    counterparties = [
        n for n in component if graph.nodes[n].kind == graphlib.COUNTERPARTY
    ]
    hubs = graphlib.shared_counterparties(graph, component, min_customers=2)
    flagged = any(e.flagged for e in graphlib.induced_edges(graph, component))
    return NetworkSummaryOut(
        id=_network_id(graph, component),
        risk=score.risk,
        reasons=score.reasons,
        size=len(component),
        customer_count=len(customers),
        counterparty_count=len(counterparties),
        flagged=flagged,
        customers=[
            NetworkCustomerOut(id=c.id, ref=c.ref or "", name=c.label, risk=c.risk or "low")
            for c in customers
        ],
        shared_counterparties=[
            SharedCounterpartyOut(
                id=h.id,
                name=h.name,
                country=h.country,
                customer_count=h.customer_count,
                sanctioned=h.sanctioned,
            )
            for h in hubs
        ],
    )


def _graph_out(
    graph: graphlib.Graph,
    node_ids: set[str],
    *,
    center: str | None,
    truncated: bool,
    summary_component: set[str] | None,
) -> NetworkGraphOut:
    """Project an induced subgraph (the rendered nodes/edges) + a summary.

    The summary is computed over ``summary_component`` (the customer's *full*
    network) when given, so the risk read is honest even if the rendered subgraph
    is a bounded ego slice."""
    nodes = [_node_out(graph.nodes[n]) for n in node_ids]
    nodes.sort(key=lambda n: (0 if n.kind == graphlib.CUSTOMER else 1, n.label.lower()))
    edges = [_edge_out(e) for e in graphlib.induced_edges(graph, node_ids)]
    summary = (
        _summary(graph, summary_component) if summary_component is not None else None
    )
    return NetworkGraphOut(
        nodes=nodes, edges=edges, center=center, truncated=truncated, summary=summary
    )


def _is_network(graph: graphlib.Graph, component: set[str]) -> bool:
    """A surfaced network is a component with two or more linked customers."""
    return (
        sum(1 for n in component if graph.nodes[n].kind == graphlib.CUSTOMER) >= 2
    )


# --- read API ----------------------------------------------------------------


async def overview(session: AsyncSession) -> NetworkOverviewOut:
    """Graph-wide counts + the highest-risk networks (the landing view)."""
    graph = await build(session)
    components = graphlib.connected_components(graph)
    networks = [c for c in components if _is_network(graph, c)]
    funnels = graphlib.detect_funnels(graph, settings.network_funnel_min_customers)
    summaries = [_summary(graph, c) for c in networks]
    summaries.sort(
        key=lambda s: (_RISK_RANK.get(s.risk, 0), s.customer_count, s.size),
        reverse=True,
    )
    customer_count = sum(
        1 for n in graph.nodes.values() if n.kind == graphlib.CUSTOMER
    )
    return NetworkOverviewOut(
        entity_count=len(graph.nodes),
        customer_count=customer_count,
        counterparty_count=len(graph.nodes) - customer_count,
        link_count=len(graph.edges),
        network_count=len(networks),
        funnel_count=len(funnels),
        networks=summaries[: settings.network_overview_limit],
    )


async def customer_network(
    session: AsyncSession, customer_id: str, depth: int
) -> NetworkGraphOut | None:
    """A customer's ego network (BFS to ``depth``) + its full-network summary.

    Returns ``None`` only when the customer id is unknown (→ the route 404s); a
    known customer with no links returns a friendly single-node graph. The
    rendered subgraph is bounded by ``network_max_nodes`` (truncation is
    surfaced); the risk summary covers the customer's whole connected component."""
    graph = await build(session)
    if customer_id not in graph.nodes:
        return None
    depth = max(1, min(depth, settings.network_ego_max_depth))
    node_ids, truncated = graphlib.ego_network(
        graph, customer_id, depth=depth, max_nodes=settings.network_max_nodes
    )
    component = graphlib.component_of(graph, customer_id)
    return _graph_out(
        graph,
        node_ids,
        center=customer_id,
        truncated=truncated,
        summary_component=component,
    )


async def network_by_id(
    session: AsyncSession, network_id: str
) -> NetworkGraphOut | None:
    """The full component selected by its stable network id (404 → None)."""
    graph = await build(session)
    for component in graphlib.connected_components(graph):
        if _network_id(graph, component) != network_id:
            continue
        node_ids = component
        truncated = False
        if len(component) > settings.network_max_nodes:
            # Render a bounded slice anchored on a customer; the summary still
            # describes the whole component.
            anchor = sorted(
                n for n in component if graph.nodes[n].kind == graphlib.CUSTOMER
            )[0]
            node_ids, truncated = graphlib.ego_network(
                graph,
                anchor,
                depth=settings.network_ego_max_depth,
                max_nodes=settings.network_max_nodes,
            )
        return _graph_out(
            graph,
            node_ids,
            center=None,
            truncated=truncated,
            summary_component=component,
        )
    return None


async def find_path(
    session: AsyncSession, from_id: str, to_id: str
) -> NetworkPathOut:
    """Shortest connection path between two entities (customers or counterparties).

    ``from_id``/``to_id`` are node ids (a customer id, or a ``cp:<key>``
    counterparty id). Answers "how is account A connected to B / to this
    sanctioned party?"."""
    graph = await build(session)
    path = graphlib.shortest_path(graph, from_id, to_id)
    if path is None:
        return NetworkPathOut(found=False, hops=0, nodes=[], edges=[])
    nodes = [_node_out(graph.nodes[n]) for n in path]
    edges = [
        _edge_out(graph.edge(path[i], path[i + 1]))  # type: ignore[arg-type]
        for i in range(len(path) - 1)
    ]
    return NetworkPathOut(found=True, hops=len(path) - 1, nodes=nodes, edges=edges)


# --- funnel detection → monitoring alert (ingest) ----------------------------


def _funnel_severity(graph: graphlib.Graph, funnel: graphlib.Funnel) -> tuple[str, float]:
    """High when the funnel touches a sanctioned party or a risky customer."""
    if funnel.sanctioned:
        return "high", 0.85
    for cid in funnel.customer_ids:
        node = graph.nodes.get(cid)
        if node and ((node.risk or "") == "high" or {"pep", "sanctions"} & set(node.flags or [])):
            return "high", 0.8
    return "medium", 0.6


async def _grow_network_alert(
    session: AsyncSession,
    alert: Alert,
    funnel: graphlib.Funnel,
    refs_by_pair: dict[tuple[str, str], list[str]],
) -> None:
    """Widen an existing network alert as more accounts join the funnel.

    Evidence (``txnRefs``) is keyed by ``(customer, counterparty)`` so a member's
    unrelated payment to *another* party is never dragged into this funnel's
    evidence — only the refs on the edge to THIS funnel's counterparty."""
    detail = dict(alert.detail or {})
    cust_ids = sorted(set(detail.get("customerIds", []) or []) | set(funnel.customer_ids))
    txn_refs = set(detail.get("txnRefs", []) or [])
    for cid in funnel.customer_ids:
        txn_refs.update(refs_by_pair.get((cid, funnel.counterparty_id), []))
    detail["customerIds"] = cust_ids
    detail["customerCount"] = len(cust_ids)
    detail["txnRefs"] = sorted(txn_refs)
    detail.setdefault(
        "counterpartyKey", graphlib.normalize_counterparty(funnel.counterparty_name)
    )
    if len(cust_ids) != (alert.detail or {}).get("customerCount"):
        alert.detail = detail
        alert.updated_ts = now_ms()
        await session.commit()
        await session.refresh(alert)


async def detect_and_alert_funnels(
    session: AsyncSession, affected_customer_ids: set[str]
) -> list[Alert]:
    """Raise/grow a ``shared_counterparty_network`` alert per qualifying funnel.

    Runs at ingest (after the typology + interdiction + CTR work). Builds the
    graph, detects counterparties shared by ``network_funnel_min_customers`` or
    more customers, and alerts only on funnels that **this batch touched** (one of
    the just-ingested customers is a member) so an old, already-known funnel is not
    re-surfaced. De-duplicated per counterparty in-window (a widening funnel grows
    the open alert rather than raising a duplicate). Network-level — the alert's
    ``customer_id`` is null; the member refs ride ``detail``."""
    if not affected_customer_ids:
        return []
    graph = await build(session)
    funnels = graphlib.detect_funnels(graph, settings.network_funnel_min_customers)

    # The transaction refs each customer contributed to EACH counterparty, keyed
    # by (customer_id, counterparty_id). Keying by the pair (not just the customer)
    # keeps a funnel's evidence to the payments on the edge to THAT counterparty —
    # a member's unrelated payments to other parties never leak into the alert.
    refs_by_pair: dict[tuple[str, str], list[str]] = {}
    for (a, b), edge in graph.edges.items():
        cust = a if graph.nodes[a].kind == graphlib.CUSTOMER else b
        cp = b if cust == a else a
        if graph.nodes[cp].kind != graphlib.COUNTERPARTY:
            continue
        refs_by_pair[(cust, cp)] = list(edge.txn_refs)

    created: list[Alert] = []
    for funnel in funnels:
        if not (set(funnel.customer_ids) & affected_customer_ids):
            continue  # an old funnel this batch did not contribute to — skip
        existing = await alert_repo.find_open_network_alert(
            session, funnel.counterparty_name
        )
        if existing is not None:
            await _grow_network_alert(session, existing, funnel, refs_by_pair)
            continue
        severity, score = _funnel_severity(graph, funnel)
        member_refs = sorted(
            graph.nodes[cid].ref
            for cid in funnel.customer_ids
            if graph.nodes[cid].ref
        )
        txn_refs = sorted(
            {
                r
                for cid in funnel.customer_ids
                for r in refs_by_pair.get((cid, funnel.counterparty_id), [])
            }
        )
        alert = await alert_repo.create_alert(
            session,
            source="monitoring",
            typology=alert_repo.SHARED_COUNTERPARTY_NETWORK,
            severity=severity,
            score=score,
            subject_name=funnel.counterparty_name,
            customer_id=None,
            detail={
                "rule": "NET-001 Shared-Counterparty Network",
                "counterparty": funnel.counterparty_name,
                # Normalized key (case/whitespace-folded) — the dedup identity, so
                # a later differently-spelled payment grows this alert, not a dup.
                "counterpartyKey": graphlib.normalize_counterparty(funnel.counterparty_name),
                "counterpartyCountry": funnel.country,
                "customerCount": len(funnel.customer_ids),
                "customerIds": sorted(funnel.customer_ids),
                "customerRefs": member_refs,
                "sanctioned": funnel.sanctioned,
                "networkId": _network_id(graph, graphlib.component_of(graph, funnel.customer_ids[0])),
                "txnRefs": txn_refs,
            },
        )
        created.append(alert)
    return created
