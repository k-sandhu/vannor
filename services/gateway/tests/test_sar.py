"""SAR/STR filing object (issue #296): create-gate, narrative draft, deadline
clock, and the manager-gated file / no-file decision."""

import httpx

from app.config import settings
from app.main import app
from app.sar import SarNarrativeContext, build_narrative

HIT = [
    {
        "id": "Q7747",
        "caption": "Vladimir Putin",
        "schema": "Person",
        "score": 0.95,
        "match": True,
        "datasets": ["demo_local_blacklist"],
        "properties": {"topics": ["role.pep", "sanction"]},
    }
]

CASE_PAYLOAD = {
    "entityId": "Q7747",
    "entityCaption": "Vladimir Putin",
    "entitySchema": "Person",
    "score": 0.95,
    "datasets": ["demo_local_blacklist", "ru_sanctions"],
    "topics": ["role.pep", "sanction"],
    "subjectQuery": {"name": "Vladimir Putin", "entity_schema": "Person", "dataset": "all"},
}


def _mock_yente(results):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": results}}})

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _open_case(client) -> dict:
    r = client.post("/cases", json=CASE_PAYLOAD)
    assert r.status_code == 201, r.text
    return r.json()


def _confirm(client, auth_as, cid: str) -> None:
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{cid}/status", json={"status": "confirmed"})
    assert r.status_code == 200, r.text
    auth_as("analyst1", ("analyst_l1",))


# --- create gate -------------------------------------------------------------


def test_create_sar_rejected_on_non_confirmed_case(client, auth_as):
    case = _open_case(client)
    r = client.post(f"/cases/{case['id']}/sar")
    assert r.status_code == 409
    assert "confirmed" in r.json()["detail"]
    # And there is no SAR to GET.
    assert client.get(f"/cases/{case['id']}/sar").status_code == 404


def test_create_sar_on_confirmed_case_is_idempotent(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])

    r = client.post(f"/cases/{case['id']}/sar")
    assert r.status_code == 201, r.text
    sar = r.json()
    assert sar["status"] == "draft"
    assert sar["caseId"] == case["id"]
    assert sar["decision"] is None

    # Second create returns the same SAR (one per case) — as a 200, not a 201,
    # so callers/audit dashboards can tell drafted from reused (issue #14 / #359).
    again = client.post(f"/cases/{case['id']}/sar")
    assert again.status_code == 200, again.text
    assert again.json()["id"] == sar["id"]


def test_create_sar_404_on_unknown_case(client, auth_as):
    assert client.post("/cases/nope/sar").status_code == 404


# --- narrative draft from evidence -------------------------------------------


def test_narrative_assembled_from_case_evidence(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    sar = client.post(f"/cases/{case['id']}/sar").json()
    text = sar["narrative"]
    # Subject + case ref + the why-flagged topics + source list, in plain language.
    assert "Vladimir Putin" in text
    assert case["ref"] in text
    assert "sanctions list" in text
    assert "politically exposed person" in text
    assert "demo_local_blacklist" in text


def test_build_narrative_is_pure_and_covers_all_evidence():
    ctx = SarNarrativeContext(
        case_ref="CASE-0001",
        subject_name="Jane Roe",
        entity_caption="Jane Q. Roe",
        entity_schema="Person",
        score=0.91,
        topics=["sanction"],
        datasets=["default"],
        alert_typology="structuring",
        alert_severity="high",
        transaction_refs=["TX-1", "TX-2"],
        customer_ref="CUST-000042",
        customer_risk="high",
        customer_nationality="iq",
        customer_occupation="trader",
    )
    text = build_narrative(ctx)
    assert "Jane Roe" in text
    assert "CASE-0001" in text
    assert "Jane Q. Roe" in text  # matched entity
    assert "91%" in text  # score
    assert "sanctions list" in text
    assert "structuring" in text and "high" in text  # source alert
    assert "TX-1" in text and "TX-2" in text  # linked txns
    assert "CUST-000042" in text and "trader" in text  # customer context
    # Deterministic.
    assert build_narrative(ctx) == text


# --- deadline clock ----------------------------------------------------------


def test_filing_deadline_is_confirmation_plus_window(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    # Read the case to recover the confirmation event timestamp.
    confirmed_case = client.get(f"/cases/{case['id']}").json()
    confirm_ts = max(
        e["ts"] for e in confirmed_case["events"] if e.get("toStatus") == "confirmed"
    )
    sar = client.post(f"/cases/{case['id']}/sar").json()
    assert sar["filingDueTs"] == confirm_ts + settings.sar_filing_window_ms


# --- narrative edit ----------------------------------------------------------


def test_analyst_can_edit_narrative_draft(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    client.post(f"/cases/{case['id']}/sar")

    edited = "Investigator narrative: structuring across 6 cash deposits below 10k."
    r = client.patch(f"/cases/{case['id']}/sar", json={"narrative": edited})
    assert r.status_code == 200, r.text
    assert r.json()["narrative"] == edited
    # Persisted.
    assert client.get(f"/cases/{case['id']}/sar").json()["narrative"] == edited


# --- append-only audit + actor attribution (review P1) -----------------------


def _sar_events(client, case_id: str) -> list[dict]:
    """The case's immutable audit events of type ``sar`` (newest order as
    stored). The append-only trail is the regulator-grade record — a SAR draft
    or narrative edit that only touched the mutable row would be invisible
    here, which is the bug this guards against."""
    events = client.get(f"/cases/{case_id}").json()["events"]
    return [e for e in events if e.get("type") == "sar"]


def test_sar_draft_creation_appends_an_audit_event_attributed_to_the_actor(
    client, auth_as
):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    # analyst1 is the acting user when the draft is created.
    auth_as("analyst1", ("analyst_l1",))

    before = _sar_events(client, case["id"])
    assert before == []

    r = client.post(f"/cases/{case['id']}/sar")
    assert r.status_code == 201, r.text

    after = _sar_events(client, case["id"])
    # Exactly one new immutable SAR audit event, attributed to the actor, that
    # records the create action — so drafting the filing object is in the trail,
    # not merely inferable from the mutable sar_reports row.
    assert len(after) == 1
    ev = after[0]
    assert ev["actor"] == "analyst1"
    assert "created" in (ev["text"] or "").lower()
    # Carries enough to reconstruct/version the artifact (a content fingerprint).
    assert "sha256:" in (ev["text"] or "")


def test_every_narrative_edit_appends_an_attributed_audit_event(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    auth_as("analyst1", ("analyst_l1",))
    client.post(f"/cases/{case['id']}/sar")

    # One audit event so far (the create).
    assert len(_sar_events(client, case["id"])) == 1

    first = "Edit one: structuring across six sub-threshold cash deposits."
    assert (
        client.patch(f"/cases/{case['id']}/sar", json={"narrative": first}).status_code
        == 200
    )
    second = "Edit two: plus rapid pass-through to a high-risk jurisdiction."
    assert (
        client.patch(f"/cases/{case['id']}/sar", json={"narrative": second}).status_code
        == 200
    )

    evs = _sar_events(client, case["id"])
    # create + two edits = three immutable, actor-attributed audit events.
    assert len(evs) == 3
    edits = [e for e in evs if "edited" in (e["text"] or "").lower()]
    assert len(edits) == 2
    assert all(e["actor"] == "analyst1" for e in edits)
    # The fingerprints differ across revisions, so each edit is reconstructable.
    fingerprints = {e["text"] for e in edits}
    assert len(fingerprints) == 2


def test_sar_audit_distinguishes_actors(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    # analyst1 drafts; manager1 then edits.
    auth_as("analyst1", ("analyst_l1",))
    client.post(f"/cases/{case['id']}/sar")
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.patch(
        f"/cases/{case['id']}/sar",
        json={"narrative": "Manager-revised narrative before filing."},
    )

    evs = _sar_events(client, case["id"])
    actors = {e["actor"] for e in evs}
    assert "analyst1" in actors
    assert "manager1" in actors


# --- file / no-file decision (manager-gated) ---------------------------------


def test_analyst_cannot_decide_sar(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    client.post(f"/cases/{case['id']}/sar")

    # analyst1 (analyst_l1) is not a manager → 403.
    r = client.post(
        f"/cases/{case['id']}/sar/decision",
        json={"decision": "file", "filedRef": "FIU-2026-001"},
    )
    assert r.status_code == 403


def test_manager_can_file_sar_with_reference(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    client.post(f"/cases/{case['id']}/sar")

    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(
        f"/cases/{case['id']}/sar/decision",
        json={"decision": "file", "filedRef": "FIU-2026-001"},
    )
    assert r.status_code == 200, r.text
    sar = r.json()
    assert sar["status"] == "filed"
    assert sar["decision"] == "file"
    assert sar["filedRef"] == "FIU-2026-001"
    assert sar["filedTs"] is not None
    assert sar["actor"] == "manager1"

    # The decision is recorded on the case audit trail (a note event).
    case_after = client.get(f"/cases/{case['id']}").json()
    assert any("SAR filed" in (n["text"] or "") for n in case_after["notes"])


def test_no_file_requires_a_rationale(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    client.post(f"/cases/{case['id']}/sar")

    auth_as("manager1", ("manager_l2", "analyst_l1"))
    # no_file with no rationale → 422 (schema validation).
    blank = client.post(
        f"/cases/{case['id']}/sar/decision",
        json={"decision": "no_file"},
    )
    assert blank.status_code == 422

    whitespace = client.post(
        f"/cases/{case['id']}/sar/decision",
        json={"decision": "no_file", "rationale": "   "},
    )
    assert whitespace.status_code == 422

    ok = client.post(
        f"/cases/{case['id']}/sar/decision",
        json={"decision": "no_file", "rationale": "False positive; subject is a homonym."},
    )
    assert ok.status_code == 200, ok.text
    sar = ok.json()
    assert sar["status"] == "no_file"
    assert sar["rationale"].startswith("False positive")


def test_file_requires_a_reference(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    client.post(f"/cases/{case['id']}/sar")

    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{case['id']}/sar/decision", json={"decision": "file"})
    assert r.status_code == 422


def test_a_decided_sar_is_terminal(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    client.post(f"/cases/{case['id']}/sar")
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.post(
        f"/cases/{case['id']}/sar/decision",
        json={"decision": "file", "filedRef": "FIU-1"},
    )
    # Re-deciding is rejected.
    again = client.post(
        f"/cases/{case['id']}/sar/decision",
        json={"decision": "no_file", "rationale": "changed mind"},
    )
    assert again.status_code == 409
    # And the narrative can no longer be edited.
    edit = client.patch(f"/cases/{case['id']}/sar", json={"narrative": "late edit"})
    assert edit.status_code == 409


def test_invalid_decision_value_is_422(client, auth_as):
    case = _open_case(client)
    _confirm(client, auth_as, case["id"])
    client.post(f"/cases/{case['id']}/sar")
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{case['id']}/sar/decision", json={"decision": "maybe"})
    assert r.status_code == 422


def test_sar_route_listed_on_root(client, auth_as):
    routes = client.get("/").json()["routes"]
    assert "/cases/{id}/sar" in routes
    assert "/cases/{id}/sar/decision" in routes
