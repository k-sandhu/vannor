"""Graph / network link-analysis API + ingest funnel alert (issue #315, ADR 0016).

Onboards customers (mock yente), ingests payments that link them through a shared
counterparty, then asserts:
  * a ``shared_counterparty_network`` alert is raised when a counterparty crosses
    the funnel threshold, de-duped + grown (not duplicated) as it widens;
  * ``GET /network/overview`` counts entities/links/networks/funnels and ranks
    the networks;
  * ``GET /network/customers/{id}`` returns a customer's ego network (+ 404);
  * ``GET /network/path`` finds the shortest connection (+ not-found);
  * ``GET /network/{id}`` returns a network by its stable id;
  * the surface is role-floored (ingest service account → 403).
"""

import httpx

from app.main import app


def _mock_yente_empty():
    """Point the shared client at a stub yente returning no hits (clean screen).

    Covers both onboarding screens and counterparty interdiction screening, so an
    ingest with named counterparties raises no interdiction alert to interfere."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, json={"responses": {"q1": {"status": 200, "results": []}}}
        )

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _onboard(client, name) -> str:
    _mock_yente_empty()
    return client.post("/customers", json={"name": name}).json()["id"]


def _ingest(client, txns):
    _mock_yente_empty()  # clean counterparty screen — no interdiction noise
    return client.post("/transactions", json=txns).json()


def _pay(ref, customer_id, counterparty, **kw):
    return {"ref": ref, "customerId": customer_id, "amount": 100.0, "counterpartyName": counterparty, **kw}


def test_funnel_crossing_threshold_raises_network_alert(client, auth_as):
    """Three customers paying one counterparty trip the shared-counterparty alert.

    Two is below the default funnel threshold (3) → no alert; the third crossing
    it → exactly one ``shared_counterparty_network`` alert, network-level
    (``customerId`` null) with the member refs in its detail."""
    c1, c2, c3 = (_onboard(client, n) for n in ("Alice", "Bob", "Carol"))

    # First batch: only two accounts share Nexus → below threshold, no alert.
    res = _ingest(
        client,
        [_pay("N-1", c1, "Nexus Holdings"), _pay("N-2", c2, "Nexus Holdings")],
    )
    assert res["networkAlerts"] == 0

    # Third account joins the funnel → crosses the threshold → one alert.
    res = _ingest(client, [_pay("N-3", c3, "Nexus Holdings")])
    assert res["networkAlerts"] == 1

    alerts = client.get("/alerts?typology=shared_counterparty_network").json()
    assert len(alerts) == 1
    a = alerts[0]
    assert a["source"] == "monitoring"
    assert a["customerId"] is None  # network-level, not one account
    assert a["subjectName"] == "Nexus Holdings"
    assert a["detail"]["customerCount"] == 3
    assert set(a["detail"]["customerRefs"]) == {
        client.get(f"/customers/{c}").json()["ref"] for c in (c1, c2, c3)
    }


def test_funnel_alert_grows_not_duplicates(client, auth_as):
    """A widening funnel grows the open alert rather than raising a second one."""
    ids = [_onboard(client, n) for n in ("A", "B", "C", "D")]
    _ingest(client, [_pay(f"F-{i}", cid, "Hub Co") for i, cid in enumerate(ids[:3])])
    first = client.get("/alerts?typology=shared_counterparty_network").json()
    assert len(first) == 1
    assert first[0]["detail"]["customerCount"] == 3

    # A fourth account joins — the same open alert widens to 4, still one alert.
    res = _ingest(client, [_pay("F-9", ids[3], "Hub Co")])
    assert res["networkAlerts"] == 0  # grown, not newly created
    after = client.get("/alerts?typology=shared_counterparty_network").json()
    assert len(after) == 1
    assert after[0]["detail"]["customerCount"] == 4


def test_overview_counts_and_networks(client, auth_as):
    c1, c2, c3 = (_onboard(client, n) for n in ("Alice", "Bob", "Carol"))
    _ingest(
        client,
        [
            _pay("N-1", c1, "Nexus Holdings"),
            _pay("N-2", c2, "Nexus Holdings"),
            _pay("N-3", c3, "Nexus Holdings"),
        ],
    )
    ov = client.get("/network/overview").json()
    assert ov["customerCount"] == 3
    assert ov["counterpartyCount"] == 1
    assert ov["linkCount"] == 3
    assert ov["networkCount"] == 1
    assert ov["funnelCount"] == 1
    assert len(ov["networks"]) == 1
    net = ov["networks"][0]
    assert net["risk"] == "high"  # a funnel scores high
    assert net["customerCount"] == 3
    assert net["sharedCounterparties"][0]["name"] == "Nexus Holdings"
    assert net["sharedCounterparties"][0]["customerCount"] == 3


def test_customer_ego_network(client, auth_as):
    c1, c2 = (_onboard(client, n) for n in ("Alice", "Bob"))
    _ingest(client, [_pay("S-1", c1, "Shared Co"), _pay("S-2", c2, "Shared Co")])
    g = client.get(f"/network/customers/{c1}").json()
    assert g["center"] == c1
    kinds = {n["id"]: n["kind"] for n in g["nodes"]}
    assert kinds[c1] == "customer"
    cp_node = next(n for n in g["nodes"] if n["kind"] == "counterparty")
    assert cp_node["label"] == "Shared Co"
    # The whole-network summary covers both linked accounts.
    assert g["summary"]["customerCount"] == 2


def test_customer_network_single_node_when_unlinked(client, auth_as):
    """A known customer with no transactions returns a friendly single-node graph
    ("no links found"), not an error; only an unknown id is a 404."""
    cid = _onboard(client, "Lonely")  # onboarded but no transactions
    g = client.get(f"/network/customers/{cid}").json()
    assert [n["id"] for n in g["nodes"]] == [cid]
    assert g["edges"] == []
    assert g["summary"]["customerCount"] == 1
    assert client.get("/network/customers/nope").status_code == 404


def test_path_between_two_customers(client, auth_as):
    c1, c2 = (_onboard(client, n) for n in ("Alice", "Bob"))
    _ingest(client, [_pay("B-1", c1, "Bridge"), _pay("B-2", c2, "Bridge")])
    body = client.get(f"/network/path?from={c1}&to={c2}").json()
    assert body["found"] is True
    assert body["hops"] == 2  # c1 — cp — c2
    assert [n["id"] for n in body["nodes"]] == [c1, "cp:bridge", c2]


def test_path_not_found_across_components(client, auth_as):
    c1, c2 = (_onboard(client, n) for n in ("Alice", "Bob"))
    _ingest(client, [_pay("A-1", c1, "PartyA"), _pay("B-1", c2, "PartyB")])
    body = client.get(f"/network/path?from={c1}&to={c2}").json()
    assert body["found"] is False
    assert body["nodes"] == []


def test_network_by_id(client, auth_as):
    c1, c2 = (_onboard(client, n) for n in ("Alice", "Bob"))
    _ingest(client, [_pay("S-1", c1, "Shared"), _pay("S-2", c2, "Shared")])
    ov = client.get("/network/overview").json()
    net_id = ov["networks"][0]["id"]
    detail = client.get(f"/network/{net_id}").json()
    assert detail["summary"]["id"] == net_id
    assert {n["id"] for n in detail["nodes"]} == {c1, c2, "cp:shared"}
    assert client.get("/network/net:does-not-exist").status_code == 404


def test_network_routes_role_floored(client, auth_as):
    auth_as("feed", ("ingest",))
    assert client.get("/network/overview").status_code == 403
    assert client.get("/network/customers/x").status_code == 403
    assert client.get("/network/path?from=a&to=b").status_code == 403


def test_analyst_can_explore(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    assert client.get("/network/overview").status_code == 200


# --- review remediations (PR #316 senior review) -----------------------------


def test_network_alert_evidence_excludes_unrelated_payments(client, auth_as):
    """Review P1: a funnel alert's ``txnRefs`` are only the payments to the shared
    counterparty — a member's unrelated payment to another vendor must not leak
    into the evidence, on both the create and the grow path."""
    c1, c2, c3, c4 = (_onboard(client, n) for n in ("A", "B", "C", "D"))
    # Each of the first three pays the shared hub AND an unrelated, distinct vendor
    # (each vendor has a single customer → not itself a funnel).
    _ingest(
        client,
        [
            _pay("H-1", c1, "Hub Co"), _pay("U-1", c1, "Vendor One"),
            _pay("H-2", c2, "Hub Co"), _pay("U-2", c2, "Vendor Two"),
            _pay("H-3", c3, "Hub Co"), _pay("U-3", c3, "Vendor Three"),
        ],
    )
    a = client.get("/alerts?typology=shared_counterparty_network").json()[0]
    assert set(a["detail"]["txnRefs"]) == {"H-1", "H-2", "H-3"}  # no U-* unrelated refs

    # Grow path: a 4th member joins the hub and also has an unrelated payment.
    _ingest(client, [_pay("H-4", c4, "Hub Co"), _pay("U-4", c4, "Vendor Four")])
    a2 = client.get("/alerts?typology=shared_counterparty_network").json()[0]
    assert a2["detail"]["customerCount"] == 4
    assert set(a2["detail"]["txnRefs"]) == {"H-1", "H-2", "H-3", "H-4"}  # still no U-*


def test_released_interdiction_not_marked_sanctioned_in_graph(client, auth_as):
    """Review P2: a released (false-positive) interdiction must not keep painting
    its counterparty sanctioned in the graph — the maker-checker adjudication is
    preserved."""
    c1 = _onboard(client, "Alice")

    # Ingest a payment whose counterparty screens to a sanctions hit → interdiction.
    def hit(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"responses": {"q1": {"status": 200, "results": [{
                "id": "ofac-x", "caption": "Sanctioned Hub", "schema": "Company",
                "score": 0.95, "match": True, "datasets": ["sanctions"],
                "properties": {"topics": ["sanction"]},
            }]}}},
        )

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(hit))
    client.post("/transactions", json=[_pay("P-1", c1, "Sanctioned Hub")])
    inter = client.get("/alerts?typology=sanctions_counterparty").json()
    assert len(inter) == 1

    # Before adjudication the graph marks the counterparty sanctioned.
    g = client.get(f"/network/customers/{c1}").json()
    cp = next(n for n in g["nodes"] if n["kind"] == "counterparty")
    assert cp["sanctioned"] is True

    # A manager holds then releases it as a false positive.
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    aid = inter[0]["id"]
    assert client.post(f"/alerts/{aid}/hold").status_code == 200
    assert (
        client.post(f"/alerts/{aid}/release", json={"rationale": "false positive — name collision"}).status_code
        == 200
    )
    auth_as("analyst1", ("analyst_l1",))

    # The graph must no longer paint the released counterparty sanctioned.
    g2 = client.get(f"/network/customers/{c1}").json()
    cp2 = next(n for n in g2["nodes"] if n["kind"] == "counterparty")
    assert cp2["sanctioned"] is False


def test_network_alert_dedup_is_case_insensitive(client, auth_as):
    """Review P2: a widened funnel whose latest payment spells the counterparty
    differently (case/whitespace) grows the existing alert, not a duplicate — the
    dedup keys on the normalized counterparty key the topology uses."""
    c1, c2, c3, c4 = (_onboard(client, n) for n in ("A", "B", "C", "D"))
    _ingest(
        client,
        [_pay("X-1", c1, "ACME LLC"), _pay("X-2", c2, "ACME LLC"), _pay("X-3", c3, "ACME LLC")],
    )
    assert len(client.get("/alerts?typology=shared_counterparty_network").json()) == 1

    # 4th account names the SAME counterparty with different case/spacing.
    res = _ingest(client, [_pay("X-4", c4, "acme  llc")])
    assert res["networkAlerts"] == 0  # grew the existing alert, no duplicate
    alerts = client.get("/alerts?typology=shared_counterparty_network").json()
    assert len(alerts) == 1
    assert alerts[0]["detail"]["customerCount"] == 4
