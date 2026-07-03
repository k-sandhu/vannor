"""Live end-to-end auth tests against a running stack (gateway + Keycloak + yente).

Skipped automatically unless both the gateway and Keycloak realm are reachable,
so the normal unit run is unaffected. Run live with the full stack up:
    E2E_GATEWAY_URL=http://localhost:8090 E2E_ISSUER=http://localhost:8081/realms/aml-demo \
    uv run pytest tests/test_integration.py -v
"""

import os
import time
import uuid

import httpx
import pytest

GATEWAY = os.environ.get("E2E_GATEWAY_URL", "http://localhost:8090")
ISSUER = os.environ.get("E2E_ISSUER", "http://localhost:8081/realms/aml-demo")
USER = os.environ.get("E2E_USER", "analyst1")
PASSWORD = os.environ.get("E2E_PASSWORD", "demo1234")


def _reachable() -> bool:
    try:
        httpx.get(f"{GATEWAY}/health", timeout=3).raise_for_status()
        httpx.get(f"{ISSUER}/.well-known/openid-configuration", timeout=3).raise_for_status()
        return True
    except Exception:
        return False


pytestmark = pytest.mark.skipif(
    not _reachable(), reason="live gateway + Keycloak realm not reachable"
)


def _password_token(user: str = USER, password: str = PASSWORD) -> str:
    resp = httpx.post(
        f"{ISSUER}/protocol/openid-connect/token",
        data={
            "grant_type": "password",
            "client_id": "analyst-ui",
            "username": user,
            "password": password,
            "scope": "openid",
        },
        timeout=10,
    )
    resp.raise_for_status()
    return resp.json()["access_token"]


def test_screen_without_token_is_401():
    r = httpx.post(f"{GATEWAY}/screen", json={"name": "Demo Watchlist Person"}, timeout=30)
    assert r.status_code == 401


def test_screen_with_token_returns_local_blacklist_hit():
    token = _password_token()
    r = httpx.post(
        f"{GATEWAY}/screen",
        json={"name": "Demo Watchlist Person"},
        headers={"Authorization": f"Bearer {token}"},
        timeout=30,
    )
    assert r.status_code == 200
    body = r.json()
    assert body["total"] >= 1
    assert any("demo_local_blacklist" in h["datasets"] for h in body["hits"])


def test_search_requires_token_and_round_trips_a_screening_run():
    """Unified search (ADR 0009): 401 bare, then a run created via /screen is
    findable through /search. Uses a unique subject as a disposable namespace
    (screening history has no delete API, by design)."""
    r = httpx.get(f"{GATEWAY}/search", params={"q": "sample"}, timeout=10)
    assert r.status_code == 401

    token = _password_token()
    headers = {"Authorization": f"Bearer {token}"}
    subject = f"E2E Search {uuid.uuid4().hex[:8]}"
    r = httpx.post(f"{GATEWAY}/screen", json={"name": subject}, headers=headers, timeout=30)
    assert r.status_code == 200

    r = httpx.get(f"{GATEWAY}/search", params={"q": subject}, headers=headers, timeout=10)
    assert r.status_code == 200
    body = r.json()
    assert [g["type"] for g in body["groups"]] == [
        "customer", "case", "alert", "watchlist", "transaction", "screening",
    ]
    runs = next(g for g in body["groups"] if g["type"] == "screening")
    assert runs["total"] == 1
    assert runs["hits"][0]["title"] == subject


def test_me_returns_username_and_roles():
    token = _password_token()
    r = httpx.get(f"{GATEWAY}/me", headers={"Authorization": f"Bearer {token}"}, timeout=10)
    assert r.status_code == 200
    body = r.json()
    assert body["username"] == "analyst1"
    assert "analyst_l1" in body["roles"]


def test_case_brief_traceability_round_trip():
    """Issues #104/#105: a customer's cases via ``/cases?customerId=`` and a
    case's source alert via ``/alerts?caseId=`` round-trip over real HTTP, and
    status changes are audit events — never ``__status__:`` pseudo-notes.

    Uses the monitoring path (clean customer + structuring txns) because a
    monitoring alert escalates into a *fresh* case on every run (the case key
    is ``alert:<ref>``), keeping reruns clean. Teardown in an append-only
    system = closing out what we opened (clear the case); rows carry the
    disposable ``ittest-`` namespace."""
    analyst_h = {"Authorization": f"Bearer {_password_token()}"}
    manager_h = {"Authorization": f"Bearer {_password_token('manager1', PASSWORD)}"}
    ns = uuid.uuid4().hex[:8]

    # A clean (no-hit) subject auto-activates — no onboarding alert.
    r = httpx.post(
        f"{GATEWAY}/customers",
        json={"name": f"Ittest Clean {ns}", "branch": f"ittest-{ns}"},
        headers=analyst_h,
        timeout=60,
    )
    assert r.status_code == 201, r.text
    customer = r.json()
    assert customer["status"] == "active"

    # Three near-threshold cash credits → one structuring alert for this customer.
    txns = [
        {"ref": f"ittest-{ns}-{i}", "customerId": customer["id"], "amount": 9000 + i * 100,
         "direction": "credit", "channel": "cash"}
        for i in (1, 2, 3)
    ]
    r = httpx.post(f"{GATEWAY}/transactions", json=txns, headers=analyst_h, timeout=30)
    assert r.status_code == 200, r.text
    assert r.json()["alertsCreated"] == 1

    alerts = httpx.get(
        f"{GATEWAY}/alerts",
        params={"customerId": customer["id"], "status": "all"},
        headers=analyst_h,
        timeout=30,
    ).json()
    assert len(alerts) == 1
    alert = alerts[0]
    assert alert["typology"] == "structuring"
    r = httpx.post(f"{GATEWAY}/alerts/{alert['id']}/escalate", headers=analyst_h, timeout=30)
    assert r.status_code == 201, r.text
    case = r.json()

    # Round-trips: customer → case, case → source alert.
    cases = httpx.get(
        f"{GATEWAY}/cases",
        params={"customerId": customer["id"]},
        headers=analyst_h,
        timeout=30,
    ).json()
    assert [c["id"] for c in cases] == [case["id"]]
    src = httpx.get(
        f"{GATEWAY}/alerts",
        params={"caseId": case["id"], "status": "all"},
        headers=analyst_h,
        timeout=30,
    ).json()
    assert [a["id"] for a in src] == [alert["id"]]
    # The brief's source-transaction chips come from the alert's txnRefs.
    assert set(src[0]["detail"]["txnRefs"]) == {t["ref"] for t in txns}

    # A transition lands in the events audit; the notes stay pure text (#105).
    r = httpx.post(
        f"{GATEWAY}/cases/{case['id']}/status",
        json={"status": "in_review"},
        headers=analyst_h,
        timeout=30,
    )
    assert r.status_code == 200
    body = r.json()
    assert body["notes"] == []
    assert body["events"][-1]["type"] == "status"
    assert body["events"][-1]["toStatus"] == "in_review"

    # Close out what this test opened (manager disposition).
    r = httpx.post(
        f"{GATEWAY}/cases/{case['id']}/status",
        json={"status": "cleared"},
        headers=manager_h,
        timeout=30,
    )
    assert r.status_code == 200


# --- admin user lifecycle + service-account ingest (ADR 0008) ------------------
# Live artifacts use the disposable `ittest-` namespace: created users end the
# test disabled (offboarding IS the teardown — accounts are never deleted by
# design), and ingested rows carry unique ittest- refs so reruns are clean.


def _client_credentials_token(client_id: str, secret: str) -> str:
    resp = httpx.post(
        f"{ISSUER}/protocol/openid-connect/token",
        data={
            "grant_type": "client_credentials",
            "client_id": client_id,
            "client_secret": secret,
        },
        timeout=10,
    )
    resp.raise_for_status()
    return resp.json()["access_token"]


def test_admin_user_lifecycle_round_trip():
    from uuid import uuid4

    admin_h = {"Authorization": f"Bearer {_password_token('admin1', PASSWORD)}"}

    # Negative: a plain analyst is locked out of the whole surface.
    analyst_h = {"Authorization": f"Bearer {_password_token()}"}
    assert httpx.get(f"{GATEWAY}/admin/users", headers=analyst_h, timeout=10).status_code == 403

    # List: demo users present, service accounts hidden.
    r = httpx.get(f"{GATEWAY}/admin/users", headers=admin_h, timeout=30)
    assert r.status_code == 200
    names = {u["username"] for u in r.json()}
    assert {"analyst1", "manager1", "auditor1", "admin1"} <= names
    assert not any(n.startswith("service-account-") for n in names)

    # Onboard → read back → offboard (disable doubles as teardown).
    uname = f"ittest-{uuid4().hex[:8]}"
    r = httpx.post(
        f"{GATEWAY}/admin/users",
        json={"username": uname, "temporaryPassword": "Temp-pass-123", "roles": ["analyst_l1"]},
        headers=admin_h,
        timeout=30,
    )
    assert r.status_code == 201, r.text
    created = r.json()
    assert created["roles"] == ["analyst_l1"]
    assert "Temp-pass-123" not in r.text  # credentials never round-trip

    r = httpx.get(f"{GATEWAY}/admin/users", params={"q": uname}, headers=admin_h, timeout=30)
    assert [u["username"] for u in r.json()] == [uname]

    r = httpx.post(f"{GATEWAY}/admin/users/{created['id']}/disable", headers=admin_h, timeout=30)
    assert r.status_code == 200
    assert r.json()["enabled"] is False

    # A disabled account cannot obtain a token any more.
    tr = httpx.post(
        f"{ISSUER}/protocol/openid-connect/token",
        data={
            "grant_type": "password",
            "client_id": "analyst-ui",
            "username": uname,
            "password": "Temp-pass-123",
        },
        timeout=10,
    )
    assert tr.status_code in (400, 401)

    # Both lifecycle actions are on the append-only audit trail.
    ev = httpx.get(f"{GATEWAY}/admin/events", headers=admin_h, timeout=30).json()
    acts = [(e["action"], e["targetUsername"]) for e in ev]
    assert ("user_created", uname) in acts
    assert ("user_disabled", uname) in acts


def test_ingest_service_account_scoped_to_feed_routes():
    from uuid import uuid4

    token = _client_credentials_token(
        os.environ.get("E2E_INGEST_CLIENT", "core-ingest"),
        os.environ.get("E2E_INGEST_SECRET", "core_ingest_dev_secret"),
    )
    h = {"Authorization": f"Bearer {token}"}

    # Feed works: push one benign txn (unique ref → rerun-safe, no alert raised).
    ref = f"ittest-{uuid4().hex[:8]}"
    r = httpx.post(
        f"{GATEWAY}/transactions",
        json=[{"ref": ref, "amount": 1.0, "channel": "transfer"}],
        headers=h,
        timeout=30,
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["received"] == 1
    assert body["stored"] + body["duplicates"] == 1

    # Round-trip: an analyst can read the row back (ingest itself cannot).
    analyst_h = {"Authorization": f"Bearer {_password_token()}"}
    txns = httpx.get(f"{GATEWAY}/transactions", headers=analyst_h, timeout=30).json()
    assert any(t["ref"] == ref for t in txns)

    # Least privilege: everything outside the feeds is 403.
    assert httpx.get(f"{GATEWAY}/transactions", headers=h, timeout=10).status_code == 403
    assert httpx.get(f"{GATEWAY}/cases", headers=h, timeout=10).status_code == 403
    assert httpx.get(f"{GATEWAY}/watchlist", headers=h, timeout=10).status_code == 403
    assert httpx.get(f"{GATEWAY}/admin/users", headers=h, timeout=10).status_code == 403


def test_transaction_filters_and_alert_ids_round_trip():
    """Issue #98 live path: ingest -> monitor alert -> filtered readback.

    Uses the disposable `ittest-` namespace; transactions are idempotent by ref,
    and there is no customer delete API in the pilot.
    """
    analyst_h = {"Authorization": f"Bearer {_password_token()}"}
    suffix = uuid.uuid4().hex[:8]
    customer_name = f"ittest-txn-{suffix}"

    r = httpx.post(
        f"{GATEWAY}/customers",
        json={"name": customer_name, "schema": "Company", "branch": "Integration Test"},
        headers=analyst_h,
        timeout=30,
    )
    assert r.status_code == 201, r.text
    customer = r.json()

    base_ts = int(time.time() * 1000)
    refs = [f"ittest-{suffix}-{i}" for i in range(3)]
    txns = [
        {
            "ref": ref,
            "customerId": customer["ref"],
            "ts": base_ts + i,
            "amount": 9000.0,
            "direction": "credit",
            "channel": "cash",
            "counterpartyCountry": "AE",
        }
        for i, ref in enumerate(refs)
    ]
    r = httpx.post(f"{GATEWAY}/transactions", json=txns, headers=analyst_h, timeout=30)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["stored"] == 3
    alert_id = next(a["id"] for a in body["alerts"] if a["typology"] == "structuring")

    r = httpx.get(
        f"{GATEWAY}/transactions",
        params={
            "customerId": customer["id"],
            "date_from": base_ts,
            "date_to": base_ts + 10_000,
            "direction": "credit",
            "channel": "cash",
            "min_amount": 8000,
            "country": "ae",
        },
        headers=analyst_h,
        timeout=30,
    )
    assert r.status_code == 200, r.text
    rows = r.json()
    by_ref = {row["ref"]: row for row in rows}
    assert set(refs) <= set(by_ref)
    assert all(alert_id in by_ref[ref]["alertIds"] for ref in refs)
