"""Pure graph-engine tests (Module C, issue #315) — no DB, no I/O.

Mirrors the structure of test_monitoring/test_risk_rating: builds the shared-
counterparty graph from plain stand-in rows and asserts the algorithms
(connected components, ego network, shortest path, funnel detection, scoring).
"""

from dataclasses import dataclass

from app import graph as g


@dataclass
class Cust:
    id: str
    ref: str
    name: str
    risk: str = "low"
    nationality: str | None = None
    status: str = "active"


@dataclass
class Pay:
    ref: str
    customer_id: str | None
    counterparty_name: str | None
    amount: float = 100.0
    currency: str = "USD"
    counterparty_country: str | None = None
    ts: int = 0


def test_normalize_counterparty_folds_case_and_space():
    assert g.normalize_counterparty("ACME  Trading LLC") == "acme trading llc"
    assert g.normalize_counterparty("acme trading llc") == "acme trading llc"
    assert g.normalize_counterparty("   ") is None
    assert g.normalize_counterparty(None) is None


def test_build_links_two_customers_through_shared_counterparty():
    """The whole point: two customers paying one counterparty are linked even
    though they never transact with each other."""
    customers = [Cust("c1", "CUST-1", "Alice"), Cust("c2", "CUST-2", "Bob")]
    payments = [
        Pay("t1", "c1", "Nexus Holdings"),
        Pay("t2", "c2", "Nexus Holdings"),
    ]
    graph = g.build_graph(customers, payments)
    # 2 customers + 1 counterparty node.
    assert len(graph.nodes) == 3
    cp_id = g._counterparty_id("nexus holdings")
    assert graph.nodes[cp_id].kind == g.COUNTERPARTY
    # The counterparty links both customers.
    assert graph.adjacency[cp_id] == {"c1", "c2"}
    # …so the two accounts are in ONE connected component.
    comps = g.connected_components(graph)
    assert len(comps) == 1
    assert comps[0] == {"c1", "c2", cp_id}


def test_case_insensitive_counterparty_merges_to_one_node():
    customers = [Cust("c1", "CUST-1", "Alice"), Cust("c2", "CUST-2", "Bob")]
    payments = [Pay("t1", "c1", "ACME LLC"), Pay("t2", "c2", "acme  llc")]
    graph = g.build_graph(customers, payments)
    assert len(graph.nodes) == 3  # merged, not two counterparty nodes


def test_edge_aggregates_payments():
    customers = [Cust("c1", "CUST-1", "Alice")]
    payments = [
        Pay("t1", "c1", "Shop", amount=10, currency="USD"),
        Pay("t2", "c1", "Shop", amount=5, currency="EUR"),
    ]
    graph = g.build_graph(customers, payments)
    cp = g._counterparty_id("shop")
    edge = graph.edge("c1", cp)
    assert edge is not None
    assert edge.txn_count == 2
    assert edge.total_amount == 15
    assert set(edge.currencies) == {"USD", "EUR"}
    assert set(edge.txn_refs) == {"t1", "t2"}


def test_unlinked_payment_forms_no_node():
    customers = [Cust("c1", "CUST-1", "Alice")]
    # customer_id None, or a name-less counterparty → no edge/node.
    payments = [Pay("t1", None, "Ghost"), Pay("t2", "c1", None)]
    graph = g.build_graph(customers, payments)
    assert len(graph.nodes) == 1  # just the customer, isolated
    assert graph.degree("c1") == 0


def test_detect_funnels_threshold():
    customers = [Cust(f"c{i}", f"CUST-{i}", f"Cust {i}") for i in range(4)]
    payments = [Pay(f"t{i}", f"c{i}", "Funnel Co") for i in range(3)]  # 3 share it
    payments.append(Pay("t9", "c3", "Lonely Co"))  # c3 has its own party
    graph = g.build_graph(customers, payments)
    funnels = g.detect_funnels(graph, min_customers=3)
    assert len(funnels) == 1
    f = funnels[0]
    assert f.counterparty_name == "Funnel Co"
    assert sorted(f.customer_ids) == ["c0", "c1", "c2"]
    # Below-threshold (2 customers) does NOT register as a funnel.
    assert g.detect_funnels(graph, min_customers=4) == []


def test_shortest_path_between_two_customers():
    customers = [Cust("c1", "CUST-1", "Alice"), Cust("c2", "CUST-2", "Bob")]
    payments = [Pay("t1", "c1", "Bridge"), Pay("t2", "c2", "Bridge")]
    graph = g.build_graph(customers, payments)
    cp = g._counterparty_id("bridge")
    path = g.shortest_path(graph, "c1", "c2")
    assert path == ["c1", cp, "c2"]  # via the shared counterparty


def test_shortest_path_none_across_components():
    customers = [Cust("c1", "CUST-1", "Alice"), Cust("c2", "CUST-2", "Bob")]
    payments = [Pay("t1", "c1", "A"), Pay("t2", "c2", "B")]  # disjoint parties
    graph = g.build_graph(customers, payments)
    assert g.shortest_path(graph, "c1", "c2") is None
    assert g.shortest_path(graph, "c1", "c1") == ["c1"]
    assert g.shortest_path(graph, "c1", "nope") is None


def test_ego_network_bounded_by_depth():
    # c1 — cpA — c2 — cpB — c3  (a chain through shared counterparties)
    customers = [Cust(f"c{i}", f"CUST-{i}", f"C{i}") for i in range(1, 4)]
    payments = [
        Pay("t1", "c1", "A"),
        Pay("t2", "c2", "A"),
        Pay("t3", "c2", "B"),
        Pay("t4", "c3", "B"),
    ]
    graph = g.build_graph(customers, payments)
    # depth 1 from c1: just c1 + cpA.
    ids, trunc = g.ego_network(graph, "c1", depth=1)
    assert ids == {"c1", g._counterparty_id("a")}
    assert trunc is False
    # depth 2 reaches c2.
    ids2, _ = g.ego_network(graph, "c1", depth=2)
    assert "c2" in ids2
    # depth 4 reaches the whole chain.
    ids4, _ = g.ego_network(graph, "c1", depth=4)
    assert "c3" in ids4


def test_ego_network_truncates_at_max_nodes():
    customers = [Cust("c1", "CUST-1", "Hub")]
    payments = [Pay(f"t{i}", "c1", f"CP{i}") for i in range(10)]
    graph = g.build_graph(customers, payments)
    ids, trunc = g.ego_network(graph, "c1", depth=1, max_nodes=4)
    assert trunc is True
    assert len(ids) == 4  # center + 3 of the 10 counterparties


def test_score_network_high_on_funnel():
    customers = [Cust(f"c{i}", f"CUST-{i}", f"C{i}") for i in range(3)]
    payments = [Pay(f"t{i}", f"c{i}", "Funnel") for i in range(3)]
    graph = g.build_graph(customers, payments)
    comp = g.component_of(graph, "c0")
    score = g.score_network(graph, comp, funnel_min=3)
    assert score.risk == "high"
    assert any("funnel" in r.lower() for r in score.reasons)


def test_score_network_high_on_high_risk_customer():
    customers = [
        Cust("c1", "CUST-1", "Risky", risk="high"),
        Cust("c2", "CUST-2", "Clean", risk="low"),
    ]
    payments = [Pay("t1", "c1", "Shared"), Pay("t2", "c2", "Shared")]
    graph = g.build_graph(customers, payments)
    comp = g.component_of(graph, "c1")
    assert g.score_network(graph, comp, funnel_min=3).risk == "high"


def test_score_network_medium_on_shared_clean_pair():
    customers = [Cust("c1", "CUST-1", "A"), Cust("c2", "CUST-2", "B")]
    payments = [Pay("t1", "c1", "Shared"), Pay("t2", "c2", "Shared")]
    graph = g.build_graph(customers, payments)
    comp = g.component_of(graph, "c1")
    # Two clean customers sharing one party → medium (a link, no risk signal).
    assert g.score_network(graph, comp, funnel_min=3).risk == "medium"


def test_sanctioned_counterparty_marks_node_and_scores_high():
    customers = [Cust("c1", "CUST-1", "A"), Cust("c2", "CUST-2", "B")]
    payments = [Pay("t1", "c1", "Bad Co"), Pay("t2", "c2", "Bad Co")]
    graph = g.build_graph(customers, payments, sanctioned_keys={"bad co"})
    cp = graph.nodes[g._counterparty_id("bad co")]
    assert cp.sanctioned is True
    comp = g.component_of(graph, "c1")
    assert g.score_network(graph, comp, funnel_min=3).risk == "high"


def test_flagged_refs_mark_edge():
    customers = [Cust("c1", "CUST-1", "A")]
    payments = [Pay("t1", "c1", "Shop")]
    graph = g.build_graph(customers, payments, flagged_refs={"t1"})
    edge = graph.edge("c1", g._counterparty_id("shop"))
    assert edge is not None and edge.flagged is True


def test_customer_flags_attached():
    customers = [Cust("c1", "CUST-1", "Pep Person")]
    payments = [Pay("t1", "c1", "Shop")]
    graph = g.build_graph(customers, payments, customer_flags={"c1": ["pep"]})
    assert graph.nodes["c1"].flags == ["pep"]
