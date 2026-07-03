"""Unified global search (ADR 0009).

GET /search?q= does a case-insensitive contains-match across all six entity
types and returns fixed-order groups with true totals. yente is mocked (no
network); rows are created through the public API like a client would.
"""

import httpx

from app.main import app

GROUP_ORDER = ["customer", "case", "alert", "watchlist", "transaction", "screening"]

# A high-scoring sanctions hit so onboarding leaves the customer pending + alert.
HIT = [
    {
        "id": "Q7747",
        "caption": "Vladimir Putin",
        "schema": "Person",
        "score": 0.95,
        "match": True,
        "datasets": ["default"],
        "properties": {"topics": ["sanction"]},
    }
]


def _mock_yente(results):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": results}}})

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _seed_putin_everywhere(client, auth_as):
    """One 'putin' record of every type, created through the public API."""
    _mock_yente(HIT)
    # Customer (pending) + onboarding alert + screening run, in one call.
    customer = client.post("/customers", json={"name": "Vladimir Putin"}).json()
    # Case from a screening hit.
    case = client.post(
        "/cases",
        json={
            "entityId": "Q7747",
            "entityCaption": "Vladimir Putin",
            "entitySchema": "Person",
            "score": 0.95,
            "datasets": ["default"],
            "topics": ["sanction"],
            "subjectQuery": {"name": "Vladimir Putin"},
        },
    ).json()
    # Transaction whose counterparty name matches the search term. The
    # counterparty screen (issue #295) runs on ingest, so drop the yente hit
    # first — otherwise this seed would also raise a payment-party interdiction
    # alert (covered by test_interdiction), inflating the alert group here. This
    # test exercises search, not interdiction: one record of each type.
    _mock_yente([])
    client.post(
        "/transactions",
        json=[
            {
                "ref": "TX-PUTIN-1",
                "customerId": customer["ref"],
                "amount": 9000,
                "currency": "USD",
                "channel": "cash",
                "counterpartyName": "Vladimir Putin",
            }
        ],
    )
    _mock_yente(HIT)  # restore the hit mock for the remaining seed steps
    # Watchlist entry (manager-only mutation).
    auth_as("manager1", ("manager_l2",))
    client.post(
        "/watchlist",
        json={"name": "Vladimir Putin", "schema": "Person", "topics": ["sanction"]},
    )
    auth_as()  # back to the default analyst
    return customer, case


def _groups_by_type(body: dict) -> dict:
    return {g["type"]: g for g in body["groups"]}


def test_search_finds_every_entity_type(client, auth_as):
    customer, case = _seed_putin_everywhere(client, auth_as)

    r = client.get("/search", params={"q": "putin"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["query"] == "putin"
    # All six groups come back, in fixed order, even when empty.
    assert [g["type"] for g in body["groups"]] == GROUP_ORDER

    g = _groups_by_type(body)
    cust = g["customer"]["hits"][0]
    assert (cust["id"], cust["ref"]) == (customer["id"], customer["ref"])
    assert cust["title"] == "Vladimir Putin"
    assert cust["status"] == "pending"
    assert cust["risk"] == "high"

    ca = g["case"]["hits"][0]
    assert ca["id"] == case["id"]
    assert ca["ref"].startswith("CASE-")
    assert ca["status"] == "open"

    al = g["alert"]["hits"][0]
    assert al["ref"].startswith("ALRT-")
    assert al["typology"] == "sanctions"
    assert al["severity"] == "critical"

    wl = g["watchlist"]["hits"][0]
    assert wl["title"] == "Vladimir Putin"
    assert wl["status"] == "active"

    tx = g["transaction"]["hits"][0]
    assert tx["title"] == "Vladimir Putin"
    assert tx["amount"] == 9000
    assert tx["currency"] == "USD"
    assert tx["channel"] == "cash"

    sc = g["screening"]["hits"][0]
    assert sc["title"] == "Vladimir Putin"
    assert sc["risk"] == "high"
    assert sc["total"] == 1

    for grp in body["groups"]:
        assert grp["total"] == len(grp["hits"]) == 1, grp["type"]


def test_search_is_case_insensitive_and_matches_refs(client, auth_as):
    customer, _case = _seed_putin_everywhere(client, auth_as)

    r = client.get("/search", params={"q": "PUTIN"})
    assert _groups_by_type(r.json())["customer"]["total"] == 1

    # Refs are first-class search keys (how analysts quote records).
    r = client.get("/search", params={"q": customer["ref"]})
    assert _groups_by_type(r.json())["customer"]["total"] == 1
    r = client.get("/search", params={"q": "ALRT-"})
    assert _groups_by_type(r.json())["alert"]["total"] == 1


def test_search_caps_hits_but_reports_true_total(client, auth_as):
    _mock_yente([])
    batch = [
        {"ref": f"TX-ACME-{i}", "amount": 100 + i, "counterpartyName": f"Acme Corp {i}"}
        for i in range(7)
    ]
    client.post("/transactions", json=batch)

    r = client.get("/search", params={"q": "acme", "limit": 2})
    grp = _groups_by_type(r.json())["transaction"]
    assert grp["total"] == 7
    assert len(grp["hits"]) == 2


def test_search_matches_identifier_columns(client, auth_as):
    """Bank-grade identifiers (PR #89) are first-class search keys."""
    _mock_yente([])
    client.post("/customers", json={"name": "Plain Jane", "idNumber": "19800101123"})
    auth_as("manager1", ("manager_l2",))
    client.post(
        "/watchlist",
        json={"name": "Doc Holder", "schema": "Person", "passportNumber": "A7700321"},
    )
    auth_as()

    g = _groups_by_type(client.get("/search", params={"q": "19800101123"}).json())
    assert g["customer"]["total"] == 1
    assert g["customer"]["hits"][0]["title"] == "Plain Jane"

    g = _groups_by_type(client.get("/search", params={"q": "a7700321"}).json())
    assert g["watchlist"]["total"] == 1
    assert g["watchlist"]["hits"][0]["title"] == "Doc Holder"


def test_search_includes_inactive_watchlist_entries(client, auth_as):
    auth_as("manager1", ("manager_l2",))
    entry = client.post(
        "/watchlist", json={"name": "Dormant Front Co", "schema": "Company"}
    ).json()
    client.post(f"/watchlist/{entry['id']}/deactivate")
    auth_as()

    grp = _groups_by_type(client.get("/search", params={"q": "dormant front"}).json())
    assert grp["watchlist"]["total"] == 1
    assert grp["watchlist"]["hits"][0]["status"] == "inactive"


def test_search_empty_and_validation(client, auth_as):
    r = client.get("/search", params={"q": "zz-no-such-record"})
    assert r.status_code == 200
    assert all(g["total"] == 0 and g["hits"] == [] for g in r.json()["groups"])

    # Under two characters is a contract violation, not an empty result.
    assert client.get("/search", params={"q": "x"}).status_code == 422
    assert client.get("/search").status_code == 422


# --- route: business-role floor (#333) ---------------------------------------
# /search returns customer/case/alert/transaction data, so it must require a
# known business role like every other data route — not bare authentication.
# The ingest service account can POST feeds but must never enumerate records.


def test_search_requires_auth(client):
    assert client.get("/search", params={"q": "putin"}).status_code == 401


def test_search_open_to_known_business_roles(client, auth_as):
    for username, roles in (
        ("analyst1", ("analyst_l1",)),
        ("manager1", ("manager_l2",)),
        ("auditor1", ("auditor",)),
        ("admin1", ("admin",)),
    ):
        auth_as(username, roles)
        assert client.get("/search", params={"q": "putin"}).status_code == 200, username


def test_search_rejects_ingest_service_account(client, auth_as):
    auth_as("feed", ("ingest",))
    assert client.get("/search", params={"q": "putin"}).status_code == 403
