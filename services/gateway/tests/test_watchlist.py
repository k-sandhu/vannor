"""Watchlist management: seed, CRUD, RBAC, audit, and bulk CSV import."""

import asyncio

from sqlalchemy import select

from app.config import settings
from app.db import SessionLocal
from app.models import WatchlistChange

MANAGER = ("manager1", ("manager_l2", "analyst_l1"))

NEW_ENTRY = {
    "schema": "Person",
    "name": "Test Subject One",
    "aliases": ["T. Subject"],
    "birthDate": "1990",
    "nationality": "us",
    "topics": ["sanction"],
    "notes": "added in test",
}


def _changes(entry_id: str, type_: str) -> int:
    async def _q() -> int:
        async with SessionLocal() as s:
            rows = (
                await s.scalars(
                    select(WatchlistChange).where(
                        WatchlistChange.entry_id == entry_id,
                        WatchlistChange.type == type_,
                    )
                )
            ).all()
            return len(rows)

    return asyncio.run(_q())


def _csv(text: str) -> dict:
    return {"file": ("entries.csv", text.encode("utf-8"), "text/csv")}


# --- seed --------------------------------------------------------------------


def test_seed_present_on_fresh_db(client, auth_as):
    entries = client.get("/watchlist").json()
    ids = {e["id"] for e in entries}
    assert {"demo-bl-001", "demo-bl-002", "demo-bl-003"} <= ids
    assert all(e["status"] == "active" for e in entries)


# --- RBAC + CRUD -------------------------------------------------------------


def test_non_manager_cannot_create_but_can_view(client, auth_as):
    assert client.get("/watchlist").status_code == 200  # analyst1 (default)
    r = client.post("/watchlist", json=NEW_ENTRY)
    assert r.status_code == 403


def test_manager_creates_entry_with_audit(client, auth_as):
    auth_as(*MANAGER)
    r = client.post("/watchlist", json=NEW_ENTRY)
    assert r.status_code == 201, r.text
    entry = r.json()
    assert entry["name"] == "Test Subject One"
    assert entry["createdBy"] == "manager1"
    assert _changes(entry["id"], "created") == 1
    # Now visible in the active list.
    names = {e["name"] for e in client.get("/watchlist").json()}
    assert "Test Subject One" in names


def test_duplicate_explicit_id_is_409(client, auth_as):
    auth_as(*MANAGER)
    payload = {**NEW_ENTRY, "id": "demo-bl-001"}
    assert client.post("/watchlist", json=payload).status_code == 409


def test_edit_and_deactivate(client, auth_as):
    auth_as(*MANAGER)
    eid = client.post("/watchlist", json=NEW_ENTRY).json()["id"]

    r = client.patch(f"/watchlist/{eid}", json={"name": "Renamed Subject", "nationality": "sy"})
    assert r.status_code == 200
    assert r.json()["name"] == "Renamed Subject"
    assert r.json()["nationality"] == "sy"
    assert _changes(eid, "updated") == 1

    r = client.post(f"/watchlist/{eid}/deactivate")
    assert r.status_code == 200
    assert r.json()["status"] == "inactive"
    # Default (active) list excludes it; status=all includes it.
    active_ids = {e["id"] for e in client.get("/watchlist").json()}
    assert eid not in active_ids
    all_ids = {e["id"] for e in client.get("/watchlist?status=all").json()}
    assert eid in all_ids


def test_patch_missing_entry_404(client, auth_as):
    auth_as(*MANAGER)
    assert client.patch("/watchlist/nope", json={"name": "x"}).status_code == 404


def test_non_manager_cannot_edit_or_deactivate(client, auth_as):
    # default actor is analyst1 (no manager role)
    assert client.patch("/watchlist/demo-bl-001", json={"name": "x"}).status_code == 403
    assert client.post("/watchlist/demo-bl-001/deactivate").status_code == 403


def test_edit_can_clear_nullable_fields(client, auth_as):
    """An explicit null clears a nullable field; omitted fields stay; name is protected."""
    auth_as(*MANAGER)
    eid = client.post("/watchlist", json=NEW_ENTRY).json()["id"]
    r = client.patch(f"/watchlist/{eid}", json={"nationality": None, "notes": None})
    assert r.status_code == 200
    body = r.json()
    assert body["nationality"] is None
    assert body["notes"] is None
    assert body["birthDate"] == "1990"  # not sent → unchanged
    # name is non-nullable: a stray null is ignored, never wipes the value.
    r2 = client.patch(f"/watchlist/{eid}", json={"name": None})
    assert r2.status_code == 200
    assert r2.json()["name"] == "Test Subject One"


def test_list_search_and_status_filter(client, auth_as):
    auth_as(*MANAGER)
    client.post("/watchlist", json={**NEW_ENTRY, "name": "Zztop Unique"})
    res = client.get("/watchlist?q=zztop").json()
    assert [e["name"] for e in res] == ["Zztop Unique"]
    client.post("/watchlist/demo-bl-002/deactivate")
    active = {e["id"] for e in client.get("/watchlist?status=active").json()}
    inactive = {e["id"] for e in client.get("/watchlist?status=inactive").json()}
    assert "demo-bl-002" in inactive
    assert "demo-bl-002" not in active


# --- bulk CSV import ---------------------------------------------------------

GOOD_CSV = (
    "name,schema,birthDate,nationality,aliases,topics,notes\n"
    "Imported Alpha,Person,1970,us,Al;Alpha,sanction,first\n"
    "Imported Beta,Company,,us,,sanction,second\n"
)


def test_import_dry_run_does_not_insert_but_archives_file(client, auth_as, memory_storage):
    auth_as(*MANAGER)
    before = len(client.get("/watchlist").json())
    r = client.post("/watchlist/import", files=_csv(GOOD_CSV))  # commit defaults to false
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["committed"] is False
    assert body["totalRows"] == 2
    assert body["valid"] == 2
    assert body["rejected"] == 0
    # Nothing inserted on a dry-run.
    assert len(client.get("/watchlist").json()) == before
    # Raw file archived to object storage (provenance) under the imports bucket.
    assert any(
        k.startswith(f"{settings.minio_bucket_imports}/") and k.endswith("original.csv")
        for k in memory_storage.objects
    )


def test_import_commit_inserts_and_records_batch(client, auth_as):
    auth_as(*MANAGER)
    r = client.post("/watchlist/import?commit=true", files=_csv(GOOD_CSV))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["committed"] is True and body["valid"] == 2
    names = {e["name"] for e in client.get("/watchlist").json()}
    assert {"Imported Alpha", "Imported Beta"} <= names
    # The batch is recorded for provenance.
    imports = client.get("/watchlist/imports").json()
    assert any(i["id"] == body["batchId"] and i["committed"] for i in imports)


def test_import_rejects_bad_rows(client, auth_as):
    auth_as(*MANAGER)
    csv = (
        "name,schema\n"
        "Valid Person,Person\n"
        ",Person\n"            # missing name
        "Bad Schema,Spaceship\n"  # unknown schema
    )
    body = client.post("/watchlist/import", files=_csv(csv)).json()
    assert body["totalRows"] == 3
    assert body["valid"] == 1
    assert body["rejected"] == 2
    rejected = [p for p in body["preview"] if not p["ok"]]
    assert len(rejected) == 2
    assert any("name is required" in p["errors"][0] for p in rejected)


def test_import_flags_duplicates(client, auth_as):
    auth_as(*MANAGER)
    # demo-bl-001 already exists (seed); the second row dupes within the file.
    csv = (
        "id,name,schema\n"
        "demo-bl-001,Dupe Of Seed,Person\n"
        "dup-x,First,Person\n"
        "dup-x,Second,Person\n"
    )
    body = client.post("/watchlist/import", files=_csv(csv)).json()
    assert body["valid"] == 3
    assert body["duplicates"] == 2  # seed dup + within-file dup


def test_import_bad_header_is_422(client, auth_as):
    auth_as(*MANAGER)
    r = client.post("/watchlist/import", files=_csv("foo,bar\n1,2\n"))
    assert r.status_code == 422


def test_import_requires_manager(client, auth_as):
    # default analyst1 cannot import
    r = client.post("/watchlist/import", files=_csv(GOOD_CSV))
    assert r.status_code == 403


def test_import_storage_outage_is_503(client, auth_as, memory_storage):
    auth_as(*MANAGER)
    memory_storage.fail = True
    r = client.post("/watchlist/import", files=_csv(GOOD_CSV))
    assert r.status_code == 503


def test_import_commit_upserts_existing_seed(client, auth_as):
    auth_as(*MANAGER)
    csv = "id,name,schema,topics\ndemo-bl-001,Renamed Seed,Person,sanction;role.pep\n"
    body = client.post("/watchlist/import?commit=true", files=_csv(csv)).json()
    assert body["valid"] == 1
    assert body["duplicates"] == 1  # collides with the seed entry
    rows = client.get("/watchlist?q=demo-bl-001").json()
    e = next(x for x in rows if x["id"] == "demo-bl-001")
    assert e["name"] == "Renamed Seed"
    assert e["source"].startswith("csv:")
    assert "role.pep" in e["topics"]


def test_import_idless_rows_generate_ids(client, auth_as):
    auth_as(*MANAGER)
    before = len(client.get("/watchlist").json())
    csv = "name,schema\nNo Id One,Person\nNo Id Two,Person\n"
    body = client.post("/watchlist/import?commit=true", files=_csv(csv)).json()
    assert body["valid"] == 2
    assert body["duplicates"] == 0
    assert len(client.get("/watchlist").json()) == before + 2


def test_import_byte_cap_413(client, auth_as):
    from app.config import settings

    auth_as(*MANAGER)
    orig = settings.watchlist_import_max_bytes
    settings.watchlist_import_max_bytes = 5
    try:
        assert client.post("/watchlist/import", files=_csv(GOOD_CSV)).status_code == 413
    finally:
        settings.watchlist_import_max_bytes = orig


def test_import_row_cap_413(client, auth_as):
    from app.config import settings

    auth_as(*MANAGER)
    orig = settings.watchlist_import_max_rows
    settings.watchlist_import_max_rows = 1
    try:
        csv = "name,schema\nA,Person\nB,Person\n"  # 2 rows > cap of 1
        assert client.post("/watchlist/import?commit=true", files=_csv(csv)).status_code == 413
    finally:
        settings.watchlist_import_max_rows = orig
