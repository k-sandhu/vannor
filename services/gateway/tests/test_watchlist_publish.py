"""Watchlist publish → yente FtM snapshot (issue #291, A5 / M2 bridge).

Covers:
* the **pure** export (``entries_to_ftm`` / ``serialize_ftm``) maps entries to
  valid line-delimited FtM entities matching the ``demo_local_blacklist`` shape;
* ``POST /admin/sanctions/publish`` writes the snapshot to (mocked) MinIO, records
  the immutable ``AdminEvent`` and returns the version + counts;
* ``GET /admin/sanctions/status`` reflects the last publish;
* the route is admin-gated (analyst/manager/auditor/ingest → 403) and surfaces a
  storage outage as 503;
* the honest reindex copy (no instant screenability).

yente is mocked via the same handler the sanctions-status tests use so the status
round-trip works without a live yente.
"""

from __future__ import annotations

import json

import pytest

from app import watchlist_publish
from app.config import settings
from app.models import WatchlistEntry

# Reuse the sanctions-status yente mock shape (catalog + healthz).
from tests.test_admin_sanctions import _mock_yente, _yente_handler


# --- pure export -------------------------------------------------------------


def _entry(**kw) -> WatchlistEntry:
    base = dict(
        id="wl-1",
        schema_="Person",
        name="Test Person",
        aliases=[],
        birth_date=None,
        nationality=None,
        id_number=None,
        passport_number=None,
        registration_number=None,
        address=None,
        topics=["sanction"],
        notes=None,
        status="active",
        source="manual",
        created_ts=1,
        created_by="x",
        updated_ts=1,
        updated_by="x",
    )
    base.update(kw)
    return WatchlistEntry(**base)


def test_entry_to_ftm_matches_local_blacklist_shape():
    e = _entry(
        id="demo-bl-001",
        name="Demo Watchlist Person",
        aliases=["Demo Watchlist Alias"],
        birth_date="1975-04-12",
        nationality="us",
        topics=["sanction"],
        notes="FAKE DEMO ENTITY",
    )
    ftm = watchlist_publish.entry_to_ftm(e)
    assert ftm["id"] == "demo-bl-001"
    assert ftm["schema"] == "Person"
    props = ftm["properties"]
    # FtM properties are multi-valued lists of strings.
    assert props["name"] == ["Demo Watchlist Person"]
    assert props["alias"] == ["Demo Watchlist Alias"]
    assert props["birthDate"] == ["1975-04-12"]
    assert props["nationality"] == ["us"]
    assert props["topics"] == ["sanction"]
    assert props["notes"] == ["FAKE DEMO ENTITY"]


def test_entry_to_ftm_drops_empty_fields_and_maps_identifiers():
    e = _entry(
        name="Acme Co",
        schema_="Company",
        aliases=[],  # empty → omitted
        topics=[],  # empty → omitted
        id_number="ID-9",
        passport_number="P-7",
        registration_number="REG-3",
        address="1 Main St",
    )
    props = watchlist_publish.entry_to_ftm(e)["properties"]
    assert "alias" not in props
    assert "topics" not in props
    assert "birthDate" not in props
    # Bank-grade identifiers map onto the FtM vocabulary.
    assert props["idNumber"] == ["ID-9"]
    assert props["passportNumber"] == ["P-7"]
    assert props["registrationNumber"] == ["REG-3"]
    assert props["address"] == ["1 Main St"]
    assert watchlist_publish.entry_to_ftm(e)["schema"] == "Company"


def test_serialize_ftm_is_line_delimited_valid_json():
    entries = [_entry(id="a", name="A"), _entry(id="b", name="B", nationality="iq")]
    blob = watchlist_publish.serialize_ftm(entries)
    text = blob.decode("utf-8")
    lines = text.splitlines()
    assert len(lines) == 2
    # Each line is a standalone JSON object yente can ingest.
    first = json.loads(lines[0])
    assert first["id"] == "a"
    assert json.loads(lines[1])["properties"]["nationality"] == ["iq"]
    # Newline-terminated file.
    assert text.endswith("\n")


def test_serialize_ftm_empty_is_empty_bytes():
    assert watchlist_publish.serialize_ftm([]) == b""


def test_serialize_ftm_preserves_non_ascii_names():
    blob = watchlist_publish.serialize_ftm([_entry(name="محمد")])
    # ensure_ascii=False keeps the UTF-8 bytes; round-trips back to the name.
    assert json.loads(blob.decode("utf-8").splitlines()[0])["properties"]["name"] == ["محمد"]


# --- publish endpoint --------------------------------------------------------


def test_publish_writes_snapshot_records_event_and_returns_version(
    client, auth_as, memory_storage
):
    auth_as("admin1", ("admin",))
    res = client.post("/admin/sanctions/publish")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "published"
    assert body["version"] > 0
    assert body["publishedTs"] == body["version"]
    assert body["publishedBy"] == "admin1"
    # The seeded demo list is published (3 entries).
    assert body["entryCount"] >= 1
    # Honest copy: no instant screenability promised.
    assert "reindex" in body["message"].lower() or "restart" in body["message"].lower()

    # The snapshot was written to the published bucket under the version key, and
    # its bytes are valid line-delimited FtM.
    assert body["key"].startswith(settings.minio_bucket_published + "/")
    stored = memory_storage.objects[body["key"]]
    first_line = stored.decode("utf-8").splitlines()[0]
    assert json.loads(first_line)["schema"] in ("Person", "Company")
    # A stable latest pointer is written too.
    assert f"{settings.minio_bucket_published}/latest.json" in memory_storage.objects

    # The publish is recorded as an immutable admin event the audit feed surfaces.
    events = client.get("/admin/events").json()
    assert any(e["action"] == "watchlist_published" for e in events)


def test_publish_stamp_surfaces_in_status(client, auth_as):
    auth_as("admin1", ("admin",))
    _mock_yente(_yente_handler())

    before = client.get("/admin/sanctions/status").json()
    assert before["lastPublishedTs"] is None
    assert before["lastPublishedVersion"] is None
    # Nothing published yet → the whole active set is pending.
    assert before["pendingPublish"] == before["managedWatchlistCount"]

    pub = client.post("/admin/sanctions/publish").json()

    after = client.get("/admin/sanctions/status").json()
    assert after["lastPublishedBy"] == "admin1"
    assert after["lastPublishedTs"] == pub["version"]
    assert after["lastPublishedVersion"] == pub["version"]
    assert after["publishedEntryCount"] == pub["entryCount"]
    # Active count now matches the snapshot → no pending change.
    assert after["pendingPublish"] == 0


def test_publish_then_edit_shows_pending_change(client, auth_as):
    auth_as("admin1", ("admin",))
    _mock_yente(_yente_handler())
    client.post("/admin/sanctions/publish")

    # Add a managed entry after publishing → the active set diverges from the
    # last snapshot, so a pending change is surfaced.
    auth_as("manager1", ("manager_l2",))
    add = client.post(
        "/watchlist",
        json={"name": "New Watch Person", "topics": ["sanction"]},
    )
    assert add.status_code in (200, 201)

    auth_as("admin1", ("admin",))
    after = client.get("/admin/sanctions/status").json()
    assert after["pendingPublish"] == 1


def test_publish_503_when_storage_unavailable(client, auth_as, memory_storage):
    auth_as("admin1", ("admin",))
    memory_storage.fail = True
    res = client.post("/admin/sanctions/publish")
    assert res.status_code == 503
    assert "storage" in res.json()["detail"].lower()


def test_publish_requires_auth(client):
    assert client.post("/admin/sanctions/publish").status_code == 401


@pytest.mark.parametrize(
    "username,roles",
    [
        ("analyst1", ("analyst_l1",)),
        ("manager1", ("manager_l2",)),
        ("auditor1", ("auditor",)),
        ("feed", ("ingest",)),
    ],
)
def test_publish_is_admin_only(client, auth_as, username, roles):
    auth_as(username, roles)
    res = client.post("/admin/sanctions/publish")
    assert res.status_code == 403
