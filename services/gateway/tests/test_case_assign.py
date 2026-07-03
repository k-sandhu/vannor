"""Case assignment / claim / reassign + server-owned SLA (issue #297).

Covers the ownership control (a manager assigns anyone; an analyst may only
claim a case that is unassigned or theirs; reassigning another analyst's case is
manager-only → 403), the **assignee-eligibility** gate (the target must be a
known, enabled, case-owning business user — Keycloak is faked at the adapter
boundary, mirroring ``test_admin_users``), the immutable ``assign`` audit event,
and the server-owned tiered SLA (tier from risk/score, overdue while active)."""

import time

import pytest

from app import keycloak_admin
from app.config import settings


class FakeKeycloakAdmin:
    """In-memory stand-in honouring the KeycloakAdmin contract (eligibility).

    Mirrors ``test_admin_users.FakeKeycloakAdmin`` but trimmed to the surface
    the assign-eligibility check uses (``available`` + ``list_users``)."""

    def __init__(self) -> None:
        self.users: dict[str, dict] = {}
        self._seq = 0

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

    @property
    def available(self) -> bool:
        return True

    async def list_users(self, q: str | None = None, max_results: int = 200) -> list[dict]:
        users = [dict(u) for u in self.users.values()]
        if q:
            users = [u for u in users if q.lower() in u["username"].lower()]
        return users[:max_results]


@pytest.fixture
def fake_kc(monkeypatch):
    """Install a configured fake Keycloak admin so the eligibility gate runs.

    The eligibility check is skipped when the adapter is *unavailable* (the
    default in the test env, so the ownership/SLA tests below don't need it).
    Tests that exercise the gate install this fixture with seeded users."""
    fake = FakeKeycloakAdmin()
    monkeypatch.setattr(keycloak_admin, "_admin", fake)
    yield fake


CASE_PAYLOAD = {
    "entityId": "Q7747",
    "entityCaption": "Vladimir Putin",
    "entitySchema": "Person",
    # 0.87 → risk "high" but below the 0.90 critical cut-off, so the ownership
    # tests exercise a plain high-tier case. The critical-promotion path has its
    # own regression test below.
    "score": 0.87,
    "datasets": ["default", "ru_sanctions"],
    "topics": ["role.pep", "sanction"],
    "subjectQuery": {"name": "Vladimir Putin", "entity_schema": "Person", "dataset": "all"},
}


def _open_case(client) -> dict:
    r = client.post("/cases", json=CASE_PAYLOAD)
    assert r.status_code == 201, r.text
    return r.json()


# --- assignment / claim / reassign -------------------------------------------


def test_manager_can_assign_to_another_analyst(client, auth_as):
    case = _open_case(client)  # opened by analyst1 → assignee analyst1
    cid = case["id"]

    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{cid}/assign", json={"assignee": "analyst2"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["assignee"] == "analyst2"

    # An immutable assign event is appended with the from/to owners in its text.
    assign_events = [e for e in body["events"] if e["type"] == "assign"]
    assert len(assign_events) == 1
    assert assign_events[-1]["actor"] == "manager1"
    assert "analyst1" in assign_events[-1]["text"]
    assert "analyst2" in assign_events[-1]["text"]
    # Persisted (round-trip via GET).
    assert client.get(f"/cases/{cid}").json()["assignee"] == "analyst2"


def test_analyst_can_claim_an_unassigned_case(client, auth_as):
    """An analyst claims a case that has no owner (assignee == '')."""
    import asyncio

    from app.db import SessionLocal
    from app.models import Case

    case = _open_case(client)
    cid = case["id"]

    # Park the case as truly unassigned at the DB level (the API can't set an
    # empty owner — the assign schema enforces min_length, and create defaults
    # the owner to the opener). This models a case nobody owns yet.
    async def _clear_owner() -> None:
        async with SessionLocal() as session:
            row = await session.get(Case, cid)
            row.assignee = ""
            await session.commit()

    asyncio.run(_clear_owner())
    assert client.get(f"/cases/{cid}").json()["assignee"] == ""

    # The analyst claims it for themselves.
    r = client.post(f"/cases/{cid}/assign", json={"assignee": "analyst1"})
    assert r.status_code == 200, r.text
    assert r.json()["assignee"] == "analyst1"
    assert [e["type"] for e in r.json()["events"] if e["type"] == "assign"]


def test_analyst_can_reclaim_their_own_case(client, auth_as):
    """Re-claiming a case already theirs is allowed (idempotent ownership)."""
    case = _open_case(client)  # owned by analyst1
    r = client.post(f"/cases/{case['id']}/assign", json={"assignee": "analyst1"})
    assert r.status_code == 200, r.text
    assert r.json()["assignee"] == "analyst1"


def test_analyst_cannot_claim_case_owned_by_another(client, auth_as):
    """Claiming a case owned by a different analyst is manager-only (→ 403)."""
    case = _open_case(client)
    cid = case["id"]
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.post(f"/cases/{cid}/assign", json={"assignee": "analyst2"})

    auth_as("analyst1", ("analyst_l1",))
    denied = client.post(f"/cases/{cid}/assign", json={"assignee": "analyst1"})
    assert denied.status_code == 403


def test_analyst_cannot_reassign_another_analysts_case(client, auth_as):
    case = _open_case(client)
    cid = case["id"]
    # Manager assigns it to analyst2.
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.post(f"/cases/{cid}/assign", json={"assignee": "analyst2"})

    # analyst1 cannot reassign analyst2's case to themselves...
    auth_as("analyst1", ("analyst_l1",))
    denied_self = client.post(f"/cases/{cid}/assign", json={"assignee": "analyst1"})
    assert denied_self.status_code == 403

    # ...nor to a third party (only a manager can reassign someone else's case).
    denied_other = client.post(f"/cases/{cid}/assign", json={"assignee": "analyst3"})
    assert denied_other.status_code == 403

    # The owner is unchanged.
    assert client.get(f"/cases/{cid}").json()["assignee"] == "analyst2"


def test_assign_blank_is_422(client, auth_as):
    case = _open_case(client)
    r = client.post(f"/cases/{case['id']}/assign", json={"assignee": "   "})
    assert r.status_code == 422


def test_assign_unknown_case_is_404(client, auth_as):
    r = client.post("/cases/does-not-exist/assign", json={"assignee": "analyst1"})
    assert r.status_code == 404


# --- assignee eligibility (validated against Keycloak) -----------------------


def test_manager_assign_to_eligible_analyst_succeeds(client, auth_as, fake_kc):
    """The happy path with the eligibility gate active: an enabled analyst_l1."""
    fake_kc.seed("analyst2", ["analyst_l1"], enabled=True)
    case = _open_case(client)
    cid = case["id"]
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{cid}/assign", json={"assignee": "analyst2"})
    assert r.status_code == 200, r.text
    assert r.json()["assignee"] == "analyst2"


def test_manager_assign_to_a_manager_succeeds(client, auth_as, fake_kc):
    """A manager_l2 user can own a case too (managers work queues as well)."""
    fake_kc.seed("manager2", ["manager_l2", "analyst_l1"], enabled=True)
    case = _open_case(client)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{case['id']}/assign", json={"assignee": "manager2"})
    assert r.status_code == 200, r.text
    assert r.json()["assignee"] == "manager2"


def test_assign_to_nonexistent_user_is_404(client, auth_as, fake_kc):
    """A typo'd / unknown username is rejected — the case stays where it is."""
    # No user seeded named "ghost".
    case = _open_case(client)
    cid = case["id"]
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{cid}/assign", json={"assignee": "ghost"})
    assert r.status_code == 404, r.text
    # Owner unchanged (still the opener).
    assert client.get(f"/cases/{cid}").json()["assignee"] == "analyst1"


def test_assign_to_disabled_user_is_422(client, auth_as, fake_kc):
    """A disabled account cannot become an owner (the case would vanish)."""
    fake_kc.seed("leaver", ["analyst_l1"], enabled=False)
    case = _open_case(client)
    cid = case["id"]
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{cid}/assign", json={"assignee": "leaver"})
    assert r.status_code == 422, r.text
    assert client.get(f"/cases/{cid}").json()["assignee"] == "analyst1"


def test_assign_to_auditor_only_user_is_422(client, auth_as, fake_kc):
    """A user without an owning business role (auditor-only) is not eligible."""
    fake_kc.seed("auditor1", ["auditor"], enabled=True)
    case = _open_case(client)
    cid = case["id"]
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{cid}/assign", json={"assignee": "auditor1"})
    assert r.status_code == 422, r.text
    assert client.get(f"/cases/{cid}").json()["assignee"] == "analyst1"


def test_assign_to_admin_only_user_is_422(client, auth_as, fake_kc):
    """An admin-only account is not a case owner either (no owning role)."""
    fake_kc.seed("admin1", ["admin"], enabled=True)
    case = _open_case(client)
    cid = case["id"]
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{cid}/assign", json={"assignee": "admin1"})
    assert r.status_code == 422, r.text


def test_analyst_claim_validates_against_keycloak(client, auth_as, fake_kc):
    """The claim path is gated too: an analyst whose account is gone/disabled
    can't claim. With a valid seeded analyst the self-claim still succeeds."""
    fake_kc.seed("analyst1", ["analyst_l1"], enabled=True)
    case = _open_case(client)  # opened+owned by analyst1
    r = client.post(f"/cases/{case['id']}/assign", json={"assignee": "analyst1"})
    assert r.status_code == 200, r.text
    assert r.json()["assignee"] == "analyst1"


# --- handoff note (#297) -----------------------------------------------------


def test_assign_with_handoff_note_appends_a_decision_log_note(client, auth_as):
    """An optional handoff note rides the assign and lands in the decision log,
    trimmed and attributed to the assigner, so the new owner sees why the case
    was routed to them — alongside the immutable assign event."""
    case = _open_case(client)
    cid = case["id"]
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(
        f"/cases/{cid}/assign",
        json={"assignee": "analyst2", "note": "  Please review the June wires  "},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["assignee"] == "analyst2"
    notes = [n for n in body["notes"] if n["text"] == "Please review the June wires"]
    assert len(notes) == 1
    assert notes[0]["author"] == "manager1"
    assert any(e["type"] == "assign" for e in body["events"])
    # Persisted (round-trip via GET).
    assert any(
        n["text"] == "Please review the June wires"
        for n in client.get(f"/cases/{cid}").json()["notes"]
    )


def test_assign_with_blank_note_adds_no_decision_log_note(client, auth_as):
    """A blank/whitespace note is normalised away — only the assign is recorded."""
    case = _open_case(client)
    cid = case["id"]
    before = len(client.get(f"/cases/{cid}").json()["notes"])
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{cid}/assign", json={"assignee": "analyst2", "note": "   "})
    assert r.status_code == 200, r.text
    assert len(r.json()["notes"]) == before


def test_assign_with_note_is_atomic_on_note_failure(client, auth_as, monkeypatch):
    """The owner change + handoff note commit as ONE transaction: a failure while
    writing the note rolls the assignment back too, so a case is never left
    reassigned with a missing/partial handoff note (PR #314 review)."""
    import asyncio

    from app import repository
    from app.db import SessionLocal
    from app.models import Case

    case = _open_case(client)  # opened + owned by analyst1
    cid = case["id"]

    # Blow up specifically while constructing the note CaseEvent — after the
    # assign event has been staged in the same unit of work, before commit.
    real_case_event = repository.CaseEvent

    def guard(**kw):
        if kw.get("type") == "note":
            raise RuntimeError("simulated note-write failure")
        return real_case_event(**kw)

    monkeypatch.setattr(repository, "CaseEvent", guard)

    async def _attempt() -> None:
        async with SessionLocal() as session:
            row = await session.get(Case, cid)
            try:
                await repository.assign_case(session, row, "analyst2", "manager1", note="handoff ctx")
            except RuntimeError:
                await session.rollback()

    asyncio.run(_attempt())
    monkeypatch.undo()

    # Fresh read: nothing persisted — owner unchanged, no assign/note events.
    after = client.get(f"/cases/{cid}").json()
    assert after["assignee"] == "analyst1"
    assert not any(e["type"] == "assign" for e in after["events"])
    assert all(e.get("text") != "handoff ctx" for e in after["events"])


def test_assign_with_note_appends_both_events_in_one_commit(client, auth_as):
    """Happy-path atomicity: the assign event and the handoff note land together
    (same actor + timestamp), proving they were written in one operation."""
    case = _open_case(client)
    cid = case["id"]
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/cases/{cid}/assign", json={"assignee": "analyst2", "note": "context"})
    assert r.status_code == 200, r.text
    events = r.json()["events"]
    assign_ev = next(e for e in events if e["type"] == "assign")
    note_ev = next(e for e in events if e["type"] == "note" and e["text"] == "context")
    assert assign_ev["actor"] == note_ev["actor"] == "manager1"
    assert assign_ev["ts"] == note_ev["ts"]


# --- assignee roster: autocomplete source (#297) -----------------------------


def test_assignees_lists_only_eligible_enabled_owners(client, auth_as, fake_kc):
    """The manager autocomplete roster is enabled analyst_l1/manager_l2 only —
    auditors, admins, and disabled accounts are excluded; sorted by name."""
    fake_kc.seed("bob_analyst", ["analyst_l1"], enabled=True)
    fake_kc.seed("mia_manager", ["manager_l2", "analyst_l1"], enabled=True)
    fake_kc.seed("zoe_auditor", ["auditor"], enabled=True)
    fake_kc.seed("ada_admin", ["admin"], enabled=True)
    fake_kc.seed("leaver", ["analyst_l1"], enabled=False)

    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.get("/cases/assignees")
    assert r.status_code == 200, r.text
    usernames = [a["username"] for a in r.json()]
    assert "bob_analyst" in usernames
    assert "mia_manager" in usernames
    assert "zoe_auditor" not in usernames
    assert "ada_admin" not in usernames
    assert "leaver" not in usernames
    # Sorted by display name (falls back to username when Keycloak has no name).
    assert usernames == sorted(usernames)
    # Roles are projected to the owning subset only.
    mia = next(a for a in r.json() if a["username"] == "mia_manager")
    assert set(mia["roles"]) <= {"analyst_l1", "manager_l2"}


def test_assignees_is_manager_only(client, auth_as):
    """An analyst cannot enumerate the roster (manager-gated → 403)."""
    auth_as("analyst1", ("analyst_l1",))
    assert client.get("/cases/assignees").status_code == 403


def test_assignees_empty_when_admin_adapter_unconfigured(client, auth_as):
    """Without the Keycloak admin adapter (the dev/test default) the roster is
    empty so the UI falls back to a free-text assignee box — never a 500."""
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.get("/cases/assignees")
    assert r.status_code == 200, r.text
    assert r.json() == []


def test_assignees_not_captured_as_a_case_id(client, auth_as):
    """Regression: GET /cases/assignees must resolve to the roster route, not the
    `/cases/{case_id}` handler treating "assignees" as an id (→ 404 case)."""
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.get("/cases/assignees")
    assert r.status_code == 200, r.text
    assert isinstance(r.json(), list)


def test_assignees_keycloak_error_maps_to_502(client, auth_as, fake_kc, monkeypatch):
    """A Keycloak transport/admin error surfaces as 502 (never a 500) — the same
    actionable mapping the assign path uses."""

    async def _boom(*_a, **_k):
        raise keycloak_admin.KeycloakAdminError("keycloak unreachable")

    monkeypatch.setattr(fake_kc, "list_users", _boom)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.get("/cases/assignees")
    assert r.status_code == 502, r.text


def test_assignees_listed_in_root_route_inventory(client):
    """The new endpoint is discoverable via GET / so operators / smoke tooling
    that read the route inventory don't miss it (PR #314 review P3)."""
    assert "/cases/assignees" in client.get("/").json()["routes"]


# --- server-owned SLA --------------------------------------------------------


def test_high_risk_case_gets_high_sla_tier(client, auth_as):
    case = _open_case(client)  # score 0.87 → risk "high", below critical cut-off
    assert case["risk"] == "high"
    assert case["slaTier"] == "high"
    expected_due = case["createdTs"] + settings.case_sla_high_hours * 3_600_000
    assert case["slaDueTs"] == expected_due


@pytest.mark.parametrize(
    ("score", "risk", "tier", "hours_attr"),
    [
        (0.87, "high", "high", "case_sla_high_hours"),
        (0.70, "medium", "medium", "case_sla_medium_hours"),
        (0.20, "low", "low", "case_sla_low_hours"),
    ],
)
def test_sla_tier_and_due_follow_risk_band(
    client, auth_as, score, risk, tier, hours_attr
):
    payload = {**CASE_PAYLOAD, "entityId": f"E-{int(score * 100)}", "score": score}
    case = client.post("/cases", json=payload).json()
    assert case["risk"] == risk
    assert case["slaTier"] == tier
    assert case["slaDueTs"] == case["createdTs"] + getattr(settings, hours_attr) * 3_600_000


def test_critical_score_case_gets_critical_sla_24h(client, auth_as):
    """Regression (issue #297 review): a critical-score alert escalated to a case
    must reach the tightest SLA tier.

    ``risk_band`` only emits high|medium|low, so a case scoring at/above the
    critical alert threshold still bands as ``high``. The SLA must none-the-less
    promote it to ``critical`` (24h), not the 48h high window, from the stored
    match score."""
    payload = {**CASE_PAYLOAD, "entityId": "E-crit", "score": 0.95}
    case = client.post("/cases", json=payload).json()
    # The 3-band risk column is still "high" (risk_band has no critical band)...
    assert case["risk"] == "high"
    assert case["score"] >= settings.alert_critical_threshold
    # ...but the SLA tier is promoted to critical with the 24h window.
    assert case["slaTier"] == "critical"
    assert case["slaDueTs"] == case["createdTs"] + settings.case_sla_critical_hours * 3_600_000
    assert settings.case_sla_critical_hours == 24


def test_critical_tier_window_is_24h():
    """The configured tier windows match the documented ladder (24/48/72h)."""
    assert settings.case_sla_window_ms("critical") == 24 * 3_600_000
    assert settings.case_sla_window_ms("high") == 48 * 3_600_000
    assert settings.case_sla_window_ms("medium") == 72 * 3_600_000
    assert settings.case_sla_window_ms("low") == 72 * 3_600_000
    assert settings.case_sla_tier("critical") == "critical"
    assert settings.case_sla_tier("high") == "high"
    assert settings.case_sla_tier("unknown") == "low"


def test_overdue_flag_set_for_an_aged_active_case(client, auth_as, monkeypatch):
    case = _open_case(client)
    cid = case["id"]
    assert case["overdue"] is False  # just created → within window

    # Age the case past its high-tier window by moving the clock forward.
    real_now = time.time
    skew_ms = settings.case_sla_high_hours * 3_600_000 + 60_000
    monkeypatch.setattr(time, "time", lambda: real_now() + skew_ms / 1000)
    try:
        aged = client.get(f"/cases/{cid}").json()
        assert aged["overdue"] is True
    finally:
        monkeypatch.setattr(time, "time", real_now)


def test_disposed_case_is_never_overdue(client, auth_as, monkeypatch):
    case = _open_case(client)
    cid = case["id"]
    # Manager disposes the case (confirmed) — the SLA clock stops.
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    confirmed = client.post(f"/cases/{cid}/status", json={"status": "confirmed"})
    assert confirmed.status_code == 200, confirmed.text

    real_now = time.time
    skew_ms = settings.case_sla_high_hours * 3_600_000 + 60_000
    monkeypatch.setattr(time, "time", lambda: real_now() + skew_ms / 1000)
    try:
        aged = client.get(f"/cases/{cid}").json()
        assert aged["status"] == "confirmed"
        assert aged["overdue"] is False
    finally:
        monkeypatch.setattr(time, "time", real_now)
