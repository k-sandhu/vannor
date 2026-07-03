"""Document review status + expiry — customer + case (issue #238, Track D1).

Covers the review path for both attach points: a decision updates the row +
appends an immutable ``document`` audit event; rejected-without-reason and an
invalid status/date are 422; the list/detail projections carry the new fields;
pre-existing documents default to ``pending``; the RBAC floor (ingest 403) and
the tenancy guard hold on the review route too.

yente is mocked (onboarding screens before a customer exists); object storage is
the in-memory double from conftest.
"""

import httpx
import pytest

from app.main import app

PDF = b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n"

CASE_PAYLOAD = {
    "entityId": "Q7747",
    "entityCaption": "Vladimir Putin",
    "entitySchema": "Person",
    "score": 0.95,
    "datasets": ["default"],
    "topics": ["role.pep", "sanction"],
    "subjectQuery": {"name": "Vladimir Putin", "entity_schema": "Person", "dataset": "all"},
}


def _mock_yente_clean():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": []}}})

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _make_customer(client) -> str:
    _mock_yente_clean()
    r = client.post("/customers", json={"name": "Jane Clean"})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _make_case(client) -> str:
    r = client.post("/cases", json=CASE_PAYLOAD)
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _upload(client, kind, oid):
    return client.post(
        f"/{kind}/{oid}/documents",
        files={"file": ("passport.pdf", PDF, "application/pdf")},
        data={"doc_type": "passport"},
    )


@pytest.fixture(params=["customers", "cases"])
def owner(request, client, auth_as):
    """Yields (kind, id) for both attach points so each test runs against both."""
    oid = _make_customer(client) if request.param == "customers" else _make_case(client)
    return request.param, oid


def test_uploaded_document_defaults_to_pending(owner, client):
    """A freshly uploaded document is ``pending`` with no review metadata."""
    kind, oid = owner
    doc = _upload(client, kind, oid).json()
    assert doc["reviewStatus"] == "pending"
    assert doc["reviewedBy"] is None
    assert doc["reviewedTs"] is None
    assert doc["expiryDate"] is None
    assert doc["rejectionReason"] is None
    # The list projection carries the new fields too.
    listing = client.get(f"/{kind}/{oid}/documents").json()
    assert listing[0]["reviewStatus"] == "pending"


def test_accept_updates_fields_and_appends_event(owner, client):
    kind, oid = owner
    doc_id = _upload(client, kind, oid).json()["id"]
    r = client.post(
        f"/{kind}/{oid}/documents/{doc_id}/review",
        json={"reviewStatus": "accepted", "expiryDate": "2030-01-31"},
    )
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["reviewStatus"] == "accepted"
    assert out["expiryDate"] == "2030-01-31"
    assert out["reviewedBy"] == "analyst1"
    assert out["reviewedTs"] > 0
    assert out["rejectionReason"] is None

    # Persisted: the list reflects the decision.
    listing = client.get(f"/{kind}/{oid}/documents").json()
    assert listing[0]["reviewStatus"] == "accepted"

    # An immutable review audit event was appended on the owner (one upload +
    # one review = two document events).
    events = client.get(f"/{kind}/{oid}").json()["events"]
    doc_events = [e for e in events if e["type"] == "document"]
    assert len(doc_events) == 2
    assert "review accepted" in doc_events[-1]["text"]


def test_reject_records_reason(owner, client):
    kind, oid = owner
    doc_id = _upload(client, kind, oid).json()["id"]
    r = client.post(
        f"/{kind}/{oid}/documents/{doc_id}/review",
        json={"reviewStatus": "rejected", "rejectionReason": "blurry scan"},
    )
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["reviewStatus"] == "rejected"
    assert out["rejectionReason"] == "blurry scan"


def test_reject_without_reason_is_422(owner, client):
    kind, oid = owner
    doc_id = _upload(client, kind, oid).json()["id"]
    r = client.post(
        f"/{kind}/{oid}/documents/{doc_id}/review",
        json={"reviewStatus": "rejected"},
    )
    assert r.status_code == 422
    # Unchanged — still pending.
    assert client.get(f"/{kind}/{oid}/documents").json()[0]["reviewStatus"] == "pending"


def test_reject_with_blank_reason_is_422(owner, client):
    kind, oid = owner
    doc_id = _upload(client, kind, oid).json()["id"]
    r = client.post(
        f"/{kind}/{oid}/documents/{doc_id}/review",
        json={"reviewStatus": "rejected", "rejectionReason": "   "},
    )
    assert r.status_code == 422


def test_invalid_status_is_422(owner, client):
    kind, oid = owner
    doc_id = _upload(client, kind, oid).json()["id"]
    r = client.post(
        f"/{kind}/{oid}/documents/{doc_id}/review",
        json={"reviewStatus": "approved"},  # not a member of the enum
    )
    assert r.status_code == 422


def test_invalid_expiry_date_is_422(owner, client):
    kind, oid = owner
    doc_id = _upload(client, kind, oid).json()["id"]
    r = client.post(
        f"/{kind}/{oid}/documents/{doc_id}/review",
        json={"reviewStatus": "accepted", "expiryDate": "31-01-2030"},  # wrong format
    )
    assert r.status_code == 422


def test_accept_clears_stale_rejection_reason(owner, client):
    """Re-reviewing a rejected document as accepted drops the old reason."""
    kind, oid = owner
    doc_id = _upload(client, kind, oid).json()["id"]
    client.post(
        f"/{kind}/{oid}/documents/{doc_id}/review",
        json={"reviewStatus": "rejected", "rejectionReason": "blurry scan"},
    )
    out = client.post(
        f"/{kind}/{oid}/documents/{doc_id}/review",
        json={"reviewStatus": "accepted"},
    ).json()
    assert out["reviewStatus"] == "accepted"
    assert out["rejectionReason"] is None


def test_review_missing_owner_or_doc_is_404(client, auth_as):
    cust = _make_customer(client)
    # Unknown owner.
    assert (
        client.post(
            "/customers/nope/documents/whatever/review",
            json={"reviewStatus": "accepted"},
        ).status_code
        == 404
    )
    # Known owner, unknown document.
    assert (
        client.post(
            f"/customers/{cust}/documents/does-not-exist/review",
            json={"reviewStatus": "accepted"},
        ).status_code
        == 404
    )


def test_review_tenancy_guard(client, auth_as):
    c1 = _make_customer(client)
    doc_id = _upload(client, "customers", c1).json()["id"]
    c2 = _make_customer(client)
    # Same doc id under a different customer → 404 (no cross-owner review).
    r = client.post(
        f"/customers/{c2}/documents/{doc_id}/review",
        json={"reviewStatus": "accepted"},
    )
    assert r.status_code == 404


def test_review_ingest_role_forbidden(client, auth_as):
    cust = _make_customer(client)
    doc_id = _upload(client, "customers", cust).json()["id"]
    auth_as("svc", ("ingest",))  # feed-only machine role — rejected on the review route
    r = client.post(
        f"/customers/{cust}/documents/{doc_id}/review",
        json={"reviewStatus": "accepted"},
    )
    assert r.status_code == 403
