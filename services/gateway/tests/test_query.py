"""Cross-entity structured query — POST /query (issue #301).

The point of the slice: a single predicate that JOINs a payment to its OWNING
customer so the canonical AML cut ("cash + high amount + a high-risk customer")
is expressible. These tests onboard customers (which sets risk/nationality via
the rating engine), ingest payments linked to them, then assert the join filters
by BOTH a transaction predicate AND a customer predicate, that paging + the true
total work, that an empty predicate returns a bounded page, and that the route is
role-gated.
"""

import httpx

from app.main import app


def _mock_yente(results):
    """Point the shared client at a stub yente returning ``results``."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, json={"responses": {"q1": {"status": 200, "results": results}}}
        )

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _onboard_clean(client, name, nationality=None) -> str:
    """Onboard a clean (no-hit) customer; risk is the engine's geography band.

    No nationality → ``low``; a high-risk-country nationality (e.g. IR) → at
    least ``medium`` (geography factor). Auto-activates (clean → active)."""
    _mock_yente([])
    body = {"name": name}
    if nationality:
        body["nationality"] = nationality
    return client.post("/customers", json=body).json()["id"]


def _onboard_high_risk(client, name) -> str:
    """Onboard a customer that screens to a strong sanctions hit → risk=high.

    A ``sanction`` topic on a high-confidence match clears the high band in the
    rating engine (audit R1), giving a deterministic ``risk=high`` customer."""
    _mock_yente(
        [
            {
                "id": "ofac-1",
                "caption": name,
                "schema": "Person",
                "score": 0.97,
                "match": True,
                "datasets": ["sanctions"],
                "properties": {"topics": ["sanction"]},
            }
        ]
    )
    return client.post("/customers", json={"name": name}).json()["id"]


def _onboard_pep(client, name, nationality=None) -> str:
    """Onboard a customer that screens to a strong PEP hit (no sanctions topic).

    A ``role.pep`` topic on a high-confidence match makes the rating engine emit
    a PEP FLAG factor (``risk_factors`` key ``pep``) and a ``PEP match``
    risk-reason. The PEP weight (40) lands the band at *medium*, NOT high — so
    this customer is the canonical "PEP but not high" case that ``customerRisk``
    cannot express."""
    _mock_yente(
        [
            {
                "id": "pep-1",
                "caption": name,
                "schema": "Person",
                "score": 0.96,
                "match": True,
                "datasets": ["peps"],
                "properties": {"topics": ["role.pep"]},
            }
        ]
    )
    body = {"name": name}
    if nationality:
        body["nationality"] = nationality
    return client.post("/customers", json=body).json()["id"]


def _ingest(client, txns):
    # No yente client needed for plain ingest of customer-linked txns (no
    # counterparty interdiction screening is exercised here).
    return client.post("/transactions", json=txns).json()


def test_join_filters_by_both_txn_and_customer_predicate(client, auth_as):
    """The canonical cut: cash + high amount + a high-risk customer.

    Three payments straddle the predicate; only the one that satisfies BOTH the
    transaction predicate (cash, amount >= 10k) AND the customer predicate
    (risk=high) comes back."""
    high = _onboard_high_risk(client, "Vlad Sanctioned")
    clean = _onboard_clean(client, "Acme Clean Co")

    _ingest(
        client,
        [
            # matches both: cash, 25k, high-risk customer
            {"ref": "M-1", "customerId": high, "amount": 25_000.0, "channel": "cash"},
            # right customer, wrong channel (wire) — excluded by txn predicate
            {"ref": "X-CH", "customerId": high, "amount": 25_000.0, "channel": "wire"},
            # right txn shape (cash, 25k) but a low-risk customer — excluded by
            # the customer predicate (the whole reason the join exists)
            {"ref": "X-CUST", "customerId": clean, "amount": 25_000.0, "channel": "cash"},
            # right customer + channel but below the amount floor
            {"ref": "X-AMT", "customerId": high, "amount": 500.0, "channel": "cash"},
        ],
    )

    res = client.post(
        "/query",
        json={
            "amountOp": "gte",
            "amount": 10_000,
            "channel": "cash",
            "customerRisk": ["high"],
        },
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["total"] == 1
    assert [r["ref"] for r in body["rows"]] == ["M-1"]
    row = body["rows"][0]
    # The row carries the JOINED customer summary — the risk the txn never has.
    assert row["customerRisk"] == "high"
    assert row["customerName"] == "Vlad Sanctioned"
    assert row["customerId"] == high


def test_customer_nationality_predicate_joins(client, auth_as):
    """A customer-only predicate (nationality IN {set}) still filters payments."""
    ir = _onboard_clean(client, "Tehran Trading", nationality="IR")
    us = _onboard_clean(client, "Yankee LLC", nationality="US")
    _ingest(
        client,
        [
            {"ref": "IR-1", "customerId": ir, "amount": 100.0},
            {"ref": "US-1", "customerId": us, "amount": 100.0},
        ],
    )
    body = client.post("/query", json={"customerNationalities": ["ir"]}).json()
    assert body["total"] == 1
    assert body["rows"][0]["ref"] == "IR-1"
    assert body["rows"][0]["customerNationality"] == "IR"


def test_pep_predicate_is_not_the_risk_band(client, auth_as):
    """``customerPep=true`` matches a PEP customer; a high-but-not-PEP one does not.

    This is the whole point of the flag (review P1): a sanctions hit rates *high*
    but is NOT a PEP, while a PEP rates *medium*. Filtering ``customerRisk=high``
    would return the sanctioned customer and MISS the PEP — the opposite of the
    intended cut. The dedicated flag filters on the persisted PEP factor, so only
    the PEP customer comes back, and the true total reflects it."""
    pep = _onboard_pep(client, "Pepe Politician")
    high_not_pep = _onboard_high_risk(client, "Sammy Sanctioned")  # high, but no PEP topic
    _ingest(
        client,
        [
            {"ref": "PEP-1", "customerId": pep, "amount": 100.0},
            {"ref": "SANC-1", "customerId": high_not_pep, "amount": 100.0},
        ],
    )

    body = client.post("/query", json={"customerPep": True}).json()
    assert body["total"] == 1
    assert [r["ref"] for r in body["rows"]] == ["PEP-1"]
    assert body["rows"][0]["customerName"] == "Pepe Politician"
    # And it really is NOT a high-band customer — the band would have missed it.
    assert body["rows"][0]["customerRisk"] == "medium"

    # The high-but-not-PEP customer is excluded by the PEP flag…
    assert "SANC-1" not in {r["ref"] for r in body["rows"]}
    # …and conversely customerRisk=high returns it but NOT the PEP — proving the
    # two predicates are genuinely different signals.
    high_body = client.post("/query", json={"customerRisk": ["high"]}).json()
    assert [r["ref"] for r in high_body["rows"]] == ["SANC-1"]


def test_sanctions_flag_predicate(client, auth_as):
    """``customerSanctions=true`` matches a sanctions-flagged customer only."""
    sanc = _onboard_high_risk(client, "Olga Oligarch")  # sanction topic
    pep = _onboard_pep(client, "Percy PEP")  # pep topic, no sanctions
    _ingest(
        client,
        [
            {"ref": "S-1", "customerId": sanc, "amount": 100.0},
            {"ref": "P-1", "customerId": pep, "amount": 100.0},
        ],
    )
    body = client.post("/query", json={"customerSanctions": True}).json()
    assert {r["ref"] for r in body["rows"]} == {"S-1"}


def test_combined_pep_cut(client, auth_as):
    """The motivating AML cut: cash > 10k to a high-risk country for a PEP.

    Four payments straddle the predicate; only the one satisfying ALL of cash +
    amount >= 10k + counterparty in a high-risk country + a PEP-flagged customer
    survives the AND-ed join."""
    pep = _onboard_pep(client, "Politico Prime")
    other_pep = _onboard_pep(client, "Backbench Bob")
    clean = _onboard_clean(client, "Vanilla Ventures")
    _ingest(
        client,
        [
            # matches everything: cash, 50k, to IR, PEP customer
            {
                "ref": "HIT",
                "customerId": pep,
                "amount": 50_000.0,
                "channel": "cash",
                "counterpartyCountry": "IR",
            },
            # PEP + cash + IR but below the amount floor
            {
                "ref": "X-AMT",
                "customerId": pep,
                "amount": 500.0,
                "channel": "cash",
                "counterpartyCountry": "IR",
            },
            # PEP + cash + 50k but to a low-risk country
            {
                "ref": "X-CTY",
                "customerId": other_pep,
                "amount": 50_000.0,
                "channel": "cash",
                "counterpartyCountry": "US",
            },
            # cash + 50k + IR but a non-PEP (clean) customer
            {
                "ref": "X-CUST",
                "customerId": clean,
                "amount": 50_000.0,
                "channel": "cash",
                "counterpartyCountry": "IR",
            },
        ],
    )
    body = client.post(
        "/query",
        json={
            "amountOp": "gte",
            "amount": 10_000,
            "channel": "cash",
            "counterpartyCountries": ["IR"],
            "customerPep": True,
        },
    ).json()
    assert body["total"] == 1
    assert [r["ref"] for r in body["rows"]] == ["HIT"]


def test_paging_and_true_total(client, auth_as):
    """Limit/offset page the rows; total is the true match count, not the page."""
    cid = _onboard_clean(client, "Busy Bee Co")
    _ingest(
        client,
        [{"ref": f"P-{i}", "customerId": cid, "amount": 1000.0 + i} for i in range(5)],
    )
    page = client.post("/query", json={"limit": 2, "offset": 0}).json()
    assert page["total"] == 5
    assert len(page["rows"]) == 2
    assert page["limit"] == 2 and page["offset"] == 0

    page2 = client.post("/query", json={"limit": 2, "offset": 4}).json()
    assert page2["total"] == 5
    assert len(page2["rows"]) == 1  # last page has the remainder


def test_empty_predicate_returns_bounded_page(client, auth_as):
    """An empty body returns a bounded, ordered page of the whole linked book."""
    cid = _onboard_clean(client, "Everything Co")
    _ingest(client, [{"ref": f"E-{i}", "customerId": cid, "amount": 10.0} for i in range(3)])
    body = client.post("/query", json={}).json()
    assert body["total"] == 3
    assert body["limit"] == 50  # default page size — bounded
    assert len(body["rows"]) == 3


def test_unlinked_transactions_excluded(client, auth_as):
    """A cross-entity cut is over customer-linked activity — an orphan txn with
    no resolvable customer is excluded by the inner join."""
    cid = _onboard_clean(client, "Linked Co")
    _ingest(
        client,
        [
            {"ref": "LINK", "customerId": cid, "amount": 100.0},
            {"ref": "ORPHAN", "amount": 100.0},  # no customerId → unlinked
        ],
    )
    body = client.post("/query", json={}).json()
    assert {r["ref"] for r in body["rows"]} == {"LINK"}


def test_amount_between_range(client, auth_as):
    cid = _onboard_clean(client, "Range Co")
    _ingest(
        client,
        [
            {"ref": "LO", "customerId": cid, "amount": 50.0},
            {"ref": "MID", "customerId": cid, "amount": 5_000.0},
            {"ref": "HI", "customerId": cid, "amount": 99_000.0},
        ],
    )
    body = client.post(
        "/query", json={"amountOp": "between", "amount": 1_000, "amountMax": 10_000}
    ).json()
    assert {r["ref"] for r in body["rows"]} == {"MID"}


def test_invalid_predicate_is_422(client, auth_as):
    # Unknown channel value is rejected at the boundary, not silently empty.
    assert client.post("/query", json={"channel": "bogus"}).status_code == 422
    # 'between' without the upper bound is rejected.
    assert (
        client.post("/query", json={"amountOp": "between", "amount": 10}).status_code == 422
    )


def test_requires_known_role(client, auth_as):
    """Role floor (ADR 0008): an unknown/ingest-only role is forbidden."""
    auth_as("feed", ("ingest",))
    assert client.post("/query", json={}).status_code == 403


def test_analyst_can_query(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    assert client.post("/query", json={}).status_code == 200
