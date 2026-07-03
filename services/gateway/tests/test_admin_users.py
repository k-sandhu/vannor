"""Admin user-lifecycle endpoint tests (ADR 0008, issue #84).

Keycloak is faked at the adapter boundary (``keycloak_admin._admin``) — these
tests exercise the admin role gate, the append-only audit trail, and the
route↔adapter contract, not Keycloak itself (the live suite covers that).
"""

import pytest

from app import keycloak_admin


class FakeKeycloakAdmin:
    """In-memory stand-in honouring the KeycloakAdmin contract."""

    def __init__(self) -> None:
        self.users: dict[str, dict] = {}
        self.logged_out: list[str] = []
        self._seq = 0

    # -- test helpers ----------------------------------------------------------
    def seed(self, username: str, roles: list[str], enabled: bool = True) -> str:
        self._seq += 1
        uid = f"u{self._seq}"
        self.users[uid] = {
            "id": uid,
            "username": username,
            "email": f"{username}@demo-aml.local",
            "first_name": None,
            "last_name": None,
            "enabled": enabled,
            "roles": sorted(roles),
            "created_ts": 1_700_000_000_000 + self._seq,
        }
        return uid

    # -- adapter contract ------------------------------------------------------
    @property
    def available(self) -> bool:
        return True

    async def list_users(self, q: str | None = None, max_results: int = 200) -> list[dict]:
        users = [dict(u) for u in self.users.values()]
        if q:
            users = [u for u in users if q.lower() in u["username"].lower()]
        return users[:max_results]

    async def get_user(self, user_id: str) -> dict | None:
        u = self.users.get(user_id)
        return dict(u) if u else None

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
        if any(u["username"] == username for u in self.users.values()):
            raise keycloak_admin.KeycloakAdminConflict(f"user '{username}' already exists")
        uid = self.seed(username, roles)
        self.users[uid].update(
            {"email": email, "first_name": first_name, "last_name": last_name}
        )
        return dict(self.users[uid])

    async def set_enabled(self, user_id: str, enabled: bool) -> dict:
        if user_id not in self.users:
            raise keycloak_admin.KeycloakAdminNotFound("no such user")
        self.users[user_id]["enabled"] = enabled
        if not enabled:
            self.logged_out.append(user_id)
        return dict(self.users[user_id])

    async def set_roles(self, user_id: str, roles: list[str]) -> dict:
        if user_id not in self.users:
            raise keycloak_admin.KeycloakAdminNotFound("no such user")
        self.users[user_id]["roles"] = sorted(roles)
        return dict(self.users[user_id])


@pytest.fixture
def fake_kc(monkeypatch):
    fake = FakeKeycloakAdmin()
    monkeypatch.setattr(keycloak_admin, "_admin", fake)
    yield fake


NEW_USER = {
    "username": "analyst9",
    "email": "analyst9@demo-aml.local",
    "firstName": "Nadia",
    "lastName": "New",
    "temporaryPassword": "S3cret-temp-pass",
    "roles": ["analyst_l1"],
}


# --- role gate (negative tests first — invariant 5) ---------------------------


@pytest.mark.parametrize("role", ["analyst_l1", "manager_l2", "auditor"])
def test_admin_routes_403_for_non_admin(client, auth_as, fake_kc, role):
    auth_as("notadmin", (role,))
    uid = fake_kc.seed("victim1", ["analyst_l1"])
    assert client.get("/admin/users").status_code == 403
    assert client.post("/admin/users", json=NEW_USER).status_code == 403
    assert client.post(f"/admin/users/{uid}/disable").status_code == 403
    assert client.post(f"/admin/users/{uid}/enable").status_code == 403
    assert (
        client.put(f"/admin/users/{uid}/roles", json={"roles": ["auditor"]}).status_code
        == 403
    )
    assert client.get("/admin/events").status_code == 403


def test_admin_routes_401_without_token(client, fake_kc, monkeypatch):
    # No auth_as override: the real bearer path runs, and a missing token is
    # rejected before any JWKS fetch.
    from app.config import settings

    monkeypatch.setattr(settings, "auth_enabled", True)
    assert client.get("/admin/users").status_code == 401
    assert client.get("/admin/events").status_code == 401


# --- lifecycle flows (admin) ---------------------------------------------------


def test_list_users_as_admin(client, auth_as, fake_kc):
    auth_as("admin1", ("admin",))
    fake_kc.seed("analyst1", ["analyst_l1"])
    fake_kc.seed("manager1", ["analyst_l1", "manager_l2"])
    r = client.get("/admin/users")
    assert r.status_code == 200
    body = r.json()
    assert {u["username"] for u in body} == {"analyst1", "manager1"}
    m = next(u for u in body if u["username"] == "manager1")
    assert m["roles"] == ["analyst_l1", "manager_l2"]
    assert m["enabled"] is True


def test_onboard_user_creates_audits_and_never_echoes_password(client, auth_as, fake_kc):
    auth_as("admin1", ("admin",))
    r = client.post("/admin/users", json=NEW_USER)
    assert r.status_code == 201
    body = r.json()
    assert body["username"] == "analyst9"
    assert body["roles"] == ["analyst_l1"]
    # The temp password must never round-trip in the response…
    assert NEW_USER["temporaryPassword"] not in r.text
    assert "password" not in {k.lower() for k in body}

    # …nor land in the audit trail.
    ev = client.get("/admin/events").json()
    assert ev[0]["action"] == "user_created"
    assert ev[0]["actor"] == "admin1"
    assert ev[0]["targetUsername"] == "analyst9"
    assert NEW_USER["temporaryPassword"] not in str(ev)


def test_onboard_duplicate_username_409(client, auth_as, fake_kc):
    auth_as("admin1", ("admin",))
    fake_kc.seed("analyst9", ["analyst_l1"])
    assert client.post("/admin/users", json=NEW_USER).status_code == 409


def test_onboard_rejects_non_assignable_role(client, auth_as, fake_kc):
    auth_as("admin1", ("admin",))
    bad = dict(NEW_USER, roles=["realm-admin"])
    assert client.post("/admin/users", json=bad).status_code == 422


def test_disable_revokes_sessions_enable_restores(client, auth_as, fake_kc):
    auth_as("admin1", ("admin",))
    uid = fake_kc.seed("leaver1", ["analyst_l1"])

    r = client.post(f"/admin/users/{uid}/disable")
    assert r.status_code == 200
    assert r.json()["enabled"] is False
    assert uid in fake_kc.logged_out  # offboarding ends access NOW, not at expiry

    r = client.post(f"/admin/users/{uid}/enable")
    assert r.status_code == 200
    assert r.json()["enabled"] is True

    actions = [e["action"] for e in client.get("/admin/events").json()]
    assert actions[:2] == ["user_enabled", "user_disabled"]  # newest first


def test_admin_cannot_disable_self(client, auth_as, fake_kc):
    auth_as("admin1", ("admin",))
    uid = fake_kc.seed("admin1", ["admin"])
    assert client.post(f"/admin/users/{uid}/disable").status_code == 409


def test_set_roles_roundtrip_with_audit(client, auth_as, fake_kc):
    auth_as("admin1", ("admin",))
    uid = fake_kc.seed("analyst1", ["analyst_l1"])

    r = client.put(f"/admin/users/{uid}/roles", json={"roles": ["analyst_l1", "manager_l2"]})
    assert r.status_code == 200
    assert r.json()["roles"] == ["analyst_l1", "manager_l2"]

    ev = client.get("/admin/events").json()[0]
    assert ev["action"] == "roles_set"
    assert ev["detail"]["roles"] == ["analyst_l1", "manager_l2"]
    assert ev["detail"]["previous"] == ["analyst_l1"]


def test_set_roles_rejects_non_assignable_role(client, auth_as, fake_kc):
    auth_as("admin1", ("admin",))
    uid = fake_kc.seed("analyst1", ["analyst_l1"])
    r = client.put(f"/admin/users/{uid}/roles", json={"roles": ["realm-management"]})
    assert r.status_code == 422


def test_unknown_user_404(client, auth_as, fake_kc):
    auth_as("admin1", ("admin",))
    assert client.post("/admin/users/nope/disable").status_code == 404
    assert client.post("/admin/users/nope/enable").status_code == 404
    assert (
        client.put("/admin/users/nope/roles", json={"roles": ["auditor"]}).status_code == 404
    )


def test_unconfigured_keycloak_admin_503(client, auth_as):
    # No fake installed: the real adapter has no client secret in the test env,
    # so the surface must degrade loudly (503), not pretend to work.
    auth_as("admin1", ("admin",))
    r = client.get("/admin/users")
    assert r.status_code == 503
