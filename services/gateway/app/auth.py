"""Keycloak JWT validation for the gateway.

Validates RS256 access tokens against the realm JWKS. The JWKS fetch URL is
decoupled from the expected issuer so the gateway can reach Keycloak on the
internal compose network (keycloak:8080) while tokens are minted with a
browser-facing issuer (localhost:8081). See config.py.
"""

from __future__ import annotations

import time

import httpx
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from jose import JWTError, jwt

from .config import settings

_bearer = HTTPBearer(auto_error=False)

# Simple process-local JWKS cache.
_jwks_cache: dict = {"keys": None, "fetched_at": 0.0}
_JWKS_TTL = 3600.0

# A permissive stub identity used only when auth_enabled is False (dev/test).
_DEV_USER = {
    "sub": "dev-user",
    "preferred_username": "dev",
    "realm_access": {"roles": ["analyst_l1", "manager_l2", "auditor", "admin"]},
}


def reset_jwks_cache() -> None:
    _jwks_cache["keys"] = None
    _jwks_cache["fetched_at"] = 0.0


async def _get_jwks(client: httpx.AsyncClient, *, force_refresh: bool = False) -> dict:
    now = time.monotonic()
    if (
        force_refresh
        or _jwks_cache["keys"] is None
        or (now - _jwks_cache["fetched_at"]) > _JWKS_TTL
    ):
        resp = await client.get(settings.resolved_jwks_url, timeout=10.0)
        resp.raise_for_status()
        _jwks_cache["keys"] = resp.json()
        _jwks_cache["fetched_at"] = now
    return _jwks_cache["keys"]


def _decode_token(token: str, jwks: dict, options: dict) -> dict:
    return jwt.decode(
        token,
        jwks,
        algorithms=["RS256"],
        issuer=settings.keycloak_issuer,
        audience=settings.keycloak_audience or None,
        options=options,
    )


def _token_kid(token: str) -> str | None:
    try:
        kid = jwt.get_unverified_header(token).get("kid")
    except JWTError:
        return None
    return kid if isinstance(kid, str) and kid else None


def _jwks_has_kid(jwks: dict, kid: str | None) -> bool:
    if not kid:
        return False
    return any(k.get("kid") == kid for k in jwks.get("keys", []) if isinstance(k, dict))


def _invalid_token_error() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="invalid token",
        headers={"WWW-Authenticate": "Bearer"},
    )


async def verify_token(token: str, client: httpx.AsyncClient) -> dict:
    """Verify signature, issuer and expiry; return the token claims."""
    jwks = await _get_jwks(client)
    options = {"verify_aud": bool(settings.keycloak_audience)}
    try:
        return _decode_token(token, jwks, options)
    except JWTError as decode_error:
        # Keycloak rotation publishes a token with a new ``kid`` before our cache
        # expires. Only refresh for that missing-key case; expired/wrong-issuer
        # tokens should not fan out into a JWKS fetch per invalid request.
        if _jwks_has_kid(jwks, _token_kid(token)):
            raise _invalid_token_error() from decode_error
        try:
            refreshed_jwks = await _get_jwks(client, force_refresh=True)
            return _decode_token(token, refreshed_jwks, options)
        except (JWTError, httpx.HTTPError) as retry_error:
            raise _invalid_token_error() from retry_error


def roles_of(claims: dict) -> list[str]:
    return list((claims.get("realm_access") or {}).get("roles") or [])


async def require_user(
    request: Request,
    creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> dict:
    """FastAPI dependency: require a valid Keycloak access token."""
    if not settings.auth_enabled:
        return _DEV_USER
    if creds is None or not creds.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="missing bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return await verify_token(creds.credentials, request.app.state.http)


def require_role(*allowed: str):
    """Dependency factory: require at least one of the given realm roles."""

    async def _dep(user: dict = Depends(require_user)) -> dict:
        if not settings.auth_enabled:
            return user
        if not set(allowed) & set(roles_of(user)):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"requires one of roles: {', '.join(allowed)}",
            )
        return user

    return _dep


# --- role floor (ADR 0008) -----------------------------------------------------
# Authentication alone is not enough on data routes: the caller must hold at
# least one *known* role. Human/console roles get everything an authenticated
# user could reach before; the `ingest` service-account role is accepted only on
# the feed routes (POST /screen, /customers, /transactions) — least privilege
# for machine-to-machine data feeds. `/me` stays open to any valid token (it
# echoes the caller's own identity); `/health` stays unauthenticated.

USER_ROLES: tuple[str, ...] = ("analyst_l1", "manager_l2", "auditor", "admin")
INGEST_ROLE = "ingest"

require_user_role = require_role(*USER_ROLES)
require_feed_role = require_role(*USER_ROLES, INGEST_ROLE)
