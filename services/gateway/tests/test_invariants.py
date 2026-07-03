"""Mechanisms for the AGENTS.md invariants that had none (issue #364).

- Invariant 7: the history write on /screen is best-effort — a persistence
  failure must NEVER fail the screen (previously zero tests; a refactor moving
  record_run above the return, or re-raising, stayed green).
- Invariant 4 (partial): that failure path must not log the screened subject.
- Invariant 3: CaseEvent is append-only — guarded here NEGATIVELY: no mutating
  route exists for events, and prior events are byte-identical after later
  actions (previously the invariant held by route non-existence only).
"""

import httpx
from fastapi.routing import APIRoute

from app import repository as repo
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

# A distinctive subject name that must never appear in log output (invariant 4).
SUBJECT = "Xylophone Quixote Zebra"


def _mock_yente(results):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": results}}})

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


# --- invariant 7: history write never fails a screen ---------------------------


def test_screen_succeeds_when_history_persistence_fails(client, auth_as, monkeypatch, caplog):
    _mock_yente(HIT)

    async def _boom(*args, **kwargs):
        raise RuntimeError("simulated persistence outage")

    monkeypatch.setattr(repo, "record_run", _boom)

    with caplog.at_level("ERROR"):
        r = client.post("/screen", json={"name": SUBJECT})

    # The screen is the contract: full result despite the dead history write.
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["total"] == 1
    assert body["hits"][0]["caption"] == "Vladimir Putin"

    # The write really failed (nothing was silently persisted pre-raise).
    assert client.get("/history").json() == []

    # The failure is logged — but never with the screened subject (invariant 4).
    failure_records = [rec for rec in caplog.records if "persist" in rec.getMessage().lower()]
    assert failure_records, "the persistence failure must be logged"
    all_log_text = "\n".join(
        (rec.getMessage() or "") + (str(rec.exc_text) if rec.exc_text else "")
        for rec in caplog.records
    )
    assert SUBJECT not in all_log_text


def test_history_write_failure_is_isolated_per_request(client, auth_as, monkeypatch):
    """After a failed write the next screen (with persistence healthy again)
    records normally — no poisoned session lingers on the shared path."""
    _mock_yente(HIT)

    original = repo.record_run
    calls = {"n": 0}

    async def _flaky(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("first write fails")
        return await original(*args, **kwargs)

    monkeypatch.setattr(repo, "record_run", _flaky)

    assert client.post("/screen", json={"name": "First Subject"}).status_code == 200
    assert client.post("/screen", json={"name": "Second Subject"}).status_code == 200
    names = [h["query"]["name"] for h in client.get("/history").json()]
    assert names == ["Second Subject"]  # only the healthy write landed


# --- invariant 3: append-only audit — negative guards ---------------------------


def test_no_route_can_mutate_audit_events():
    """No PATCH/PUT/DELETE route exists on any events/audit surface. The
    append-only property must hold by construction, and this pins it so a
    future 'edit event' route fails the suite."""
    mutating = {"PATCH", "PUT", "DELETE"}
    offenders = []
    for route in app.routes:
        if not isinstance(route, APIRoute):
            continue
        if not (route.methods & mutating):
            continue
        path = route.path.lower()
        if "event" in path or "audit" in path or "/actions" in path:
            offenders.append(f"{sorted(route.methods)} {route.path}")
    assert offenders == []


def test_prior_case_events_are_immutable_across_later_actions(client, auth_as):
    """Trail-freeze: the first N audit events are byte-identical after later
    lifecycle actions append more."""
    _mock_yente(HIT)
    case = client.post(
        "/cases",
        json={
            "entityId": "Q7747",
            "entityCaption": "Vladimir Putin",
            "subjectQuery": {"name": "Vladimir Putin"},
        },
    ).json()
    cid = case["id"]
    client.post(f"/cases/{cid}/status", json={"status": "in_review"})
    client.post(f"/cases/{cid}/notes", json={"text": "checked the DOB"})

    before = client.get(f"/cases/{cid}").json()["events"]
    assert len(before) >= 3

    # Two more actions append — they must not rewrite history.
    client.post(f"/cases/{cid}/status", json={"status": "escalated"})
    client.post(f"/cases/{cid}/notes", json={"text": "second note"})

    after = client.get(f"/cases/{cid}").json()["events"]
    assert len(after) == len(before) + 2
    assert after[: len(before)] == before  # byte-identical prefix
