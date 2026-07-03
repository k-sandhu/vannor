"""Client/KYC document upload — customer + case (ADR 0014).

Covers the shared upload/list/download path for both attach points: happy path
(+ audit event), the validation rejections (413 oversize / 415 bad-or-spoofed
mime / 422 bad doc_type), the RBAC floor (ingest 403 / unauthenticated 401),
the tenancy guard on download, missing-owner 404, and the storage-down 503.

yente is mocked (onboarding screens before a customer exists); object storage is
the in-memory double from conftest.
"""

import httpx
import pytest

from app.auth import require_user
from app.config import settings
from app.main import app

# Minimal byte payloads whose magic bytes match the declared type.
PDF = b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 24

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


@pytest.fixture(params=["customers", "cases"])
def owner(request, client, auth_as):
    """Yields (kind, id) for both attach points so each test runs against both."""
    oid = _make_customer(client) if request.param == "customers" else _make_case(client)
    return request.param, oid


def _upload(client, kind, oid, *, name="passport.pdf", data=PDF, ctype="application/pdf", doc_type="passport"):
    return client.post(
        f"/{kind}/{oid}/documents",
        files={"file": (name, data, ctype)},
        data={"doc_type": doc_type},
    )


def test_upload_lists_and_downloads(owner, client):
    kind, oid = owner
    r = _upload(client, kind, oid)
    assert r.status_code == 201, r.text
    doc = r.json()
    assert doc["docType"] == "passport"
    assert doc["filename"] == "passport.pdf"
    assert doc["contentType"] == "application/pdf"
    assert doc["sizeBytes"] == len(PDF)
    assert doc["sha256"]
    assert doc["uploadedBy"] == "analyst1"
    assert "objectKey" not in doc  # internal storage layout never exposed

    listing = client.get(f"/{kind}/{oid}/documents").json()
    assert [d["id"] for d in listing] == [doc["id"]]

    dl = client.get(f"/{kind}/{oid}/documents/{doc['id']}")
    assert dl.status_code == 200
    assert dl.content == PDF
    assert dl.headers["content-disposition"].startswith("inline")
    assert dl.headers["content-type"].startswith("application/pdf")

    # The upload appended an immutable audit event on the owner.
    events = client.get(f"/{kind}/{oid}").json()["events"]
    assert any(e["type"] == "document" for e in events)


@pytest.mark.parametrize("name,data,ctype", [("id.png", PNG, "image/png"), ("id.jpg", JPEG, "image/jpeg")])
def test_image_types_accepted(client, auth_as, name, data, ctype):
    oid = _make_customer(client)
    r = _upload(client, "customers", oid, name=name, data=data, ctype=ctype, doc_type="id")
    assert r.status_code == 201, r.text
    assert r.json()["contentType"] == ctype


def test_oversize_rejected(owner, client, monkeypatch):
    kind, oid = owner
    monkeypatch.setattr(settings, "document_max_bytes", len(PDF) - 1)
    r = _upload(client, kind, oid)
    assert r.status_code == 413
    assert client.get(f"/{kind}/{oid}/documents").json() == []


def test_disallowed_type_rejected(owner, client):
    kind, oid = owner
    r = _upload(client, kind, oid, name="notes.txt", data=b"hello world", ctype="text/plain", doc_type="other")
    assert r.status_code == 415
    assert client.get(f"/{kind}/{oid}/documents").json() == []


def test_spoofed_content_type_rejected(owner, client):
    kind, oid = owner
    # PNG bytes declared as a PDF — the magic-byte sniff catches the mismatch.
    r = _upload(client, kind, oid, name="fake.pdf", data=PNG, ctype="application/pdf", doc_type="other")
    assert r.status_code == 415


def test_bad_doc_type_rejected(owner, client):
    kind, oid = owner
    r = _upload(client, kind, oid, doc_type="selfie")
    assert r.status_code == 422


def test_ingest_role_forbidden(client, auth_as):
    # Upload one doc as a normal analyst so the read routes have something to hit.
    cust = _make_customer(client)
    doc_id = _upload(client, "customers", cust).json()["id"]
    case = _make_case(client)
    auth_as("svc", ("ingest",))  # feed-only machine role — rejected on EVERY document route
    # upload (both owners)
    assert _upload(client, "customers", cust).status_code == 403
    assert _upload(client, "cases", case).status_code == 403
    # read: list + download — the "ingest rejected" floor must hold on GET too
    assert client.get(f"/customers/{cust}/documents").status_code == 403
    assert client.get(f"/customers/{cust}/documents/{doc_id}").status_code == 403
    assert client.get(f"/cases/{case}/documents").status_code == 403


def test_download_header_safe_for_quote_and_non_ascii_filenames(client, auth_as):
    """A crafted/non-ASCII filename must not break (or 500) the download header."""
    oid = _make_customer(client)
    # embedded double-quote (would break a naive quoted-string) + Arabic ("ملف" = file),
    # which is not latin-1-encodable and would otherwise 500 in the response header.
    name = 'ev"il ملف.pdf'
    doc_id = client.post(
        f"/customers/{oid}/documents",
        files={"file": (name, PDF, "application/pdf")},
        data={"doc_type": "other"},
    ).json()["id"]

    dl = client.get(f"/customers/{oid}/documents/{doc_id}")
    assert dl.status_code == 200  # no 500 from a non-ASCII header value
    cd = dl.headers["content-disposition"]
    assert cd.startswith("inline")
    assert "filename*=UTF-8''" in cd  # RFC 5987 form carries the real (encoded) name
    assert cd.count('"') == 2  # exactly the fallback's quotes — no injected quote leaked
    assert dl.headers["x-content-type-options"] == "nosniff"


def test_unauthenticated_rejected(client, auth_as):
    oid = _make_customer(client)
    app.dependency_overrides.pop(require_user, None)  # drop the test auth override
    assert client.get(f"/customers/{oid}/documents").status_code == 401


def test_missing_owner_404(client, auth_as):
    assert _upload(client, "customers", "nope").status_code == 404
    assert client.get("/customers/nope/documents").status_code == 404
    assert client.get("/cases/nope/documents").status_code == 404


def test_download_tenancy_guard(client, auth_as):
    c1 = _make_customer(client)
    doc_id = _upload(client, "customers", c1).json()["id"]
    c2 = _make_customer(client)
    # Same doc id under a different customer → 404 (no cross-owner read).
    assert client.get(f"/customers/{c2}/documents/{doc_id}").status_code == 404
    # Wrong owner kind → 404 too.
    assert client.get(f"/cases/{c1}/documents/{doc_id}").status_code == 404
    # Unknown doc id under the right owner → 404.
    assert client.get(f"/customers/{c1}/documents/does-not-exist").status_code == 404


def test_storage_unavailable_returns_503(client, auth_as, memory_storage):
    oid = _make_customer(client)
    memory_storage.fail = True
    r = _upload(client, "customers", oid)
    assert r.status_code == 503
