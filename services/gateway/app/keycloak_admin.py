"""Keycloak admin REST adapter — the ONLY place that talks to Keycloak's admin API.

Mirrors the ``yente_client`` adapter rule (AGENTS.md): provider-specific code
stays behind this boundary so Keycloak remains replaceable. Authentication is
**client credentials** on a confidential service-account client
(``gateway-admin``) whose service account holds least-privilege
realm-management roles (manage-users / view-users / query-users / view-realm)
— never the master-realm bootstrap admin. See ADR 0008.

Error contract (routes translate):
- not configured (empty secret)  -> :class:`KeycloakAdminUnavailable` -> 503
- entity missing                  -> :class:`KeycloakAdminNotFound`    -> 404
- conflict (e.g. username taken)  -> :class:`KeycloakAdminConflict`    -> 409
- network / upstream failure      -> :class:`KeycloakAdminError`       -> 502

Never logs or returns credentials/tokens (invariant 4).
"""

from __future__ import annotations

import time

import httpx

from .config import settings

# The business roles this surface may grant. Everything else (Keycloak
# built-ins, realm-management composites) is refused — assigning those would be
# a privilege escalation through the admin API.
ASSIGNABLE_ROLES: tuple[str, ...] = (
    "analyst_l1",
    "manager_l2",
    "auditor",
    "admin",
    "ingest",
)


class KeycloakAdminError(Exception):
    """Keycloak unreachable or returned an unexpected status (route -> 502)."""


class KeycloakAdminUnavailable(Exception):
    """Adapter not configured — no client secret in the environment (route -> 503)."""


class KeycloakAdminNotFound(Exception):
    """Target user does not exist (route -> 404)."""


class KeycloakAdminConflict(Exception):
    """Keycloak rejected the change as a conflict, e.g. duplicate username (route -> 409)."""


class KeycloakAdmin:
    """Thin async wrapper over the Keycloak admin REST API for one realm."""

    def __init__(self) -> None:
        self._http: httpx.AsyncClient | None = None
        self._token = ""
        self._token_exp = 0.0

    @property
    def available(self) -> bool:
        return bool(settings.keycloak_admin_client_secret)

    def _client(self) -> httpx.AsyncClient:
        # Lazy, process-lifetime client (same pattern as storage.py's MinIO).
        if self._http is None:
            self._http = httpx.AsyncClient(timeout=settings.request_timeout)
        return self._http

    @property
    def _base(self) -> str:
        return settings.resolved_keycloak_internal_url

    async def _fetch_token(self) -> tuple[str, float]:
        """One client-credentials token round-trip against Keycloak.

        Returns ``(access_token, expires_in_seconds)``; raises
        :class:`KeycloakAdminError` on any transport/HTTP failure. The caller owns
        caching — :meth:`_admin_token` caches the result, the health probe
        (:meth:`check_admin_token`) deliberately does not."""
        try:
            resp = await self._client().post(
                f"{self._base}/realms/{settings.keycloak_realm}/protocol/openid-connect/token",
                data={
                    "grant_type": "client_credentials",
                    "client_id": settings.keycloak_admin_client_id,
                    "client_secret": settings.keycloak_admin_client_secret,
                },
            )
            resp.raise_for_status()
        except httpx.HTTPError as e:
            # Deliberately terse: no response bodies, no credentials.
            raise KeycloakAdminError(
                f"cannot obtain keycloak admin token ({type(e).__name__})"
            ) from e
        body = resp.json()
        return body["access_token"], float(body.get("expires_in", 60))

    async def _admin_token(self) -> str:
        if not self.available:
            raise KeycloakAdminUnavailable(
                "keycloak admin client is not configured (set KEYCLOAK_ADMIN_CLIENT_SECRET)"
            )
        now = time.monotonic()
        if self._token and now < self._token_exp:
            return self._token
        token, expires_in = await self._fetch_token()
        self._token = token
        self._token_exp = now + max(30.0, expires_in - 30.0)
        return self._token

    async def check_admin_token(self) -> None:
        """Best-effort liveness probe of the client-credentials **admin** path —
        the dependency behind ``/admin/users`` and case assignment
        (``/cases/assignees``, ``/cases/{id}/assign``). Used by the System Health
        board (``observability.check_keycloak_admin``).

        Forces a **fresh** token fetch (bypassing the cache) so the board reflects
        current reality, and raises exactly what the real admin calls would —
        :class:`KeycloakAdminUnavailable` when unconfigured,
        :class:`KeycloakAdminError` when the token endpoint is unreachable or
        rejects the service-account credentials. Issues no admin request and
        mutates no user state; the probe token is never cached."""
        if not self.available:
            raise KeycloakAdminUnavailable(
                "keycloak admin client is not configured (set KEYCLOAK_ADMIN_CLIENT_SECRET)"
            )
        await self._fetch_token()

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json: object | None = None,
        params: dict | None = None,
    ) -> httpx.Response:
        token = await self._admin_token()
        try:
            resp = await self._client().request(
                method,
                f"{self._base}/admin/realms/{settings.keycloak_realm}{path}",
                json=json,
                params=params,
                headers={"Authorization": f"Bearer {token}"},
            )
        except httpx.RequestError as e:
            raise KeycloakAdminError(f"cannot reach keycloak ({type(e).__name__})") from e
        if resp.status_code == 404:
            raise KeycloakAdminNotFound("user not found in keycloak")
        if resp.status_code == 409:
            raise KeycloakAdminConflict("keycloak reports a conflict (username/email already exists)")
        if resp.status_code >= 400:
            raise KeycloakAdminError(f"keycloak admin API returned {resp.status_code}")
        return resp

    # --- shaping ----------------------------------------------------------------

    @staticmethod
    def _to_user(raw: dict, roles: list[str]) -> dict:
        return {
            "id": raw.get("id", ""),
            "username": raw.get("username", ""),
            "email": raw.get("email"),
            "first_name": raw.get("firstName"),
            "last_name": raw.get("lastName"),
            "enabled": bool(raw.get("enabled", True)),
            "roles": roles,
            "created_ts": raw.get("createdTimestamp"),
        }

    async def _roles_of(self, user_id: str) -> list[str]:
        resp = await self._request("GET", f"/users/{user_id}/role-mappings/realm")
        return sorted(r["name"] for r in resp.json() if r.get("name") in ASSIGNABLE_ROLES)

    async def _assignable_role_reps(self) -> dict[str, dict]:
        resp = await self._request("GET", "/roles")
        return {
            r["name"]: {"id": r["id"], "name": r["name"]}
            for r in resp.json()
            if r.get("name") in ASSIGNABLE_ROLES
        }

    # --- operations --------------------------------------------------------------

    async def list_users(self, q: str | None = None, max_results: int = 200) -> list[dict]:
        params: dict = {"max": max_results, "briefRepresentation": "false"}
        if q:
            params["search"] = q
        resp = await self._request("GET", "/users", params=params)
        users: list[dict] = []
        for raw in resp.json():
            # Machine identities (service accounts) are managed via the realm
            # import / Keycloak console, not this screen.
            if (raw.get("username") or "").startswith("service-account-"):
                continue
            users.append(self._to_user(raw, await self._roles_of(raw["id"])))
        return users

    async def get_user(self, user_id: str) -> dict | None:
        try:
            raw = (await self._request("GET", f"/users/{user_id}")).json()
        except KeycloakAdminNotFound:
            return None
        return self._to_user(raw, await self._roles_of(user_id))

    async def create_user(
        self,
        *,
        username: str,
        email: str | None,
        first_name: str | None,
        last_name: str | None,
        temporary_password: str,
        roles: list[str],
    ) -> dict:
        payload: dict = {
            "username": username,
            "enabled": True,
            "emailVerified": True,
            # Force a password change at first sign-in.
            "requiredActions": ["UPDATE_PASSWORD"],
            "credentials": [
                {"type": "password", "value": temporary_password, "temporary": True}
            ],
        }
        if email:
            payload["email"] = email
        if first_name:
            payload["firstName"] = first_name
        if last_name:
            payload["lastName"] = last_name
        resp = await self._request("POST", "/users", json=payload)
        # Keycloak returns the new user's id only in the Location header.
        user_id = resp.headers.get("location", "").rstrip("/").rsplit("/", 1)[-1]
        if not user_id:
            raise KeycloakAdminError("keycloak did not return the created user's id")
        if roles:
            return await self.set_roles(user_id, roles)
        user = await self.get_user(user_id)
        if user is None:
            raise KeycloakAdminError("created user vanished from keycloak")
        return user

    async def set_enabled(self, user_id: str, enabled: bool) -> dict:
        await self._request("PUT", f"/users/{user_id}", json={"enabled": enabled})
        if not enabled:
            # Offboarding ends access NOW: revoke every active session rather
            # than waiting out the access-token lifespan.
            await self._request("POST", f"/users/{user_id}/logout")
        user = await self.get_user(user_id)
        if user is None:
            raise KeycloakAdminNotFound("user not found in keycloak")
        return user

    async def set_roles(self, user_id: str, roles: list[str]) -> dict:
        reps = await self._assignable_role_reps()
        missing = [r for r in roles if r not in reps]
        if missing:
            raise KeycloakAdminError(
                f"realm is missing expected roles: {', '.join(missing)}"
            )
        current = await self._roles_of(user_id)
        to_add = [reps[r] for r in roles if r not in current]
        to_remove = [reps[r] for r in current if r not in roles]
        if to_add:
            await self._request("POST", f"/users/{user_id}/role-mappings/realm", json=to_add)
        if to_remove:
            await self._request(
                "DELETE", f"/users/{user_id}/role-mappings/realm", json=to_remove
            )
        user = await self.get_user(user_id)
        if user is None:
            raise KeycloakAdminNotFound("user not found in keycloak")
        return user


# Process-local singleton; tests swap `_admin` for a fake (same pattern as
# storage._storage).
_admin: KeycloakAdmin | None = None


def get_admin() -> KeycloakAdmin:
    global _admin
    if _admin is None:
        _admin = KeycloakAdmin()
    return _admin


def get_keycloak_admin() -> KeycloakAdmin:
    """FastAPI dependency wrapper."""
    return get_admin()
