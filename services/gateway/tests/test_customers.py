"""Customer master + onboarding gate (ADR 0007).

yente is mocked via httpx.MockTransport (no network). The gate under test: no
customer is activated without a screening decision, and a screening hit leaves
the customer pending + raises an alert.
"""

import httpx

from app.main import app

# A high-scoring sanctions/PEP hit and a clean (no-candidate) screen.
HIT = [
    {
        "id": "Q7747",
        "caption": "Vladimir Putin",
        "schema": "Person",
        "score": 0.95,
        "match": True,
        "datasets": ["default"],
        "properties": {"topics": ["role.pep", "sanction"]},
    }
]


def _mock_yente(results):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": results}}})

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _mock_yente_down():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_onboarding_clean_auto_activates(client, auth_as):
    _mock_yente([])
    r = client.post("/customers", json={"name": "Jane Clean", "nationality": "us", "branch": "Riverside"})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["ref"] == "CUST-000001"
    assert body["status"] == "active"  # clean screen → no manager needed
    assert body["risk"] == "low"
    assert body["screeningRunId"]
    assert body["branch"] == "Riverside"
    # No alert raised for a clean screen; the screening run is in history.
    assert client.get("/alerts").json() == []
    assert len(client.get("/history").json()) == 1
    # The audit trail records created + screened + the computed risk rating
    # (issue #290) + the auto-clear decision.
    assert [e["type"] for e in body["events"]] == [
        "created",
        "screened",
        "risk_rating",
        "decision",
    ]


def test_onboarding_hit_stays_pending_and_raises_alert(client, auth_as):
    _mock_yente(HIT)
    r = client.post("/customers", json={"name": "Vladimir Putin", "birthDate": "1952"})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["status"] == "pending"  # NOT active — needs a manager decision
    assert body["risk"] == "high"
    assert body["openAlerts"] == 1
    alerts = client.get("/alerts").json()
    assert len(alerts) == 1
    a = alerts[0]
    assert a["source"] == "onboarding"
    assert a["typology"] == "sanctions"
    assert a["severity"] == "critical"  # 0.95 >= 0.9
    assert a["customerId"] == body["id"]
    assert a["entityId"] == "Q7747"


def test_no_onboarding_without_screening(client, auth_as):
    """If screening cannot complete, onboarding is rejected and no customer exists."""
    _mock_yente_down()
    r = client.post("/customers", json={"name": "Nobody"})
    assert r.status_code == 502
    assert client.get("/customers").json() == []


def test_list_get_filter_and_404(client, auth_as):
    _mock_yente([])
    cid = client.post("/customers", json={"name": "Jane Clean"}).json()["id"]
    assert client.get("/customers").json()[0]["id"] == cid
    assert client.get(f"/customers/{cid}").json()["ref"] == "CUST-000001"
    assert len(client.get("/customers?status=active").json()) == 1
    assert client.get("/customers?status=pending").json() == []
    assert client.get("/customers?q=jane").json()[0]["id"] == cid
    assert client.get("/customers/does-not-exist").status_code == 404


def test_decision_requires_manager(client, auth_as):
    _mock_yente(HIT)
    cid = client.post("/customers", json={"name": "Vladimir Putin"}).json()["id"]
    # Maker-checker: an analyst cannot dispose.
    r = client.post(f"/customers/{cid}/decision", json={"decision": "activate"})
    assert r.status_code == 403
    # A manager can.
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(
        f"/customers/{cid}/decision",
        json={"decision": "activate", "note": "reviewed; verified false positive"},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "active"
    assert body["events"][-1]["type"] == "decision"
    assert body["events"][-1]["toStatus"] == "active"


def test_decision_invalid_when_not_pending(client, auth_as):
    _mock_yente([])  # auto-activated, so it is not 'pending'
    cid = client.post("/customers", json={"name": "Jane Clean"}).json()["id"]
    auth_as("manager1", ("manager_l2",))
    r = client.post(f"/customers/{cid}/decision", json={"decision": "reject"})
    assert r.status_code == 409


# --- KYC / EDD fields (issue #269, Track D2) ---------------------------------


def test_customer_out_carries_kyc_defaults(client, auth_as):
    """A fresh clean customer serializes the new KYC fields with their defaults."""
    _mock_yente([])
    body = client.post("/customers", json={"name": "Jane Clean"}).json()
    assert body["kycReviewTs"] is None
    assert body["nextReviewTs"] is None
    assert body["riskReasons"] == []
    assert body["sofStatus"] == "unknown"
    assert body["sowStatus"] == "unknown"
    assert body["occupation"] is None
    assert body["businessActivity"] is None
    assert body["expectedMonthlyTurnover"] is None
    assert body["expectedCurrencies"] == []


def test_onboarding_hit_seeds_risk_reasons(client, auth_as):
    """A screening hit's topics seed display-only risk-reason chips."""
    _mock_yente(HIT)  # topics: role.pep + sanction
    body = client.post("/customers", json={"name": "Vladimir Putin", "birthDate": "1952"}).json()
    assert body["riskReasons"] == ["PEP match", "Sanctions match"]


def test_update_kyc_round_trip(client, auth_as):
    """PATCH /customers/{id}/kyc updates the fields, audits, and reads back."""
    _mock_yente([])
    cid = client.post("/customers", json={"name": "Jane Clean"}).json()["id"]
    r = client.patch(
        f"/customers/{cid}/kyc",
        json={
            "kycReviewTs": 1_700_000_000_000,
            "nextReviewTs": 1_800_000_000_000,
            "sofStatus": "verified",
            "sowStatus": "missing",
            "occupation": "Engineer",
            "businessActivity": "Software",
            "expectedMonthlyTurnover": 12500.5,
            "expectedCurrencies": ["usd", " eur "],
            "note": "Annual review completed",
        },
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["kycReviewTs"] == 1_700_000_000_000
    assert body["nextReviewTs"] == 1_800_000_000_000
    assert body["sofStatus"] == "verified"
    assert body["sowStatus"] == "missing"
    assert body["occupation"] == "Engineer"
    assert body["businessActivity"] == "Software"
    assert body["expectedMonthlyTurnover"] == 12500.5
    assert body["expectedCurrencies"] == ["USD", "EUR"]  # normalized upper/trim
    # An immutable kyc audit event was appended.
    last = body["events"][-1]
    assert last["type"] == "kyc"
    assert "Annual review completed" in last["text"]
    # Reads back persisted.
    again = client.get(f"/customers/{cid}").json()
    assert again["sofStatus"] == "verified"
    assert again["expectedCurrencies"] == ["USD", "EUR"]


def test_update_kyc_partial_leaves_others_unchanged(client, auth_as):
    _mock_yente([])
    cid = client.post("/customers", json={"name": "Jane Clean"}).json()["id"]
    client.patch(f"/customers/{cid}/kyc", json={"sofStatus": "provided"})
    body = client.patch(f"/customers/{cid}/kyc", json={"occupation": "Doctor"}).json()
    assert body["sofStatus"] == "provided"  # not reset by the second PATCH
    assert body["occupation"] == "Doctor"


def test_update_kyc_invalid_enum_422(client, auth_as):
    _mock_yente([])
    cid = client.post("/customers", json={"name": "Jane Clean"}).json()["id"]
    r = client.patch(f"/customers/{cid}/kyc", json={"sofStatus": "bogus"})
    assert r.status_code == 422


def test_update_kyc_negative_turnover_422(client, auth_as):
    _mock_yente([])
    cid = client.post("/customers", json={"name": "Jane Clean"}).json()["id"]
    r = client.patch(f"/customers/{cid}/kyc", json={"expectedMonthlyTurnover": -1})
    assert r.status_code == 422


def test_update_kyc_404_unknown_customer(client, auth_as):
    r = client.patch("/customers/does-not-exist/kyc", json={"sofStatus": "provided"})
    assert r.status_code == 404


def test_update_kyc_does_not_change_risk_or_status(client, auth_as):
    """KYC update is display/context only — never touches risk band or status."""
    _mock_yente([])
    body0 = client.post("/customers", json={"name": "Jane Clean"}).json()
    cid = body0["id"]
    body = client.patch(f"/customers/{cid}/kyc", json={"sowStatus": "missing"}).json()
    assert body["risk"] == body0["risk"]
    assert body["status"] == body0["status"]


# --- risk-rating engine + override + history (issue #290, audit R1) ----------


def test_onboarding_computes_factor_rating_not_match_score(client, auth_as):
    """The rating is the engine's factor band/score (0..100), with transparent
    factors — NOT the top sanctions-match similarity (the R1 defect)."""
    _mock_yente([])  # clean US customer
    body = client.post("/customers", json={"name": "Jane Clean", "nationality": "us"}).json()
    assert body["risk"] == "low"
    # riskScore is the 0..100 factor score, not the 0..1 match score.
    assert body["riskScore"] == 0.0
    # The factor breakdown is surfaced for audit/transparency.
    keys = {f["key"] for f in body["riskFactors"]}
    assert "geography" in keys and "screening_match" in keys
    # A computed rating-history row exists.
    hist = client.get(f"/customers/{body['id']}/risk-ratings").json()
    assert len(hist) == 1 and hist[0]["source"] == "computed"


def test_clean_high_risk_geography_rates_above_low_via_api(client, auth_as):
    """The R1 fix end-to-end: a CLEAN customer (no hit) in a high-risk geography
    no longer auto-rates low."""
    _mock_yente([])  # no screening hit at all
    body = client.post("/customers", json={"name": "Ali Clean", "nationality": "ir"}).json()
    assert body["risk"] != "low"
    geo = next(f for f in body["riskFactors"] if f["key"] == "geography")
    assert geo["contribution"] > 0


def test_false_positive_match_does_not_force_high_via_api(client, auth_as):
    """A clean US customer with only a weak name match (no risk topics) must not
    be rated high — the match is a bounded input."""
    weak_hit = [
        {
            "id": "X1",
            "caption": "Jane Clone",
            "schema": "Person",
            "score": 0.7,
            "match": True,
            "datasets": ["default"],
            "properties": {"topics": []},
        }
    ]
    _mock_yente(weak_hit)
    body = client.post("/customers", json={"name": "Jane Clean", "nationality": "us"}).json()
    assert body["risk"] != "high"


def test_risk_override_requires_manager(client, auth_as):
    _mock_yente(HIT)
    cid = client.post("/customers", json={"name": "Vladimir Putin"}).json()["id"]
    # Maker-checker: an analyst cannot override.
    r = client.post(
        f"/customers/{cid}/risk-rating", json={"band": "low", "rationale": "false positive"}
    )
    assert r.status_code == 403
    # A manager can.
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(
        f"/customers/{cid}/risk-rating",
        json={"band": "low", "rationale": "confirmed false positive after review"},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    # The override supersedes the computed band ...
    assert body["risk"] == "low"
    assert body["riskOverrideBand"] == "low"
    assert body["riskOverrideBy"] == "manager1"
    assert body["riskOverrideRationale"].startswith("confirmed")
    # ... and the audit trail records it.
    assert body["events"][-1]["type"] == "risk_rating"


def test_risk_override_requires_rationale_422(client, auth_as):
    _mock_yente(HIT)
    cid = client.post("/customers", json={"name": "Vladimir Putin"}).json()["id"]
    auth_as("manager1", ("manager_l2",))
    # Missing rationale.
    assert client.post(f"/customers/{cid}/risk-rating", json={"band": "low"}).status_code == 422
    # Blank rationale.
    r = client.post(f"/customers/{cid}/risk-rating", json={"band": "low", "rationale": "   "})
    assert r.status_code == 422
    # Invalid band.
    r = client.post(
        f"/customers/{cid}/risk-rating", json={"band": "bogus", "rationale": "x"}
    )
    assert r.status_code == 422


def test_risk_override_appends_history_append_only(client, auth_as):
    """Each override appends a new history row; the computed row is retained."""
    _mock_yente(HIT)
    cid = client.post("/customers", json={"name": "Vladimir Putin"}).json()["id"]
    auth_as("manager1", ("manager_l2",))
    client.post(
        f"/customers/{cid}/risk-rating", json={"band": "low", "rationale": "first override"}
    )
    client.post(
        f"/customers/{cid}/risk-rating", json={"band": "medium", "rationale": "second override"}
    )
    hist = client.get(f"/customers/{cid}/risk-ratings").json()
    # computed + two overrides, newest first.
    assert len(hist) == 3
    assert hist[0]["source"] == "override" and hist[0]["band"] == "medium"
    assert hist[1]["source"] == "override" and hist[1]["band"] == "low"
    assert hist[2]["source"] == "computed"


def test_risk_ratings_404_unknown_customer(client, auth_as):
    assert client.get("/customers/nope/risk-ratings").status_code == 404
    auth_as("manager1", ("manager_l2",))
    r = client.post("/customers/nope/risk-rating", json={"band": "low", "rationale": "x"})
    assert r.status_code == 404
