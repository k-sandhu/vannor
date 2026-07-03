"""Admin: system & dependency health dashboard (issue #38).

The route aggregates per-dependency probes (DB, yente, Elasticsearch-via-yente,
MinIO, Keycloak/JWKS, the assistant provider config, and the migration head) into
``{overall, dependencies[], checkedTs}`` where ``overall`` is the worst status.

Network-touching dependencies (yente + Keycloak/JWKS) are mocked via
``httpx.MockTransport`` — the same pattern as the sanctions test — so no real
yente/Keycloak is needed. Storage is the in-memory double from conftest. Covers
the full-dependency shape, ``overall`` degrading/downing when a dep is mocked
unhealthy, the never-500 contract, and the admin-only role floor (analyst → 403).
"""

from __future__ import annotations

import httpx
import pytest

from app import keycloak_admin
from app.config import settings
from app.main import app

# A JWKS payload with one signing key — what check_keycloak expects when
# AUTH_ENABLED is on (the test default). yente /healthz returns a 200 ok body.
_JWKS_OK = {"keys": [{"kid": "k1", "kty": "RSA", "alg": "RS256", "n": "x", "e": "AQAB"}]}


def _handler(*, yente_status=200, yente_body=None, jwks_status=200, jwks_body=None):
    """Build a MockTransport handler for yente /healthz + the realm JWKS URL."""
    body = yente_body if yente_body is not None else {"status": "ok"}

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/healthz":
            return httpx.Response(yente_status, json=body)
        if path.endswith("/certs"):  # the realm JWKS endpoint
            return httpx.Response(
                jwks_status, json=jwks_body if jwks_body is not None else _JWKS_OK
            )
        return httpx.Response(404)

    return handler


def _mock(handler) -> None:
    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


class _FakeAdmin:
    """Stand-in for the Keycloak admin adapter, exposing only what the health
    probe duck-types: ``available`` + ``check_admin_token()``. Lets a test drive
    the admin-token path to ok / down / unconfigured independently of JWKS."""

    def __init__(self, *, available: bool, error: Exception | None = None) -> None:
        self._available = available
        self._error = error
        self.calls = 0

    @property
    def available(self) -> bool:
        return self._available

    async def check_admin_token(self) -> None:
        self.calls += 1
        if self._error is not None:
            raise self._error


def _by_name(body: dict) -> dict[str, dict]:
    return {d["name"]: d for d in body["dependencies"]}


# --- shape: all dependencies present, healthy stack → overall ok -------------


def test_health_lists_every_dependency(client, auth_as):
    auth_as("admin1", ("admin",))
    _mock(_handler())
    res = client.get("/admin/system/health")
    assert res.status_code == 200
    body = res.json()

    deps = _by_name(body)
    assert set(deps) == {
        "database",
        "yente",
        "elasticsearch",
        "minio",
        "keycloak",
        "keycloak-admin",
        "assistant",
        "migrations",
    }
    assert body["checkedTs"] > 0
    # Every dependency carries the contract fields.
    for dep in body["dependencies"]:
        assert dep["status"] in ("ok", "degraded", "down")
        assert isinstance(dep["detail"], str) and dep["detail"]


def test_healthy_stack_reports_ok_core(client, auth_as):
    auth_as("admin1", ("admin",))
    _mock(_handler())
    body = client.get("/admin/system/health").json()
    deps = _by_name(body)

    # DB (SQLite), yente, ES-via-yente, MinIO (memory double), Keycloak, migrations
    # are all healthy in the test stack.
    assert deps["database"]["status"] == "ok"
    assert deps["yente"]["status"] == "ok"
    assert deps["elasticsearch"]["status"] == "ok"
    assert deps["minio"]["status"] == "ok"
    assert deps["keycloak"]["status"] == "ok"
    # The test DB is migrated to head by the reset_db fixture.
    assert deps["migrations"]["status"] == "ok"
    # I/O checks record a latency; the assistant config check does not.
    assert deps["database"]["latencyMs"] is not None
    assert deps["assistant"]["latencyMs"] is None


# --- overall = worst dependency ----------------------------------------------


def test_overall_down_when_yente_unreachable(client, auth_as):
    auth_as("admin1", ("admin",))

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/certs"):
            return httpx.Response(200, json=_JWKS_OK)
        raise httpx.ConnectError("connection refused")  # yente down

    _mock(handler)
    body = client.get("/admin/system/health").json()
    deps = _by_name(body)
    assert deps["yente"]["status"] == "down"
    assert body["overall"] == "down"


def test_overall_degraded_when_yente_index_error(client, auth_as):
    # yente is up (200) but reports an unhealthy index → ES degraded, no `down`.
    auth_as("admin1", ("admin",))
    _mock(_handler(yente_body={"status": "error"}))
    body = client.get("/admin/system/health").json()
    deps = _by_name(body)
    assert deps["elasticsearch"]["status"] == "degraded"
    assert body["overall"] == "degraded"


def test_overall_down_when_storage_unavailable(client, auth_as, memory_storage):
    auth_as("admin1", ("admin",))
    memory_storage.fail = True  # MinIO outage → down (degrades cleanly)
    _mock(_handler())
    body = client.get("/admin/system/health").json()
    deps = _by_name(body)
    assert deps["minio"]["status"] == "down"
    assert "disabled" in deps["minio"]["detail"]
    assert body["overall"] == "down"


def test_keycloak_down_when_jwks_unreachable(client, auth_as):
    auth_as("admin1", ("admin",))

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/healthz":
            return httpx.Response(200, json={"status": "ok"})
        raise httpx.ConnectError("connection refused")  # JWKS down

    _mock(handler)
    body = client.get("/admin/system/health").json()
    deps = _by_name(body)
    assert deps["keycloak"]["status"] == "down"
    assert body["overall"] == "down"


# --- keycloak admin REST path: orthogonal to JWKS ----------------------------


def test_keycloak_admin_down_even_when_jwks_healthy(client, auth_as, monkeypatch):
    """The bug this fixes: JWKS (token *verification*) is healthy so the
    ``keycloak`` row reads ``ok``, but the client-credentials *admin* path is
    down — so ``/admin/users`` and case assignment 502 behind a green board. The
    distinct ``keycloak-admin`` row must surface that (``down``) and drag
    ``overall`` down."""
    auth_as("admin1", ("admin",))
    fake = _FakeAdmin(
        available=True,
        error=keycloak_admin.KeycloakAdminError("token endpoint refused"),
    )
    monkeypatch.setattr(keycloak_admin, "_admin", fake)
    _mock(_handler())  # yente + JWKS both healthy
    body = client.get("/admin/system/health").json()
    deps = _by_name(body)
    assert deps["keycloak"]["status"] == "ok"  # JWKS verification fine
    assert deps["keycloak-admin"]["status"] == "down"  # admin token path down
    assert body["overall"] == "down"
    assert fake.calls == 1  # the probe actually exercised the token path


def test_keycloak_admin_ok_when_token_fetch_succeeds(client, auth_as, monkeypatch):
    auth_as("admin1", ("admin",))
    fake = _FakeAdmin(available=True)
    monkeypatch.setattr(keycloak_admin, "_admin", fake)
    _mock(_handler())
    body = client.get("/admin/system/health").json()
    deps = _by_name(body)
    assert deps["keycloak-admin"]["status"] == "ok"
    assert deps["keycloak-admin"]["latencyMs"] is not None  # the probe did I/O


def test_keycloak_admin_degraded_when_unconfigured(client, auth_as, monkeypatch):
    """Unconfigured (the dev/test default) is a normal optional state → degraded,
    not a false ``down`` and no network probe."""
    auth_as("admin1", ("admin",))
    fake = _FakeAdmin(available=False)
    monkeypatch.setattr(keycloak_admin, "_admin", fake)
    _mock(_handler())
    body = client.get("/admin/system/health").json()
    deps = _by_name(body)
    assert deps["keycloak-admin"]["status"] == "degraded"
    assert "configured" in deps["keycloak-admin"]["detail"].lower()
    assert fake.calls == 0  # short-circuits before touching the network
    assert body["overall"] in ("ok", "degraded")  # optional path never forces down


async def test_check_keycloak_admin_is_independent_of_auth_enabled(monkeypatch):
    """Direct unit test: the probe reports ``down`` on a failed token fetch even
    with ``AUTH_ENABLED=false`` — admin-token health is gated by the
    service-account secret, not the request-auth toggle (the JWKS check, by
    contrast, short-circuits to ok when auth is disabled)."""
    monkeypatch.setattr(settings, "auth_enabled", False, raising=False)
    fake = _FakeAdmin(
        available=True,
        error=keycloak_admin.KeycloakAdminError("connect error"),
    )
    from app import observability

    result = await observability.check_keycloak_admin(fake)
    assert result.status == "down"
    assert fake.calls == 1


def test_assistant_degraded_when_unconfigured(client, auth_as):
    # No OPENROUTER_API_KEY in tests (conftest pops it) → the assistant config
    # check is degraded (informational), and that alone never forces `down`.
    auth_as("admin1", ("admin",))
    _mock(_handler())
    body = client.get("/admin/system/health").json()
    deps = _by_name(body)
    assert deps["assistant"]["status"] == "degraded"
    assert body["overall"] in ("ok", "degraded")  # not down on the optional feature


def test_assistant_ok_when_key_configured(client, auth_as, monkeypatch):
    auth_as("admin1", ("admin",))
    monkeypatch.setattr(settings, "openrouter_api_key", "test-key", raising=False)
    monkeypatch.setattr(settings, "assistant_enabled", True, raising=False)
    _mock(_handler())
    body = client.get("/admin/system/health").json()
    deps = _by_name(body)
    assert deps["assistant"]["status"] == "ok"
    # The detail names the endpoint host but never the key.
    assert "test-key" not in deps["assistant"]["detail"]


def test_never_500_when_everything_is_down(client, auth_as):
    # Every network dependency raises; the board must still return 200 with the
    # failures in the body (best-effort, never fails the request).
    auth_as("admin1", ("admin",))

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    _mock(handler)
    res = client.get("/admin/system/health")
    assert res.status_code == 200
    assert res.json()["overall"] == "down"


# --- role floor --------------------------------------------------------------


def test_health_requires_auth(client):
    assert client.get("/admin/system/health").status_code == 401


@pytest.mark.parametrize(
    "username,roles",
    [
        ("analyst1", ("analyst_l1",)),
        ("manager1", ("manager_l2",)),
        ("auditor1", ("auditor",)),
        ("feed", ("ingest",)),
    ],
)
def test_health_is_admin_only(client, auth_as, username, roles):
    auth_as(username, roles)
    _mock(_handler())
    res = client.get("/admin/system/health")
    assert res.status_code == 403
