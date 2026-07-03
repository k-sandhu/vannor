"""Structural role-floor walker (issue #364).

The auth invariant ("every data route requires a valid token AND a known
business role") was previously enforced per-feature by convention — each
author remembered to add 401/403 tests. This walker makes it structural: it
iterates ``app.routes`` and asserts, for every non-allowlisted HTTP route,

  * anonymous            → 401
  * valid token, NO role → 403

so the first community-contributed router that ships without the floor fails
the suite instead of shipping an unauthenticated data route. FastAPI resolves
security dependencies before body extraction, so a missing/invalid body never
masks the auth answer.
"""

import time

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from jose import jwk, jwt
from jose.constants import ALGORITHMS

from app import auth as auth_module
from app.config import settings
from app.main import app

ISS = "http://localhost:8081/realms/aml-demo"
KID = "walker-key-1"

# Routes that are INTENTIONALLY reachable without the business-role floor.
# Widening this list is a reviewable, deliberate act.
ALLOWLIST = {
    ("GET", "/health"),  # liveness — unauthenticated by design
    ("GET", "/health/ready"),  # readiness probe — unauthenticated by design
    ("GET", "/metrics"),  # own static-token gate (404 when unconfigured)
    ("GET", "/"),  # service info / route list — public by design
}

# Routes where a valid token with NO business role is still accepted (the
# role floor does not apply — identity endpoints).
NO_ROLE_OK = {
    ("GET", "/me"),  # any valid token may ask "who am I"
}


def _make_keypair():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pub_pem = key.public_key().public_bytes(
        serialization.Encoding.PEM,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    jwk_dict = jwk.construct(pub_pem, ALGORITHMS.RS256).to_dict()
    jwk_dict.update({"kid": KID, "use": "sig", "alg": "RS256"})
    priv_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    return priv_pem, {"keys": [jwk_dict]}


@pytest.fixture
def walker_auth_on(monkeypatch):
    priv, jwks = _make_keypair()
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "keycloak_issuer", ISS)
    monkeypatch.setattr(settings, "keycloak_audience", "")
    auth_module._jwks_cache["keys"] = jwks
    auth_module._jwks_cache["fetched_at"] = time.monotonic()
    yield priv
    auth_module.reset_jwks_cache()


def _token(priv_pem, roles: tuple[str, ...]) -> str:
    now = int(time.time())
    return jwt.encode(
        {
            "iss": ISS,
            "sub": "walker",
            "preferred_username": "walker",
            "realm_access": {"roles": list(roles)},
            "iat": now,
            "exp": now + 300,
        },
        priv_pem,
        algorithm="RS256",
        headers={"kid": KID},
    )


def _http_routes() -> list[tuple[str, str]]:
    """(method, concrete-path) for every APIRoute, path params synthesized."""
    out = []
    for route in app.routes:
        if not isinstance(route, APIRoute):
            continue  # websockets / mounts are out of scope
        path = route.path
        while "{" in path:
            start = path.index("{")
            end = path.index("}", start)
            path = path[:start] + "walker-test-id" + path[end + 1 :]
        for method in sorted(route.methods - {"HEAD", "OPTIONS"}):
            out.append((method, path))
    return out


def test_walker_sees_a_realistic_route_count():
    """Sanity: the walker actually walks the API (guards against a refactor
    that silently empties the route table it audits)."""
    assert len(_http_routes()) >= 60


def test_every_route_rejects_anonymous_callers(walker_auth_on):
    failures = []
    with TestClient(app) as client:
        for method, path in _http_routes():
            if (method, path) in ALLOWLIST:
                continue
            r = client.request(method, path)
            if r.status_code != 401:
                failures.append(f"{method} {path} -> {r.status_code} (expected 401)")
    assert failures == [], "\n".join(failures)


def test_every_data_route_rejects_tokens_without_a_business_role(walker_auth_on):
    """A valid JWT whose realm_access carries NO known business role must be
    403 on every data route (ADR 0008 role floor)."""
    token = _token(walker_auth_on, roles=("uma_authorization",))  # realm noise only
    headers = {"Authorization": f"Bearer {token}"}
    failures = []
    with TestClient(app) as client:
        for method, path in _http_routes():
            if (method, path) in ALLOWLIST or (method, path) in NO_ROLE_OK:
                continue
            r = client.request(method, path, headers=headers)
            if r.status_code != 403:
                failures.append(f"{method} {path} -> {r.status_code} (expected 403)")
    assert failures == [], "\n".join(failures)
