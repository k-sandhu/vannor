"""Transaction ingest + monitoring → alerts (ADR 0007).

Onboards a (clean) customer first so transactions have something to link to, then
exercises the structuring / velocity / high-risk-country rules and ingest
idempotency.
"""

import httpx

from app.main import app


def _mock_yente(results):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": results}}})

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _onboard(client, name="Acme Trading Co") -> str:
    """Onboard a clean (auto-activated) customer; return its id."""
    _mock_yente([])
    return client.post("/customers", json={"name": name}).json()["id"]


def test_ingest_stores_and_is_idempotent_per_ref(client, auth_as):
    cid = _onboard(client)
    txns = [{"ref": "TX-1", "customerId": cid, "amount": 100.0, "channel": "transfer"}]
    first = client.post("/transactions", json=txns)
    assert first.status_code == 200, first.text
    assert first.json()["stored"] == 1
    # Re-ingesting the same ref is a no-op (idempotency key).
    again = client.post("/transactions", json=txns).json()
    assert again["stored"] == 0
    assert again["duplicates"] == 1
    assert len(client.get(f"/transactions?customerId={cid}").json()) == 1


def test_structuring_rule_raises_alert(client, auth_as):
    cid = _onboard(client)
    # 3 cash credits, each below the $10k reporting threshold, in the window.
    txns = [
        {"ref": f"S{i}", "customerId": cid, "amount": 9000.0, "direction": "credit", "channel": "cash"}
        for i in range(3)
    ]
    body = client.post("/transactions", json=txns).json()
    assert body["stored"] == 3
    assert body["alertsCreated"] >= 1
    assert "structuring" in {a["typology"] for a in body["alerts"]}
    # Surfaced in the inbox, tagged as a monitoring alert linked to the customer.
    inbox = client.get("/alerts?source=monitoring").json()
    assert any(a["typology"] == "structuring" and a["customerId"] == cid for a in inbox)


def test_velocity_rule_raises_alert(client, auth_as):
    cid = _onboard(client)
    txns = [
        {"ref": f"V{i}", "customerId": cid, "amount": 10000.0, "channel": "transfer"}
        for i in range(6)  # > 5 transfers summing > $50k
    ]
    body = client.post("/transactions", json=txns).json()
    assert "velocity" in {a["typology"] for a in body["alerts"]}


def test_high_risk_country_rule_raises_alert(client, auth_as):
    cid = _onboard(client)
    txns = [
        {
            "ref": "X1",
            "customerId": cid,
            "amount": 4200.0,
            "channel": "wire",
            "counterpartyCountry": "IR",
        }
    ]
    body = client.post("/transactions", json=txns).json()
    typ = {a["typology"] for a in body["alerts"]}
    assert "high_risk_country" in typ


def test_list_transactions_filters_by_monitoring_fields(client, auth_as):
    cid = _onboard(client)
    client.post(
        "/transactions",
        json=[
            {
                "ref": "FLT-OLD",
                "customerId": cid,
                "ts": 1_700_000_000_000,
                "amount": 5000.0,
                "direction": "debit",
                "channel": "wire",
                "counterpartyCountry": "IR",
            },
            {
                "ref": "FLT-HIT",
                "customerId": cid,
                "ts": 1_700_086_400_000,
                "amount": 7500.0,
                "direction": "debit",
                "channel": "wire",
                "counterpartyCountry": "IR",
            },
            {
                "ref": "FLT-LOW",
                "customerId": cid,
                "ts": 1_700_086_400_000,
                "amount": 50.0,
                "direction": "debit",
                "channel": "wire",
                "counterpartyCountry": "IR",
            },
            {
                "ref": "FLT-COUNTRY",
                "customerId": cid,
                "ts": 1_700_086_400_000,
                "amount": 7500.0,
                "direction": "debit",
                "channel": "wire",
                "counterpartyCountry": "AE",
            },
        ],
    )

    rows = client.get(
        f"/transactions?customerId={cid}"
        "&date_from=1700080000000&date_to=1700090000000"
        "&direction=debit&channel=wire&min_amount=1000&country=ir"
    ).json()

    assert [r["ref"] for r in rows] == ["FLT-HIT"]


def test_transactions_include_monitoring_alert_ids(client, auth_as):
    cid = _onboard(client)
    txns = [
        {
            "ref": f"FLAG-{i}",
            "customerId": cid,
            "amount": 9000.0,
            "direction": "credit",
            "channel": "cash",
        }
        for i in range(3)
    ]

    body = client.post("/transactions", json=txns).json()
    alert_id = next(a["id"] for a in body["alerts"] if a["typology"] == "structuring")

    rows = client.get(f"/transactions?customerId={cid}").json()
    by_ref = {r["ref"]: r["alertIds"] for r in rows}

    assert set(by_ref) == {"FLAG-0", "FLAG-1", "FLAG-2"}
    assert all(alert_id in by_ref[f"FLAG-{i}"] for i in range(3))


def test_monitoring_alert_is_deduped(client, auth_as):
    cid = _onboard(client)
    txns = [
        {"ref": f"D{i}", "customerId": cid, "amount": 9000.0, "direction": "credit", "channel": "cash"}
        for i in range(3)
    ]
    client.post("/transactions", json=txns)
    # A second structuring trigger in the same window should not double-alert.
    more = [
        {"ref": f"E{i}", "customerId": cid, "amount": 9000.0, "direction": "credit", "channel": "cash"}
        for i in range(3)
    ]
    body = client.post("/transactions", json=more).json()
    assert body["alertsCreated"] == 0
    structuring = [
        a for a in client.get("/alerts?source=monitoring").json() if a["typology"] == "structuring"
    ]
    assert len(structuring) == 1


def test_unmatched_transactions_stored_unlinked_no_alert(client, auth_as):
    body = client.post("/transactions", json=[{"ref": "U1", "amount": 50.0}]).json()
    assert body["stored"] == 1
    assert body["unmatched"] == 1
    assert body["alertsCreated"] == 0


def test_empty_batch_is_422(client, auth_as):
    assert client.post("/transactions", json=[]).status_code == 422
