"""First-class alerts: inbox, escalate-to-case, manager-gated dismiss (ADR 0007)."""

import httpx

from app.main import app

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


def _raise_alert(client) -> dict:
    """Onboard a hit customer (which generates an onboarding alert); return it."""
    _mock_yente(HIT)
    client.post("/customers", json={"name": "Vladimir Putin"})
    return client.get("/alerts").json()[0]


def test_alert_inbox_listing_and_filters(client, auth_as):
    alert = _raise_alert(client)
    assert client.get(f"/alerts/{alert['id']}").json()["ref"] == alert["ref"]
    assert client.get("/alerts/does-not-exist").status_code == 404
    assert len(client.get("/alerts?severity=critical").json()) == 1
    assert len(client.get("/alerts?typology=sanctions").json()) == 1
    assert client.get("/alerts?severity=low").json() == []


def test_alert_inbox_filters_by_subject_or_ref(client, auth_as):
    _mock_yente(HIT)
    first = client.post("/customers", json={"name": "Vladimir Putin"}).json()
    client.post("/customers", json={"name": "Harbor Trading"})

    by_subject = client.get("/alerts?q=harbor").json()
    assert [a["subjectName"] for a in by_subject] == ["Harbor Trading"]

    by_ref = client.get("/alerts?q=ALRT-0001").json()
    assert [a["customerId"] for a in by_ref] == [first["id"]]


def test_escalate_opens_case_and_is_idempotent(client, auth_as):
    alert = _raise_alert(client)
    r = client.post(f"/alerts/{alert['id']}/escalate")
    assert r.status_code == 201, r.text
    case = r.json()
    assert case["ref"] == "CASE-0001"
    # The alert is now linked + escalated.
    a = client.get(f"/alerts/{alert['id']}").json()
    assert a["status"] == "escalated"
    assert a["caseId"] == case["id"]
    # Escalating again returns the same case (idempotent per alert) — as a 200,
    # not a 201, so callers can tell created from reused (issue #14 / #359).
    again = client.post(f"/alerts/{alert['id']}/escalate")
    assert again.status_code == 200, again.text
    assert again.json()["id"] == case["id"]
    assert len(client.get("/cases").json()) == 1


def test_alerts_filtered_by_case(client, auth_as):
    """Targeted source-alert lookup for the case brief (issue #105)."""
    alert = _raise_alert(client)
    case = client.post(f"/alerts/{alert['id']}/escalate").json()
    hits = client.get(f"/alerts?caseId={case['id']}&status=all").json()
    assert [a["id"] for a in hits] == [alert["id"]]
    assert client.get("/alerts?caseId=does-not-exist&status=all").json() == []


def test_dismiss_requires_manager(client, auth_as):
    alert = _raise_alert(client)
    # Maker-checker: closing an alert is a disposition — analyst is forbidden.
    r = client.post(f"/alerts/{alert['id']}/dismiss", json={"reason": "false positive"})
    assert r.status_code == 403
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/alerts/{alert['id']}/dismiss", json={"reason": "false positive"})
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "dismissed"
    assert body["resolvedBy"] == "manager1"
    assert body["resolution"] == "false positive"


def test_cannot_dismiss_escalated_alert(client, auth_as):
    alert = _raise_alert(client)
    client.post(f"/alerts/{alert['id']}/escalate")
    auth_as("manager1", ("manager_l2",))
    r = client.post(f"/alerts/{alert['id']}/dismiss", json={"reason": "x"})
    assert r.status_code == 409


def test_cannot_escalate_dismissed_alert(client, auth_as):
    alert = _raise_alert(client)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.post(f"/alerts/{alert['id']}/dismiss", json={"reason": "fp"})
    assert client.post(f"/alerts/{alert['id']}/escalate").status_code == 409


def test_re_dismiss_is_409_and_preserves_the_original_disposition(client, auth_as):
    """Dismissing an already-dismissed alert is a 409 (terminal), never a 500,
    and must not overwrite the original disposition record (issue #359 review)."""
    alert = _raise_alert(client)
    auth_as("manager1", ("manager_l2",))
    first = client.post(f"/alerts/{alert['id']}/dismiss", json={"reason": "false positive"})
    assert first.status_code == 200, first.text

    again = client.post(f"/alerts/{alert['id']}/dismiss", json={"reason": "second opinion"})
    assert again.status_code == 409, again.text
    after = client.get(f"/alerts/{alert['id']}").json()
    assert after["status"] == "dismissed"
    assert after["resolution"] == "false positive"  # original record intact


def test_analytics_includes_alert_and_customer_rollups(client, auth_as):
    _raise_alert(client)  # 1 pending high-risk customer + 1 critical sanctions alert
    s = client.get("/analytics/summary").json()
    assert s["openAlerts"] == 1
    assert s["alertsByTypology"].get("sanctions") == 1
    assert s["alertsBySeverity"].get("critical") == 1
    assert s["customersTotal"] == 1
    assert s["customerRisk"]["high"] == 1
