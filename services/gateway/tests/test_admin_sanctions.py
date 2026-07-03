"""Admin sanctions data-source status (issue #270).

yente is mocked via httpx.MockTransport (no network): the handler stubs both
GET /catalog and GET /healthz. Covers the response shape + dataset metadata, the
admin-only role floor (analyst/manager/auditor/ingest → 403, admin → 200), and
yente-unreachable → 503. The yente_client parsers (counts/dates) are unit-tested
directly.
"""

from __future__ import annotations

import httpx
import pytest

from app import yente_client
from app.config import settings
from app.main import app

# A realistic yente /catalog payload (5.3.0 shape): entity_count + last_export
# (ISO date), a composite `all` listing its members, and `default` carrying a
# source url. `demo_local_blacklist` has no last_export (static file) — exercises
# the None fall-back.
SAMPLE_CATALOG = {
    "yente_version": "5.3.0",
    "datasets": [
        {
            "name": "default",
            "title": "OpenSanctions Default",
            "entity_count": 4_900_000,
            "last_export": "2026-06-18T03:00:00Z",
            "url": "https://www.opensanctions.org/datasets/default/",
        },
        {
            "name": "demo_local_blacklist",
            "title": "Demo Local Blacklist (DEMO — fake entities)",
            "entity_count": 7,
            "url": None,
        },
        {
            "name": "all",
            "title": "All screening sources",
            "entity_count": 4_900_007,
            "last_export": "2026-06-18T03:00:00Z",
            "datasets": ["default", "demo_local_blacklist"],
        },
    ],
}


def _yente_handler(*, catalog=SAMPLE_CATALOG, healthz_status=200, catalog_status=200):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/catalog":
            if catalog_status != 200:
                return httpx.Response(catalog_status, json={"error": "boom"})
            return httpx.Response(200, json=catalog)
        if request.url.path == "/healthz":
            return httpx.Response(healthz_status, json={"status": "ok"})
        return httpx.Response(404)

    return handler


def _mock_yente(handler) -> None:
    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


# --- pure-parser unit tests --------------------------------------------------


def test_parse_catalog_normalizes_counts_dates_and_members():
    by_name = yente_client.parse_catalog(SAMPLE_CATALOG)
    assert by_name["default"]["entity_count"] == 4_900_000
    assert by_name["default"]["source_url"].startswith("https://")
    # ISO date → epoch-ms.
    assert by_name["default"]["last_export"] == 1_781_751_600_000
    # Static list: no export date.
    assert by_name["demo_local_blacklist"]["last_export"] is None
    assert by_name["all"]["composed_of"] == ["default", "demo_local_blacklist"]


def test_parse_catalog_count_fallbacks_and_missing():
    payload = {
        "datasets": [
            {"name": "a", "title": "A", "thing_count": "42"},  # numeric string
            {"name": "b", "title": "B", "things": {"Person": 3, "Company": 2}},  # dict
            {"name": "c", "title": "C"},  # no count at all
        ]
    }
    by_name = yente_client.parse_catalog(payload)
    assert by_name["a"]["entity_count"] == 42
    assert by_name["b"]["entity_count"] == 5
    assert by_name["c"]["entity_count"] is None


def test_to_epoch_ms_handles_version_and_epoch_forms():
    assert yente_client._to_epoch_ms("20240612") == 1_718_150_400_000
    assert yente_client._to_epoch_ms(1_700_000_000) == 1_700_000_000_000  # seconds → ms
    assert yente_client._to_epoch_ms(1_700_000_000_000) == 1_700_000_000_000  # ms passthrough
    assert yente_client._to_epoch_ms("not-a-date") is None
    assert yente_client._to_epoch_ms(None) is None


# --- route: shape + metadata -------------------------------------------------


def test_status_returns_dataset_metadata(client, auth_as):
    auth_as("admin1", ("admin",))
    _mock_yente(_yente_handler())
    res = client.get("/admin/sanctions/status")
    assert res.status_code == 200
    body = res.json()

    assert body["activeDataset"] == settings.yente_dataset  # "all" by default
    assert body["indexStatus"] == "ok"
    assert body["yenteVersion"] == "5.3.0"

    names = [d["name"] for d in body["datasets"]]
    assert names == ["default", "demo_local_blacklist", "all"]

    default = next(d for d in body["datasets"] if d["name"] == "default")
    assert default["entityCount"] == 4_900_000
    assert default["lastExport"] == 1_781_751_600_000
    assert default["sourceUrl"].startswith("https://")

    composite = next(d for d in body["datasets"] if d["name"] == "all")
    assert composite["composedOf"] == ["default", "demo_local_blacklist"]


def test_status_reports_managed_watchlist_counts(client, auth_as):
    # The lifespan seeds the demo watchlist; assert the pending-publish gap is
    # surfaced and equals the active managed count (M2 deferred).
    auth_as("admin1", ("admin",))
    _mock_yente(_yente_handler())
    body = client.get("/admin/sanctions/status").json()
    assert body["managedWatchlistCount"] >= 1
    assert body["managedWatchlistPendingPublish"] == body["managedWatchlistCount"]


def test_status_index_degraded_when_healthz_not_ok(client, auth_as):
    auth_as("admin1", ("admin",))
    _mock_yente(_yente_handler(healthz_status=503))
    body = client.get("/admin/sanctions/status").json()
    assert body["indexStatus"] == "degraded"


def test_status_dataset_appears_even_when_catalog_omits_it(client, auth_as):
    auth_as("admin1", ("admin",))
    # Catalog only knows `default`; the route still lists all three.
    skinny = {"datasets": [{"name": "default", "title": "OpenSanctions Default"}]}
    _mock_yente(_yente_handler(catalog=skinny))
    body = client.get("/admin/sanctions/status").json()
    names = [d["name"] for d in body["datasets"]]
    assert names == ["default", "demo_local_blacklist", "all"]
    missing = next(d for d in body["datasets"] if d["name"] == "all")
    assert missing["entityCount"] is None


# --- route: role floor -------------------------------------------------------


def test_status_requires_auth(client):
    # No auth override, AUTH_ENABLED on → 401.
    assert client.get("/admin/sanctions/status").status_code == 401


@pytest.mark.parametrize(
    "username,roles",
    [
        ("analyst1", ("analyst_l1",)),
        ("manager1", ("manager_l2",)),
        ("auditor1", ("auditor",)),
        ("feed", ("ingest",)),
    ],
)
def test_status_is_admin_only(client, auth_as, username, roles):
    auth_as(username, roles)
    _mock_yente(_yente_handler())
    res = client.get("/admin/sanctions/status")
    assert res.status_code == 403


# --- route: yente unreachable → 503 ------------------------------------------


def test_status_503_when_yente_unreachable(client, auth_as):
    auth_as("admin1", ("admin",))

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    _mock_yente(handler)
    res = client.get("/admin/sanctions/status")
    assert res.status_code == 503
    assert "unreachable" in res.json()["detail"].lower()


def test_status_503_when_catalog_http_errors(client, auth_as):
    auth_as("admin1", ("admin",))
    _mock_yente(_yente_handler(catalog_status=500))
    res = client.get("/admin/sanctions/status")
    assert res.status_code == 503


# --- route: refresh (issue #271) ---------------------------------------------


def test_refresh_records_audit_event_and_returns_202(client, auth_as):
    auth_as("admin1", ("admin",))
    res = client.post("/admin/sanctions/refresh")
    assert res.status_code == 202
    body = res.json()
    assert body["status"] == "requested"
    assert body["requestedBy"] == "admin1"
    assert body["requestedTs"] > 0
    # Honest copy: no instant live re-pull is promised.
    assert "restart" in body["message"].lower() or "reindex" in body["message"].lower()

    # The request is recorded as an immutable admin event the audit feed surfaces.
    events = client.get("/admin/events").json()
    assert any(e["action"] == "sanctions_refresh_requested" for e in events)


def test_refresh_stamp_surfaces_in_status(client, auth_as):
    auth_as("admin1", ("admin",))
    _mock_yente(_yente_handler())

    # Before any refresh, the last-requested fields are absent.
    before = client.get("/admin/sanctions/status").json()
    assert before["lastRefreshRequestedTs"] is None
    assert before["lastRefreshRequestedBy"] is None

    refresh = client.post("/admin/sanctions/refresh").json()

    after = client.get("/admin/sanctions/status").json()
    assert after["lastRefreshRequestedBy"] == "admin1"
    assert after["lastRefreshRequestedTs"] == refresh["requestedTs"]


def test_refresh_requires_auth(client):
    assert client.post("/admin/sanctions/refresh").status_code == 401


@pytest.mark.parametrize(
    "username,roles",
    [
        ("analyst1", ("analyst_l1",)),
        ("manager1", ("manager_l2",)),
        ("auditor1", ("auditor",)),
        ("feed", ("ingest",)),
    ],
)
def test_refresh_is_admin_only(client, auth_as, username, roles):
    auth_as(username, roles)
    res = client.post("/admin/sanctions/refresh")
    assert res.status_code == 403
