"""Configurable monitoring rules — the rule store (ADR 0017, "The Laboratory").

A rule is a *parameterized instance* of one of the three pilot typologies. These
exercise the seeded defaults, manager-gated CRUD with the append-only change log,
params validation (422), duplicate keys (409), and the maker-checker RBAC split
(managers mutate; analysts read). The dry-run simulation lives in
``test_monitoring_sim.py``.
"""


def _mgr(auth_as):
    auth_as("manager1", ("manager_l2", "analyst_l1"))


def _struct_rule(rule_key="STR-CUSTOM", **over) -> dict:
    body = {
        "ruleKey": rule_key,
        "name": "Custom structuring",
        "typology": "structuring",
        "params": {"amountThreshold": 8000, "minCount": 2, "windowMs": 86_400_000},
        "severity": "high",
        "score": 0.8,
    }
    body.update(over)
    return body


# --- seeding -----------------------------------------------------------------


def test_default_rules_seeded_on_first_list(client, auth_as):
    rules = client.get("/monitoring/rules").json()
    keys = {r["ruleKey"] for r in rules}
    assert keys == {"structuring", "velocity", "high_risk_country"}
    assert all(r["enabled"] for r in rules)
    # Seeded params mirror the live defaults (the Champion baseline).
    struct = next(r for r in rules if r["ruleKey"] == "structuring")
    assert struct["params"]["minCount"] == 3
    assert struct["severity"] == "high"


def test_seed_is_idempotent(client, auth_as):
    first = client.get("/monitoring/rules").json()
    second = client.get("/monitoring/rules").json()
    assert len(first) == len(second) == 3
    assert {r["id"] for r in first} == {r["id"] for r in second}


# --- create (manager-gated) --------------------------------------------------


def test_manager_creates_rule_round_trip(client, auth_as):
    _mgr(auth_as)
    created = client.post("/monitoring/rules", json=_struct_rule())
    assert created.status_code == 201, created.text
    rule = created.json()
    assert rule["ruleKey"] == "STR-CUSTOM"
    assert rule["version"] == 1
    assert rule["params"]["minCount"] == 2
    assert rule["createdBy"] == "manager1"

    # Round-trip: GET the rule with its append-only change log.
    got = client.get(f"/monitoring/rules/{rule['id']}").json()
    assert got["id"] == rule["id"]
    assert [c["type"] for c in got["changes"]] == ["created"]
    assert got["changes"][0]["actor"] == "manager1"


def test_create_unknown_typology_is_422(client, auth_as):
    _mgr(auth_as)
    r = client.post("/monitoring/rules", json=_struct_rule(typology="dormant_account"))
    assert r.status_code == 422


def test_create_bad_structuring_params_is_422(client, auth_as):
    _mgr(auth_as)
    # Negative threshold and zero count are both out of bounds.
    assert (
        client.post(
            "/monitoring/rules",
            json=_struct_rule(params={"amountThreshold": -5, "minCount": 2}),
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/monitoring/rules",
            json=_struct_rule(params={"amountThreshold": 8000, "minCount": 0}),
        ).status_code
        == 422
    )


def test_create_bad_country_code_is_422(client, auth_as):
    _mgr(auth_as)
    r = client.post(
        "/monitoring/rules",
        json={
            "ruleKey": "XBR-CUSTOM",
            "name": "Custom country",
            "typology": "high_risk_country",
            "params": {"countries": ["IRAN"]},  # not ISO-2
        },
    )
    assert r.status_code == 422


def test_create_rejects_unknown_param_key(client, auth_as):
    """A typo'd / unknown params key must 422, not be silently dropped to a
    default (the guardrail; extra='forbid'). A mistyped optional `windowMs` is the
    dangerous case — it would otherwise quietly use the engine default window."""
    _mgr(auth_as)
    assert (
        client.post(
            "/monitoring/rules",
            json=_struct_rule(params={"amountThreshold": 8000, "minCount": 2, "bogus": 1}),
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/monitoring/rules",
            json=_struct_rule(
                params={"amountThreshold": 8000, "minCount": 2, "windowms": 3_600_000}
            ),
        ).status_code
        == 422
    )


def test_window_over_max_is_422(client, auth_as):
    _mgr(auth_as)
    huge = 1000 * 24 * 3600 * 1000  # 1000 days, over the 90-day cap
    r = client.post(
        "/monitoring/rules",
        json=_struct_rule(params={"amountThreshold": 8000, "minCount": 2, "windowMs": huge}),
    )
    assert r.status_code == 422


def test_duplicate_rule_key_is_409(client, auth_as):
    _mgr(auth_as)
    assert client.post("/monitoring/rules", json=_struct_rule()).status_code == 201
    dup = client.post("/monitoring/rules", json=_struct_rule(name="Another"))
    assert dup.status_code == 409
    # A seeded key collides too.
    assert (
        client.post("/monitoring/rules", json=_struct_rule(rule_key="structuring")).status_code
        == 409
    )


# --- update / enable / disable (manager-gated, audited) ----------------------


def test_update_bumps_version_and_audits(client, auth_as):
    _mgr(auth_as)
    rule_id = client.post("/monitoring/rules", json=_struct_rule()).json()["id"]
    patched = client.patch(
        f"/monitoring/rules/{rule_id}",
        json={"params": {"amountThreshold": 9000, "minCount": 4}, "severity": "critical"},
    )
    assert patched.status_code == 200, patched.text
    body = patched.json()
    assert body["version"] == 2
    assert body["params"]["minCount"] == 4
    assert body["severity"] == "critical"
    assert body["updatedBy"] == "manager1"

    changes = client.get(f"/monitoring/rules/{rule_id}").json()["changes"]
    assert [c["type"] for c in changes] == ["created", "updated"]
    assert changes[1]["detail"]["changed"]  # records which fields changed


def test_update_validates_params_422(client, auth_as):
    _mgr(auth_as)
    rule_id = client.post("/monitoring/rules", json=_struct_rule()).json()["id"]
    bad = client.patch(
        f"/monitoring/rules/{rule_id}", json={"params": {"amountThreshold": 0, "minCount": 2}}
    )
    assert bad.status_code == 422


def test_enable_disable_audited(client, auth_as):
    _mgr(auth_as)
    rule_id = client.post("/monitoring/rules", json=_struct_rule()).json()["id"]

    disabled = client.post(f"/monitoring/rules/{rule_id}/disable").json()
    assert disabled["enabled"] is False
    assert disabled["version"] == 2

    enabled = client.post(f"/monitoring/rules/{rule_id}/enable").json()
    assert enabled["enabled"] is True
    assert enabled["version"] == 3

    changes = [c["type"] for c in client.get(f"/monitoring/rules/{rule_id}").json()["changes"]]
    assert changes == ["created", "disabled", "enabled"]


def test_update_unknown_rule_is_404(client, auth_as):
    _mgr(auth_as)
    assert client.patch("/monitoring/rules/nope", json={"score": 0.5}).status_code == 404
    assert client.post("/monitoring/rules/nope/disable").status_code == 404
    assert client.get("/monitoring/rules/nope").status_code == 404


# --- RBAC (maker-checker) ----------------------------------------------------


def test_analyst_can_list_rules(client, auth_as):
    # Default fixture user is an analyst (role floor read).
    assert client.get("/monitoring/rules").status_code == 200


def test_analyst_cannot_mutate_rules(client, auth_as):
    # First create a rule as a manager so there's a target for patch/enable.
    _mgr(auth_as)
    rule_id = client.post("/monitoring/rules", json=_struct_rule()).json()["id"]

    auth_as("analyst1", ("analyst_l1",))
    assert client.post("/monitoring/rules", json=_struct_rule(rule_key="STR-2")).status_code == 403
    assert client.patch(f"/monitoring/rules/{rule_id}", json={"score": 0.5}).status_code == 403
    assert client.post(f"/monitoring/rules/{rule_id}/disable").status_code == 403
    assert client.post(f"/monitoring/rules/{rule_id}/enable").status_code == 403
