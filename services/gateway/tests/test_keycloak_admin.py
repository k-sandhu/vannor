"""Unit tests for the REAL Keycloak admin adapter (issue #364).

The route tests fake Keycloak at the boundary (``keycloak_admin._admin``), so the
actual HTTP adapter — token fetch + caching, status→exception mapping, the
role-grant whitelist, service-account hiding, and the session-revoke on disable
— had **zero** coverage; a security-lifecycle surface discoverable only against a
live realm. Here the Keycloak REST API is an ``httpx.MockTransport`` (the repo's
established adapter-test pattern), no network.
"""

import inspect

import httpx
import pytest

from app.config import settings
from app.keycloak_admin import (
    ASSIGNABLE_ROLES,
    KeycloakAdmin,
    KeycloakAdminConflict,
    KeycloakAdminError,
    KeycloakAdminNotFound,
    KeycloakAdminUnavailable,
)

REALM = settings.keycloak_realm
USER_ID = "u-123"


def _adapter(handler) -> KeycloakAdmin:
    """A KeycloakAdmin whose HTTP client is a MockTransport router."""
    adapter = KeycloakAdmin()
    adapter._http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return adapter


@pytest.fixture
def configured(monkeypatch):
    monkeypatch.setattr(settings, "keycloak_admin_client_secret", "s3cret")


# --- configuration gate --------------------------------------------------------


async def test_unavailable_when_secret_missing(monkeypatch):
    monkeypatch.setattr(settings, "keycloak_admin_client_secret", "")
    adapter = _adapter(lambda r: httpx.Response(500))
    assert adapter.available is False
    with pytest.raises(KeycloakAdminUnavailable):
        await adapter.list_users()
    with pytest.raises(KeycloakAdminUnavailable):
        await adapter.check_admin_token()


# --- token fetch + caching -----------------------------------------------------


async def test_token_is_fetched_once_and_reused(configured):
    calls = {"token": 0, "users": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/openid-connect/token"):
            calls["token"] += 1
            return httpx.Response(200, json={"access_token": "tok", "expires_in": 300})
        calls["users"] += 1
        # Assert the bearer token from the fetch is actually attached.
        assert request.headers.get("Authorization") == "Bearer tok"
        return httpx.Response(200, json=[])

    adapter = _adapter(handler)
    await adapter.list_users()
    await adapter.list_users()
    assert calls["token"] == 1  # cached across calls
    assert calls["users"] == 2


async def test_token_endpoint_failure_maps_to_admin_error(configured):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/openid-connect/token"):
            return httpx.Response(503, json={"error": "down"})
        return httpx.Response(200, json=[])

    with pytest.raises(KeycloakAdminError):
        await _adapter(handler).list_users()


async def test_check_admin_token_bypasses_cache(configured):
    calls = {"token": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/openid-connect/token")
        calls["token"] += 1
        return httpx.Response(200, json={"access_token": "tok", "expires_in": 300})

    adapter = _adapter(handler)
    await adapter.check_admin_token()
    await adapter.check_admin_token()
    assert calls["token"] == 2  # the health probe never caches (fresh each time)


# --- status → exception mapping ------------------------------------------------


def _with_token(handler):
    def wrapped(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/openid-connect/token"):
            return httpx.Response(200, json={"access_token": "tok", "expires_in": 300})
        return handler(request)

    return wrapped


async def test_create_user_conflict_maps_to_409(configured):
    adapter = _adapter(
        _with_token(lambda r: httpx.Response(409, json={"errorMessage": "exists"}))
    )
    with pytest.raises(KeycloakAdminConflict):
        await adapter.create_user(
            username="dupe",
            email=None,
            first_name=None,
            last_name=None,
            temporary_password="x",
            roles=[],
        )


async def test_get_user_404_returns_none(configured):
    adapter = _adapter(_with_token(lambda r: httpx.Response(404)))
    assert await adapter.get_user(USER_ID) is None


async def test_set_enabled_404_maps_to_not_found(configured):
    adapter = _adapter(_with_token(lambda r: httpx.Response(404)))
    with pytest.raises(KeycloakAdminNotFound):
        await adapter.set_enabled(USER_ID, False)


async def test_network_error_maps_to_admin_error(configured):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/openid-connect/token"):
            return httpx.Response(200, json={"access_token": "tok", "expires_in": 300})
        raise httpx.ConnectError("boom")

    with pytest.raises(KeycloakAdminError):
        await _adapter(handler).list_users()


async def test_unexpected_5xx_maps_to_admin_error(configured):
    adapter = _adapter(_with_token(lambda r: httpx.Response(500)))
    with pytest.raises(KeycloakAdminError):
        await adapter.list_users()


# --- business behavior ---------------------------------------------------------


async def test_list_users_hides_service_accounts_and_shapes_roles(configured):
    @_with_token
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/users"):
            return httpx.Response(
                200,
                json=[
                    {"id": "u1", "username": "analyst1", "enabled": True},
                    {"id": "svc", "username": "service-account-core-ingest", "enabled": True},
                ],
            )
        if path.endswith("/role-mappings/realm"):
            # includes a non-assignable role that must be filtered out
            return httpx.Response(
                200,
                json=[{"name": "analyst_l1"}, {"name": "uma_authorization"}],
            )
        return httpx.Response(200, json=[])

    users = await _adapter(handler).list_users()
    assert [u["username"] for u in users] == ["analyst1"]  # service account hidden
    assert users[0]["roles"] == ["analyst_l1"]  # non-assignable role dropped


async def test_set_roles_rejects_roles_absent_from_the_realm(configured):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/roles"):
            # realm advertises only analyst_l1 — manager_l2 is "missing"
            return httpx.Response(200, json=[{"id": "r1", "name": "analyst_l1"}])
        return httpx.Response(200, json=[])

    with pytest.raises(KeycloakAdminError) as exc:
        await _adapter(_with_token(handler)).set_roles(USER_ID, ["analyst_l1", "manager_l2"])
    assert "manager_l2" in str(exc.value)


async def test_set_roles_computes_add_and_remove_diff(configured):
    posted: dict = {"add": None, "remove": None}

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/roles"):
            return httpx.Response(
                200,
                json=[{"id": f"r-{n}", "name": n} for n in ASSIGNABLE_ROLES],
            )
        if path.endswith("/role-mappings/realm"):
            if request.method == "GET":
                return httpx.Response(200, json=[{"name": "auditor"}])  # current
            names = [r["name"] for r in (request.read() and __import__("json").loads(request.read()))]
            if request.method == "POST":
                posted["add"] = names
            elif request.method == "DELETE":
                posted["remove"] = names
            return httpx.Response(204)
        if path.endswith(f"/users/{USER_ID}"):
            return httpx.Response(200, json={"id": USER_ID, "username": "x", "enabled": True})
        return httpx.Response(200, json=[])

    await _adapter(_with_token(handler)).set_roles(USER_ID, ["analyst_l1"])
    # auditor -> analyst_l1: add analyst_l1, remove auditor.
    assert posted["add"] == ["analyst_l1"]
    assert posted["remove"] == ["auditor"]


async def test_set_enabled_false_revokes_sessions(configured):
    hits: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/logout"):
            hits.append("logout")
            return httpx.Response(204)
        if path.endswith(f"/users/{USER_ID}"):
            return httpx.Response(200, json={"id": USER_ID, "username": "x", "enabled": False})
        if path.endswith("/role-mappings/realm"):
            return httpx.Response(200, json=[])
        return httpx.Response(204)

    await _adapter(_with_token(handler)).set_enabled(USER_ID, False)
    assert hits == ["logout"]  # offboarding ends sessions immediately


# --- drift guard: the fake must match the real adapter's surface ---------------


# The user-lifecycle operations the /admin/users routes invoke on the adapter —
# exactly the surface the fake stands in for (health probes like
# check_admin_token are used by the health board, not the routes, so they are
# out of scope for the route double).
_ROUTE_OPERATIONS = ("list_users", "get_user", "create_user", "set_enabled", "set_roles")


def test_fake_admin_matches_real_adapter_operation_signatures():
    """The route tests rely on FakeKeycloakAdmin standing in for KeycloakAdmin.
    Pin the route-invoked operation surface so the fake can't rot away from the
    real one (a fake that satisfies routes while the adapter drifts is the
    classic trap). Each operation must exist on the real adapter (guards a typo
    in this list) and on the fake, with matching parameter names."""
    from tests.test_admin_users import FakeKeycloakAdmin

    def param_names(cls, method):
        return {
            p.name
            for p in inspect.signature(getattr(cls, method)).parameters.values()
            if p.name != "self"
        }

    for name in _ROUTE_OPERATIONS:
        assert inspect.iscoroutinefunction(getattr(KeycloakAdmin, name, None)), (
            f"real adapter is missing operation {name!r}"
        )
        assert inspect.iscoroutinefunction(getattr(FakeKeycloakAdmin, name, None)), (
            f"FakeKeycloakAdmin is missing operation {name!r}"
        )
        real_params = param_names(KeycloakAdmin, name)
        fake_params = param_names(FakeKeycloakAdmin, name)
        assert real_params == fake_params, (
            f"param drift on {name}: real={sorted(real_params)} fake={sorted(fake_params)}"
        )
