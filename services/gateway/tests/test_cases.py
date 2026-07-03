"""Case management: CRUD, state machine, maker-checker, and audit trail."""

import httpx
import pytest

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

CASE_PAYLOAD = {
    "entityId": "Q7747",
    "entityCaption": "Vladimir Putin",
    "entitySchema": "Person",
    "score": 0.95,
    "datasets": ["default", "ru_sanctions"],
    "topics": ["role.pep", "sanction"],
    "subjectQuery": {"name": "Vladimir Putin", "entity_schema": "Person", "dataset": "all"},
}


def _open_case(client) -> dict:
    r = client.post("/cases", json=CASE_PAYLOAD)
    assert r.status_code == 201, r.text
    return r.json()


def test_open_case_assigns_ref_and_high_risk(client, auth_as):
    case = _open_case(client)
    assert case["ref"] == "CASE-0001"
    assert case["status"] == "open"
    assert case["risk"] == "high"  # 0.95 >= 0.85
    assert case["openedBy"] == "analyst1"
    # The created event is recorded (audit) but not surfaced as a decision-log note.
    assert case["notes"] == []
    assert [e["type"] for e in case["events"]] == ["created"]
    assert set(case["allowedTargets"]) == {"in_review", "escalated", "confirmed", "cleared"}
    assert case["screeningRunId"] is None


def test_open_case_links_latest_matching_screening_run(client, auth_as):
    _mock_yente(HIT)
    screen = client.post("/screen", json={"name": "Vladimir Putin"})
    assert screen.status_code == 200, screen.text
    run_id = client.get("/history").json()[0]["id"]

    case = _open_case(client)
    assert case["screeningRunId"] == run_id
    assert client.get(f"/cases/{case['id']}").json()["screeningRunId"] == run_id


def test_open_case_is_idempotent_per_entity(client, auth_as):
    first = _open_case(client)
    again = client.post("/cases", json=CASE_PAYLOAD)
    # Reuse is a 200, not a 201 — the client must be able to tell "created" from
    # "already existed" (issue #14 / #359).
    assert again.status_code == 200, again.text
    assert again.json()["ref"] == first["ref"]
    assert len(client.get("/cases").json()) == 1


def test_disposed_entity_can_get_a_new_case(client, auth_as):
    """Idempotency must honor STATUS (issue #14): once a case is disposed
    (confirmed/cleared), a fresh screening hit on the same entity opens a NEW
    case — a confirmed/cleared entity must never be un-investigatable forever."""
    first = _open_case(client)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{first['id']}/status", json={"status": "confirmed"})
    assert r.status_code == 200, r.text

    auth_as("analyst1", ("analyst_l1",))
    again = client.post("/cases", json=CASE_PAYLOAD)
    assert again.status_code == 201, again.text  # a genuinely new case
    body = again.json()
    assert body["id"] != first["id"]
    assert body["status"] == "open"
    # Both cases exist: the disposed record is preserved, the new one is active.
    all_refs = {c["ref"] for c in client.get("/cases").json()}
    assert {first["ref"], body["ref"]} <= all_refs


def test_analyst_can_escalate_but_not_confirm(client, auth_as):
    case = _open_case(client)
    cid = case["id"]

    # Non-disposition transition is allowed for an analyst.
    r = client.post(f"/cases/{cid}/status", json={"status": "escalated"})
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "escalated"
    # Status changes are audit events, never string-encoded pseudo-notes (#105).
    assert body["notes"] == []
    assert body["events"][-1]["type"] == "status"
    assert body["events"][-1]["toStatus"] == "escalated"

    # Maker-checker: confirming requires a manager.
    r = client.post(f"/cases/{cid}/status", json={"status": "confirmed"})
    assert r.status_code == 403


def test_manager_can_confirm(client, auth_as):
    case = _open_case(client)
    cid = case["id"]
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{cid}/status", json={"status": "confirmed"})
    assert r.status_code == 200
    assert r.json()["status"] == "confirmed"


@pytest.mark.parametrize("closed_status", ["confirmed", "cleared"])
@pytest.mark.parametrize(
    ("senior_user", "senior_roles"),
    [
        ("manager1", ("manager_l2", "analyst_l1")),
        ("admin1", ("admin",)),
    ],
)
def test_reopening_disposed_case_requires_manager(
    client, auth_as, closed_status, senior_user, senior_roles
):
    case = _open_case(client)
    cid = case["id"]

    auth_as("manager1", ("manager_l2", "analyst_l1"))
    closed = client.post(f"/cases/{cid}/status", json={"status": closed_status})
    assert closed.status_code == 200, closed.text
    assert closed.json()["status"] == closed_status

    auth_as("analyst1", ("analyst_l1",))
    denied = client.post(f"/cases/{cid}/status", json={"status": "open"})
    assert denied.status_code == 403
    assert client.get(f"/cases/{cid}").json()["status"] == closed_status

    auth_as(senior_user, senior_roles)
    reopened = client.post(f"/cases/{cid}/status", json={"status": "open"})
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["status"] == "open"


@pytest.mark.parametrize("current_status", ["in_review", "escalated"])
def test_analyst_can_reopen_non_disposition_workflow_states(client, auth_as, current_status):
    case = _open_case(client)
    cid = case["id"]

    moved = client.post(f"/cases/{cid}/status", json={"status": current_status})
    assert moved.status_code == 200, moved.text

    reopened = client.post(f"/cases/{cid}/status", json={"status": "open"})
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["status"] == "open"


def test_illegal_transition_is_409(client, auth_as):
    case = _open_case(client)
    cid = case["id"]
    auth_as("manager1", ("manager_l2",))
    client.post(f"/cases/{cid}/status", json={"status": "confirmed"})
    # confirmed -> escalated is not a legal move.
    r = client.post(f"/cases/{cid}/status", json={"status": "escalated"})
    assert r.status_code == 409


def test_unknown_status_is_409(client, auth_as):
    case = _open_case(client)
    r = client.post(f"/cases/{case['id']}/status", json={"status": "banana"})
    assert r.status_code == 409


def test_notes_and_audit_trail(client, auth_as):
    case = _open_case(client)
    cid = case["id"]
    client.post(f"/cases/{cid}/status", json={"status": "in_review"})
    r = client.post(f"/cases/{cid}/notes", json={"text": "Reviewed source list; looks like a true match."})
    assert r.status_code == 200
    body = r.json()
    # Notes are pure text; the status change lives in the events audit only.
    assert [n["text"] for n in body["notes"]] == ["Reviewed source list; looks like a true match."]
    # Immutable audit trail captures everything in order.
    assert [e["type"] for e in body["events"]] == ["created", "status", "note"]
    assert body["events"][1]["fromStatus"] == "open"
    assert body["events"][1]["toStatus"] == "in_review"


def test_get_and_list_and_404(client, auth_as):
    case = _open_case(client)
    assert client.get(f"/cases/{case['id']}").json()["ref"] == "CASE-0001"
    assert client.get("/cases?status=open").json()[0]["id"] == case["id"]
    assert client.get("/cases?status=confirmed").json() == []
    assert client.get("/cases/does-not-exist").status_code == 404


def test_list_cases_filters_by_subject_or_ref(client, auth_as):
    first = _open_case(client)
    second_payload = {
        **CASE_PAYLOAD,
        "entityId": "Q999",
        "entityCaption": "Harbor Logistics Person",
        "subjectQuery": {"name": "Harbor Logistics", "entity_schema": "Person", "dataset": "all"},
    }
    second = client.post("/cases", json=second_payload).json()

    by_subject = client.get("/cases?q=harbor").json()
    assert [c["id"] for c in by_subject] == [second["id"]]

    by_ref = client.get("/cases?q=CASE-0001").json()
    assert [c["id"] for c in by_ref] == [first["id"]]


def test_list_cases_can_filter_by_customer_through_alerts(client, auth_as):
    _mock_yente(HIT)
    customer = client.post("/customers", json={"name": "Vladimir Putin"}).json()
    alert = client.get("/alerts").json()[0]
    escalated = client.post(f"/alerts/{alert['id']}/escalate").json()

    customer_cases = client.get(f"/cases?customerId={customer['id']}").json()
    assert [c["id"] for c in customer_cases] == [escalated["id"]]
    assert client.get("/cases?customerId=does-not-exist").json() == []
