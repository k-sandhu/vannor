"""Screen route tests. yente is mocked via httpx.MockTransport — no network."""

import asyncio

import httpx
import pytest
from fastapi.testclient import TestClient

from app import yente_client
from app.auth import require_user
from app.config import settings
from app.main import app
from app.schemas import ScreenRequest, ScreenResponse

# These tests exercise the screening/proxy logic, not auth — bypass the auth
# dependency with a stub analyst. Auth itself is covered in test_auth.py.
_STUB_USER = {"preferred_username": "tester", "realm_access": {"roles": ["analyst_l1"]}}


@pytest.fixture(autouse=True)
def _bypass_auth():
    app.dependency_overrides[require_user] = lambda: _STUB_USER
    yield
    app.dependency_overrides.pop(require_user, None)

SAMPLE_YENTE_RESPONSE = {
    "responses": {
        "q1": {
            "status": 200,
            "results": [
                {
                    "id": "Q7747",
                    "caption": "Vladimir Putin",
                    "schema": "Person",
                    "score": 0.95,
                    "match": True,
                    "datasets": ["default"],
                    "properties": {"topics": ["role.pep", "sanction"]},
                },
                {
                    "id": "demo-bl-001",
                    "caption": "Demo Watchlist Person",
                    "schema": "Person",
                    "score": 0.88,
                    "match": False,
                    "datasets": ["demo_local_blacklist"],
                    "properties": {"topics": ["sanction"]},
                },
            ],
        }
    }
}


def test_build_match_payload_includes_optional_fields():
    req = ScreenRequest(name="Vladimir Putin", birth_date="1952", nationality="ru")
    payload = yente_client.build_match_payload(req)
    props = payload["queries"]["q1"]["properties"]
    assert props["name"] == ["Vladimir Putin"]
    assert props["birthDate"] == ["1952"]
    assert props["nationality"] == ["ru"]
    assert payload["queries"]["q1"]["schema"] == "Person"


def test_build_match_payload_maps_bank_identifiers_to_ftm_properties():
    req = ScreenRequest(
        name="Demo Watchlist Person",
        id_number="19750412123",
        passport_number="A1234567",
        registration_number="REG-99",
        country="us",
        address="12 Market St, Metro City",
    )
    props = yente_client.build_match_payload(req)["queries"]["q1"]["properties"]
    assert props["idNumber"] == ["19750412123"]
    assert props["passportNumber"] == ["A1234567"]
    assert props["registrationNumber"] == ["REG-99"]
    assert props["country"] == ["us"]
    assert props["address"] == ["12 Market St, Metro City"]


def test_build_match_payload_omits_blank_identifiers():
    req = ScreenRequest(name="Jane Doe")
    props = yente_client.build_match_payload(req)["queries"]["q1"]["properties"]
    assert set(props) == {"name"}


def test_parse_results_maps_global_and_local_hits():
    hits = yente_client.parse_results(SAMPLE_YENTE_RESPONSE)
    assert len(hits) == 2
    assert hits[0].score == 0.95
    assert hits[0].schema_ == "Person"
    assert "demo_local_blacklist" in hits[1].datasets
    assert "sanction" in hits[1].topics


def test_parse_results_passes_through_scalar_properties_only():
    payload = {
        "responses": {
            "q1": {
                "results": [
                    {
                        "id": "Q1",
                        "caption": "Test Person",
                        "schema": "Person",
                        "score": 0.9,
                        "match": True,
                        "datasets": ["default"],
                        "properties": {
                            "alias": ["Testy", "T. Person"],
                            "birthDate": ["1970"],
                            # Nested-entity property must be dropped (not list[str]).
                            "associates": [{"id": "Q2", "schema": "Person"}],
                        },
                    }
                ]
            }
        }
    }
    hit = yente_client.parse_results(payload)[0]
    assert hit.properties["alias"] == ["Testy", "T. Person"]
    assert hit.properties["birthDate"] == ["1970"]
    assert "associates" not in hit.properties  # nested entities are skipped


def test_screen_route_end_to_end_mocked():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/match/all"
        return httpx.Response(200, json=SAMPLE_YENTE_RESPONSE)

    with TestClient(app) as client:
        # Replace the lifespan-created client with one backed by a mock transport.
        app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        r = client.post("/screen", json={"name": "Vladimir Putin", "birth_date": "1952"})

    assert r.status_code == 200
    body = r.json()
    assert body["dataset"] == "all"
    assert body["total"] == 2
    assert body["hits"][0]["caption"] == "Vladimir Putin"


def test_screen_route_502_when_yente_unreachable():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    with TestClient(app) as client:
        app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        r = client.post("/screen", json={"name": "Nobody"})

    assert r.status_code == 502


def test_screen_route_502_when_yente_returns_non_json_body():
    """A 200 with a non-JSON body (a misconfigured proxy / captive gateway / LB
    error page) must map to 502, not a 500 — and must not escape the yente
    boundary as an unhandled ValueError (issue #359, F4)."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="<html><body>502 Bad Gateway</body></html>")

    with TestClient(app) as client:
        app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        r = client.post("/screen", json={"name": "Nobody"})

    assert r.status_code == 502


# --- dataset-narrowing floor (issue #149 / G1, AGENTS.md invariant #1) ---------
# A caller must not be able to screen a NARROWER list than the configured
# `all` dataset (= OpenSanctions default + the local blacklist). Honouring a
# caller-supplied `dataset="default"` would silently drop the local blacklist —
# a sanctions false-negative by construction. The floor is enforced in
# `yente_client.screen()`: normal screening always uses settings.yente_dataset.


def test_screen_route_ignores_narrower_dataset_override():
    """POST /screen with dataset="default" still screens the configured `all`."""
    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        return httpx.Response(200, json=SAMPLE_YENTE_RESPONSE)

    with TestClient(app) as client:
        app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        r = client.post(
            "/screen",
            json={"name": "Demo Watchlist Person", "dataset": "default"},
        )

    assert r.status_code == 200
    # The narrower override was ignored: yente was queried on the `all` index ...
    assert seen["path"] == "/match/all"
    # ... and the echoed dataset reflects what was actually screened.
    assert r.json()["dataset"] == "all"


def test_screen_route_local_blacklist_subject_still_hits():
    """The known local-blacklist demo subject still returns a hit via `all`,
    even when the caller tries to narrow to `default` (which would drop it)."""

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/match/all"
        return httpx.Response(200, json=SAMPLE_YENTE_RESPONSE)

    with TestClient(app) as client:
        app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        r = client.post(
            "/screen",
            json={"name": "Demo Watchlist Person", "dataset": "default"},
        )

    assert r.status_code == 200
    hits = r.json()["hits"]
    local = [h for h in hits if "demo_local_blacklist" in h["datasets"]]
    assert local, "local-blacklist subject must still hit via the `all` floor"
    assert local[0]["caption"] == "Demo Watchlist Person"


def test_screen_unit_pins_configured_dataset_over_request_override():
    """yente_client.screen() screens the configured dataset, never a narrower
    caller override — the single convergence point for the floor."""

    async def _run() -> ScreenResponse:
        seen: dict[str, str] = {}

        def handler(request: httpx.Request) -> httpx.Response:
            seen["path"] = request.url.path
            return httpx.Response(200, json=SAMPLE_YENTE_RESPONSE)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as ac:
            req = ScreenRequest(name="Demo Watchlist Person", dataset="default")
            result = await yente_client.screen(req, ac)
        assert seen["path"] == f"/match/{settings.yente_dataset}"
        return result

    result = asyncio.run(_run())
    assert result.dataset == settings.yente_dataset == "all"
