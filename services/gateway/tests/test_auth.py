"""Gateway JWT auth tests.

Tokens are signed with a locally-generated RSA key and validated against a
JWKS we inject into the cache — so these run with no Keycloak and no network.
"""

import time

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from jose import jwk, jwt
from jose.constants import ALGORITHMS

from app import auth as auth_module
from app.config import settings
from app.main import app

ISS = "http://localhost:8081/realms/aml-demo"
KID = "test-key-1"
ROTATED_KID = "test-key-2"


def _pem(key) -> bytes:
    return key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )


def _make_keypair(kid=KID):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pub_pem = key.public_key().public_bytes(
        serialization.Encoding.PEM,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    jwk_dict = jwk.construct(pub_pem, ALGORITHMS.RS256).to_dict()
    jwk_dict.update({"kid": kid, "use": "sig", "alg": "RS256"})
    return _pem(key), {"keys": [jwk_dict]}


@pytest.fixture
def rsa_keypair():
    return _make_keypair()


def make_token(
    priv_pem,
    *,
    iss=ISS,
    roles=("analyst_l1",),
    exp_delta=300,
    username="analyst1",
    kid=KID,
):
    now = int(time.time())
    claims = {
        "iss": iss,
        "sub": "u1",
        "preferred_username": username,
        "realm_access": {"roles": list(roles)},
        "iat": now,
        "exp": now + exp_delta,
    }
    return jwt.encode(claims, priv_pem, algorithm="RS256", headers={"kid": kid})


def _jwks_client(jwks, refreshes: list[httpx.Request] | None = None) -> httpx.AsyncClient:
    def handler(request):
        if refreshes is not None:
            refreshes.append(request)
        return httpx.Response(200, json=jwks)

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


@pytest.fixture
def auth_on(monkeypatch, rsa_keypair):
    priv, jwks = rsa_keypair
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "keycloak_issuer", ISS)
    monkeypatch.setattr(settings, "keycloak_audience", "")
    auth_module._jwks_cache["keys"] = jwks
    auth_module._jwks_cache["fetched_at"] = time.monotonic()
    yield priv
    auth_module.reset_jwks_cache()


def test_no_token_is_401(auth_on):
    with TestClient(app) as client:
        assert client.get("/me").status_code == 401
        assert client.post("/screen", json={"name": "X"}).status_code == 401


def test_new_data_routes_require_auth(auth_on):
    """Customer / transaction / alert routes are data routes — all need a token (ADR 0007)."""
    with TestClient(app) as client:
        assert client.get("/customers").status_code == 401
        assert client.post("/customers", json={"name": "X"}).status_code == 401
        assert client.get("/transactions").status_code == 401
        assert client.post("/transactions", json=[{"ref": "t1", "amount": 1}]).status_code == 401
        assert client.get("/alerts").status_code == 401
        assert client.get("/search?q=putin").status_code == 401
        assert client.get("/monitoring/rules").status_code == 401
        assert client.post("/monitoring/simulate", json={}).status_code == 401


def test_valid_token_allows_me_and_roles(auth_on):
    token = make_token(auth_on, roles=("analyst_l1", "auditor"))
    with TestClient(app) as client:
        r = client.get("/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 200
    body = r.json()
    assert body["username"] == "analyst1"
    assert set(body["roles"]) == {"analyst_l1", "auditor"}


def test_bad_signature_is_401(auth_on):
    other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    token = make_token(_pem(other))  # header kid matches JWKS, but signed by a different key
    refreshes = []

    with TestClient(app) as client:
        app.state.http = _jwks_client(auth_module._jwks_cache["keys"], refreshes)
        r = client.get("/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 401
    assert r.json()["detail"] == "invalid token"
    assert len(refreshes) == 0


def test_rotated_jwks_refreshes_once_and_accepts(auth_on):
    rotated_priv, rotated_jwks = _make_keypair(ROTATED_KID)
    token = make_token(rotated_priv, kid=ROTATED_KID)
    refreshes = []

    with TestClient(app) as client:
        app.state.http = _jwks_client(rotated_jwks, refreshes)
        r = client.get("/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 200
    assert r.json()["username"] == "analyst1"
    assert len(refreshes) == 1


def test_wrong_issuer_is_401(auth_on):
    token = make_token(auth_on, iss="http://evil.example/realms/x")
    refreshes = []
    with TestClient(app) as client:
        app.state.http = _jwks_client(auth_module._jwks_cache["keys"], refreshes)
        r = client.get("/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 401
    assert r.json()["detail"] == "invalid token"
    assert len(refreshes) == 0


def test_expired_token_is_401(auth_on):
    token = make_token(auth_on, exp_delta=-30)
    refreshes = []
    with TestClient(app) as client:
        app.state.http = _jwks_client(auth_module._jwks_cache["keys"], refreshes)
        r = client.get("/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 401
    assert r.json()["detail"] == "invalid token"
    assert len(refreshes) == 0


def test_refresh_fetch_failure_after_decode_error_is_401(auth_on):
    rotated_priv, _rotated_jwks = _make_keypair(ROTATED_KID)
    token = make_token(rotated_priv, kid=ROTATED_KID)
    refreshes = []

    def handler(request):
        refreshes.append(request)
        raise httpx.ConnectError("keycloak down", request=request)

    with TestClient(app, raise_server_exceptions=False) as client:
        app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        r = client.get("/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 401
    assert r.json()["detail"] == "invalid token"
    assert len(refreshes) == 1


def test_auth_disabled_uses_dev_user(monkeypatch):
    monkeypatch.setattr(settings, "auth_enabled", False)
    with TestClient(app) as client:
        r = client.get("/me")
    assert r.status_code == 200
    assert r.json()["username"] == "dev"


# --- role floor + ingest scoping (ADR 0008) -----------------------------------


def test_token_with_no_known_role_is_403_on_data_routes(auth_on):
    """Authentication alone is no longer enough: data routes need a known role."""
    token = make_token(auth_on, roles=())
    with TestClient(app) as client:
        h = {"Authorization": f"Bearer {token}"}
        assert client.get("/me", headers=h).status_code == 200  # own identity stays open
        assert client.get("/history", headers=h).status_code == 403
        assert client.get("/cases", headers=h).status_code == 403
        assert client.get("/customers", headers=h).status_code == 403
        assert client.get("/watchlist", headers=h).status_code == 403
        assert client.get("/monitoring/rules", headers=h).status_code == 403


def test_ingest_token_is_scoped_to_feed_routes(auth_on):
    """A service-account `ingest` token can push feeds — and do nothing else."""
    import httpx

    token = make_token(
        auth_on, roles=("ingest",), username="service-account-core-ingest"
    )
    with TestClient(app) as client:
        h = {"Authorization": f"Bearer {token}"}

        # Feed: transaction batch ingest works end-to-end.
        r = client.post("/transactions", json=[{"ref": "ing-1", "amount": 100}], headers=h)
        assert r.status_code == 200

        # Feeds that screen first pass the role gate too: with yente mocked to be
        # unreachable they reach the 502 (gate passed), never a 403.
        def handler(request):
            raise httpx.ConnectError("no yente in unit tests")

        app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        assert client.post("/screen", json={"name": "X"}, headers=h).status_code == 502
        assert client.post("/customers", json={"name": "X"}, headers=h).status_code == 502

        # Everything else is least-privilege: 403 across the board.
        assert client.get("/transactions", headers=h).status_code == 403
        assert client.get("/customers", headers=h).status_code == 403
        assert client.get("/history", headers=h).status_code == 403
        assert client.get("/cases", headers=h).status_code == 403
        assert client.post("/cases", json={}, headers=h).status_code == 403
        assert client.get("/alerts", headers=h).status_code == 403
        assert client.get("/watchlist", headers=h).status_code == 403
        assert client.get("/analytics/summary", headers=h).status_code == 403
        assert client.get("/admin/users", headers=h).status_code == 403
        assert client.get("/monitoring/rules", headers=h).status_code == 403
        assert client.post("/monitoring/simulate", json={}, headers=h).status_code == 403


def test_analyst_token_unaffected_by_role_floor(auth_on):
    token = make_token(auth_on, roles=("analyst_l1",))
    with TestClient(app) as client:
        h = {"Authorization": f"Bearer {token}"}
        assert client.get("/history", headers=h).status_code == 200
        assert client.get("/cases", headers=h).status_code == 200
