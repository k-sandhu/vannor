"""Entity-relationship graph + link-analysis algorithms (Module C "The Brain").

The proposal's monitoring engine promised a *graph database to surface hidden
links between accounts* (shared devices/IPs in the brief). This module is the
pilot's honest realisation of that promise over the data the slice actually has:
the **shared-counterparty graph** built from the customer master and the ingested
transactions. Two customers who both transact with the same counterparty
("ACME Trading LLC") are *linked* even when they never transact with each other —
exactly the hidden link an analyst wants surfaced (a funnel / mule fan-out).

It is a **pure** module — no DB, no I/O — like :mod:`app.monitoring` and
:mod:`app.risk_rating`. The orchestration (load rows, project to the API, raise
alerts) lives in :mod:`app.graph_repo`; the algorithms here are unit-testable in
isolation. Pure Python + stdlib only: at pilot data volumes an in-process
adjacency graph is the boring, observable, license-clean choice — ArangoDB stays
a documented follow-up (ADR 0016), not a dev dependency.

The graph is **undirected** for connectivity (a link is a relationship, not a
flow), but every edge carries the payment direction/amount facts so the UI can
render them.

Nodes are of two kinds:

* ``customer`` — an internal bank customer (the account). Carries its CDD risk
  band, nationality, status and screening flags.
* ``counterparty`` — an external party named on a transaction. Carries the most
  common country and a ``sanctioned`` flag when a payment to it was interdicted.

Edges connect a customer to a counterparty (one per distinct pair), aggregating
the payments between them.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from typing import Protocol

# Node kinds.
CUSTOMER = "customer"
COUNTERPARTY = "counterparty"

# Counterparty node ids are namespaced so they never collide with a customer's
# uuid id.
_CP_PREFIX = "cp:"


class CustomerLike(Protocol):
    """The customer shape the graph reads (a subset of the ORM model)."""

    id: str
    ref: str
    name: str
    risk: str
    nationality: str | None
    status: str


class PaymentLike(Protocol):
    """The transaction shape the graph reads (a subset of the ORM model)."""

    ref: str
    customer_id: str | None
    counterparty_name: str | None
    counterparty_country: str | None
    amount: float
    currency: str
    ts: int


def normalize_counterparty(name: str | None) -> str | None:
    """Canonical key for a counterparty name (case/space-insensitive).

    Two payments naming ``"ACME Trading LLC"`` and ``"acme  trading llc"`` must
    land on the same node or the hidden link is missed. Returns ``None`` for a
    blank/absent name (an unnamed counterparty cannot be a shared link)."""
    if not name:
        return None
    key = " ".join(name.split()).strip().lower()
    return key or None


@dataclass
class GraphNode:
    """One vertex — a customer account or an external counterparty."""

    id: str
    kind: str  # customer | counterparty
    label: str
    # customer-only attributes (None on counterparty nodes)
    ref: str | None = None
    risk: str | None = None
    nationality: str | None = None
    status: str | None = None
    flags: list[str] = field(default_factory=list)  # pep | sanctions (customers)
    # counterparty-only attributes (None on customer nodes)
    country: str | None = None
    sanctioned: bool = False  # an interdicted payment named this counterparty
    # filled after the graph is built
    degree: int = 0


@dataclass
class GraphEdge:
    """One relationship — a customer ⇄ counterparty link, aggregating payments."""

    source: str  # node id
    target: str  # node id
    txn_count: int = 0
    total_amount: float = 0.0
    currencies: list[str] = field(default_factory=list)
    txn_refs: list[str] = field(default_factory=list)
    flagged: bool = False  # a linked payment was interdiction-flagged
    last_ts: int = 0


def _edge_key(a: str, b: str) -> tuple[str, str]:
    """Order-independent key for an undirected edge."""
    return (a, b) if a <= b else (b, a)


@dataclass
class Graph:
    """An undirected entity-relationship graph with adjacency."""

    nodes: dict[str, GraphNode] = field(default_factory=dict)
    edges: dict[tuple[str, str], GraphEdge] = field(default_factory=dict)
    adjacency: dict[str, set[str]] = field(default_factory=dict)

    def neighbors(self, node_id: str) -> set[str]:
        return self.adjacency.get(node_id, set())

    def degree(self, node_id: str) -> int:
        return len(self.adjacency.get(node_id, ()))

    def edge(self, a: str, b: str) -> GraphEdge | None:
        return self.edges.get(_edge_key(a, b))

    def customer_ids(self) -> list[str]:
        return [n.id for n in self.nodes.values() if n.kind == CUSTOMER]


def _counterparty_id(key: str) -> str:
    return f"{_CP_PREFIX}{key}"


def build_graph(
    customers: list[CustomerLike],
    payments: list[PaymentLike],
    *,
    flagged_refs: frozenset[str] | set[str] = frozenset(),
    sanctioned_keys: frozenset[str] | set[str] = frozenset(),
    customer_flags: dict[str, list[str]] | None = None,
) -> Graph:
    """Build the shared-counterparty graph from customers + their payments.

    ``flagged_refs`` are the transaction refs that carry an interdiction/monitoring
    alert (so the edge can be rendered as flagged). ``sanctioned_keys`` are the
    normalized counterparty keys a sanctions interdiction matched (so the node is
    marked ``sanctioned``). ``customer_flags`` maps a customer id to its screening
    flags (``pep``/``sanctions``). All three are optional — the topology stands on
    its own; they only enrich the rendering and the risk scoring.
    """
    customer_flags = customer_flags or {}
    graph = Graph()

    for c in customers:
        graph.nodes[c.id] = GraphNode(
            id=c.id,
            kind=CUSTOMER,
            label=c.name,
            ref=c.ref,
            risk=c.risk,
            nationality=c.nationality,
            status=c.status,
            flags=list(customer_flags.get(c.id, [])),
        )
        graph.adjacency.setdefault(c.id, set())

    known = set(graph.nodes)
    for p in payments:
        if p.customer_id is None or p.customer_id not in known:
            continue  # an unlinked payment cannot form a customer link
        key = normalize_counterparty(p.counterparty_name)
        if key is None:
            continue
        cp_id = _counterparty_id(key)
        cp = graph.nodes.get(cp_id)
        if cp is None:
            cp = GraphNode(
                id=cp_id,
                kind=COUNTERPARTY,
                label=(p.counterparty_name or "").strip(),
                country=(p.counterparty_country or None),
                sanctioned=key in sanctioned_keys,
            )
            graph.nodes[cp_id] = cp
            graph.adjacency.setdefault(cp_id, set())
        elif cp.country is None and p.counterparty_country:
            cp.country = p.counterparty_country

        # Aggregate the customer ⇄ counterparty edge.
        ek = _edge_key(p.customer_id, cp_id)
        edge = graph.edges.get(ek)
        if edge is None:
            edge = GraphEdge(source=p.customer_id, target=cp_id)
            graph.edges[ek] = edge
            graph.adjacency[p.customer_id].add(cp_id)
            graph.adjacency[cp_id].add(p.customer_id)
        edge.txn_count += 1
        edge.total_amount += float(p.amount or 0.0)
        if p.currency and p.currency not in edge.currencies:
            edge.currencies.append(p.currency)
        if p.ref and p.ref not in edge.txn_refs:
            edge.txn_refs.append(p.ref)
        if p.ref in flagged_refs:
            edge.flagged = True
        if (p.ts or 0) > edge.last_ts:
            edge.last_ts = p.ts or 0

    # Fill degrees once the topology is complete.
    for node in graph.nodes.values():
        node.degree = graph.degree(node.id)
    return graph


def connected_components(graph: Graph) -> list[set[str]]:
    """All connected components (sets of node ids), largest first."""
    seen: set[str] = set()
    components: list[set[str]] = []
    for start in graph.nodes:
        if start in seen:
            continue
        comp: set[str] = set()
        queue = deque([start])
        seen.add(start)
        while queue:
            node = queue.popleft()
            comp.add(node)
            for nb in graph.adjacency.get(node, ()):  # neighbours
                if nb not in seen:
                    seen.add(nb)
                    queue.append(nb)
        components.append(comp)
    components.sort(key=len, reverse=True)
    return components


def component_of(graph: Graph, node_id: str) -> set[str]:
    """The connected component containing ``node_id`` (just that node if isolated)."""
    if node_id not in graph.nodes:
        return set()
    comp: set[str] = set()
    queue = deque([node_id])
    comp.add(node_id)
    while queue:
        node = queue.popleft()
        for nb in graph.adjacency.get(node, ()):
            if nb not in comp:
                comp.add(nb)
                queue.append(nb)
    return comp


def ego_network(
    graph: Graph, center: str, depth: int = 2, max_nodes: int = 200
) -> tuple[set[str], bool]:
    """BFS the ``center``'s neighbourhood out to ``depth`` hops.

    Returns ``(node_ids, truncated)`` — the included node ids (always contains the
    center if it exists) and whether the ``max_nodes`` bound cut the expansion
    short (so the UI can say "showing N of the network"). A breadth-first walk so
    the closest links are kept when the bound bites."""
    if center not in graph.nodes:
        return set(), False
    included: set[str] = {center}
    frontier: deque[tuple[str, int]] = deque([(center, 0)])
    truncated = False
    while frontier:
        node, dist = frontier.popleft()
        if dist >= depth:
            continue
        for nb in sorted(graph.adjacency.get(node, ())):  # deterministic order
            if nb in included:
                continue
            if len(included) >= max_nodes:
                truncated = True
                break
            included.add(nb)
            frontier.append((nb, dist + 1))
        else:
            continue
        break
    return included, truncated


def shortest_path(graph: Graph, src: str, dst: str) -> list[str] | None:
    """Unweighted shortest path (BFS) from ``src`` to ``dst``.

    Returns the node-id path inclusive of both ends, or ``None`` when no path
    exists (different components) or an endpoint is unknown. Answers the classic
    AML question "how is account A connected to account B / to this sanctioned
    party?"."""
    if src not in graph.nodes or dst not in graph.nodes:
        return None
    if src == dst:
        return [src]
    prev: dict[str, str] = {src: src}
    queue: deque[str] = deque([src])
    while queue:
        node = queue.popleft()
        for nb in sorted(graph.adjacency.get(node, ())):
            if nb in prev:
                continue
            prev[nb] = node
            if nb == dst:
                # Reconstruct.
                path = [dst]
                while path[-1] != src:
                    path.append(prev[path[-1]])
                path.reverse()
                return path
            queue.append(nb)
    return None


def induced_edges(graph: Graph, node_ids: set[str]) -> list[GraphEdge]:
    """Every edge whose both endpoints are inside ``node_ids``."""
    return [
        e
        for (a, b), e in graph.edges.items()
        if a in node_ids and b in node_ids
    ]


@dataclass
class SharedCounterparty:
    """A counterparty linking several customers — the hidden-link evidence."""

    id: str
    name: str
    country: str | None
    customer_count: int
    sanctioned: bool


def shared_counterparties(
    graph: Graph, node_ids: set[str], min_customers: int = 2
) -> list[SharedCounterparty]:
    """Counterparty nodes inside ``node_ids`` linking ``min_customers`` customers.

    These are the funnels/fan-outs — the reason two accounts are in one network.
    Sorted by customer-count (then name) so the worst hub leads."""
    hubs: list[SharedCounterparty] = []
    for nid in node_ids:
        node = graph.nodes.get(nid)
        if node is None or node.kind != COUNTERPARTY:
            continue
        cust_neighbors = [
            nb
            for nb in graph.adjacency.get(nid, ())
            if nb in node_ids and graph.nodes[nb].kind == CUSTOMER
        ]
        if len(cust_neighbors) >= min_customers:
            hubs.append(
                SharedCounterparty(
                    id=node.id,
                    name=node.label,
                    country=node.country,
                    customer_count=len(cust_neighbors),
                    sanctioned=node.sanctioned,
                )
            )
    hubs.sort(key=lambda h: (-h.customer_count, h.name.lower()))
    return hubs


@dataclass
class NetworkScore:
    """A connected component's risk assessment + the reasons behind it."""

    risk: str  # high | medium | low
    reasons: list[str] = field(default_factory=list)


# Customer risk bands that pull a network up.
_HIGH_BANDS = {"high"}
_MEDIUM_BANDS = {"medium"}


def score_network(
    graph: Graph, node_ids: set[str], *, funnel_min: int = 3
) -> NetworkScore:
    """Assess a network's risk from its members + shared structure.

    Deterministic, transparent banding (no opaque score):

    * **high** — a sanctioned counterparty, a high-risk customer, a flagged
      link, or a *funnel* (a counterparty shared by ``funnel_min`` customers).
    * **medium** — a PEP/sanctions-flagged or medium-risk customer, or any
      shared counterparty (≥2 customers, below the funnel threshold).
    * **low** — none of the above.
    """
    reasons: list[str] = []
    band = "low"

    hubs = shared_counterparties(graph, node_ids, min_customers=2)
    funnels = [h for h in hubs if h.customer_count >= funnel_min]
    sanctioned_hubs = [h for h in hubs if h.sanctioned]

    customers = [graph.nodes[n] for n in node_ids if graph.nodes[n].kind == CUSTOMER]
    high_customers = [c for c in customers if (c.risk or "") in _HIGH_BANDS]
    flag_customers = [
        c for c in customers if {"pep", "sanctions"} & set(c.flags or [])
    ]
    medium_customers = [c for c in customers if (c.risk or "") in _MEDIUM_BANDS]
    flagged_edges = [e for e in induced_edges(graph, node_ids) if e.flagged]

    if sanctioned_hubs:
        band = "high"
        reasons.append(
            f"{len(sanctioned_hubs)} sanctioned counterparty link(s) in the network"
        )
    if high_customers:
        band = "high"
        reasons.append(f"{len(high_customers)} high-risk customer(s) in the network")
    if funnels:
        band = "high"
        top = funnels[0]
        reasons.append(
            f"funnel: {top.name} shared by {top.customer_count} customers"
        )
    if flagged_edges:
        band = "high"
        reasons.append(f"{len(flagged_edges)} flagged payment link(s)")

    if band != "high":
        if flag_customers:
            band = "medium"
            reasons.append(
                f"{len(flag_customers)} PEP/sanctions-flagged customer(s)"
            )
        if medium_customers:
            band = "medium"
            reasons.append(f"{len(medium_customers)} medium-risk customer(s)")
        if hubs:
            band = "medium"
            reasons.append(
                f"{len(hubs)} shared counterparty link(s) connect the accounts"
            )

    return NetworkScore(risk=band, reasons=reasons)


@dataclass
class Funnel:
    """A counterparty shared by ``min_customers`` or more distinct customers.

    The detection that powers the ``shared_counterparty_network`` monitoring
    alert — a previously-hidden link between accounts that just became visible."""

    counterparty_id: str
    counterparty_name: str
    country: str | None
    customer_ids: list[str]
    sanctioned: bool


def detect_funnels(graph: Graph, min_customers: int = 3) -> list[Funnel]:
    """Every counterparty linking ``min_customers`` or more distinct customers.

    The cross-account signal: many accounts pushing to (or pulling from) one
    party is a classic funnel/mule fan-out. Sorted by customer-count desc."""
    funnels: list[Funnel] = []
    for node in graph.nodes.values():
        if node.kind != COUNTERPARTY:
            continue
        cust_neighbors = sorted(
            nb
            for nb in graph.adjacency.get(node.id, ())
            if graph.nodes[nb].kind == CUSTOMER
        )
        if len(cust_neighbors) >= min_customers:
            funnels.append(
                Funnel(
                    counterparty_id=node.id,
                    counterparty_name=node.label,
                    country=node.country,
                    customer_ids=cust_neighbors,
                    sanctioned=node.sanctioned,
                )
            )
    funnels.sort(key=lambda f: (-len(f.customer_ids), f.counterparty_name.lower()))
    return funnels
