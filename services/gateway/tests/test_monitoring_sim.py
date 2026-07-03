"""Historical rule simulation — the dry-run backtest (ADR 0017, "The Laboratory").

Covers the engine's anchor mechanics (the honesty fix), the proposal's "replay
history to predict alert volume", the **no-writes** contract (a simulation must
never persist an alert), Champion/Challenger, the sandbox boundary (a stored rule
does NOT change live ingest), and the simulation RBAC floor.
"""

import time

import httpx

from app import monitoring
from app.main import app

_DAY = 86_400_000


class _T:
    """A minimal transaction shape the pure rules read."""

    def __init__(self, ref, ts, amount, direction="credit", channel="cash", country=None):
        self.ref = ref
        self.ts = ts
        self.amount = amount
        self.direction = direction
        self.channel = channel
        self.counterparty_country = country


def _mock_yente(results):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": results}}})

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _onboard(client, name="Acme Trading Co") -> str:
    _mock_yente([])
    return client.post("/customers", json={"name": name}).json()["id"]


def _cash(ref, cid, amount, ts=None) -> dict:
    t = {"ref": ref, "customerId": cid, "amount": amount, "direction": "credit", "channel": "cash"}
    if ts is not None:
        t["ts"] = ts
    return t


# --- pure engine: anchor mechanics (the honesty fix) -------------------------


def test_anchor_window_mechanics():
    """The window anchors on a cursor, not always the latest txn.

    A 3-deposit structuring cluster 80 days before a lone recent payment is
    invisible to the naive 'anchor on the latest txn' window (the cluster is far
    outside the 24h window), but a backtest that re-anchors on the cluster sees
    it. This is exactly why the simulation slides the anchor (see app/simulation)."""
    rules = monitoring.default_ruleset()
    base = 1_700_000_000_000
    cluster = [_T(f"S{i}", base + i * 1000, 9000.0) for i in range(3)]
    recent = _T("R", base + 80 * _DAY, 100.0, direction="debit", channel="transfer")
    txns = cluster + [recent]

    naive = monitoring.evaluate(txns, rules)  # anchor = max ts = recent
    assert "structuring" not in {s.typology for s in naive}

    anchored = monitoring.evaluate(txns, rules, anchor_ts=base + 2000)
    assert "structuring" in {s.typology for s in anchored}


def test_default_ruleset_reproduces_structuring():
    """``default_ruleset`` carries the former hard-coded literals byte-for-byte."""
    base = 1_700_000_000_000
    txns = [_T(f"S{i}", base + i, 9000.0) for i in range(3)]
    specs = monitoring.evaluate(txns, monitoring.default_ruleset())
    s = next(x for x in specs if x.typology == "structuring")
    assert s.severity == "high" and s.score == 0.88 and s.rule_key == "structuring"
    assert s.detail["count"] == 3 and s.detail["rule"] == "STR-001 Structuring / Smurfing"


# --- the no-writes contract (the critical invariant) -------------------------


def test_simulation_persists_no_alerts(client, auth_as):
    """A dry-run simulation must not create a single alert ("before they touch
    live money"). Ingest structuring data (which DOES raise a live alert), then
    assert the alert inbox is unchanged after a simulate that still reports volume."""
    cid = _onboard(client)
    client.post("/transactions", json=[_cash(f"S{i}", cid, 9000.0) for i in range(3)])
    before = len(client.get("/alerts").json())
    assert before >= 1  # the live monitor raised the structuring alert

    res = client.post("/monitoring/simulate", json={})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["candidate"]["total"] >= 1  # the sim still predicts volume

    after = len(client.get("/alerts").json())
    assert after == before  # …but wrote nothing


# --- predicting volume -------------------------------------------------------


def test_simulation_predicts_structuring_volume(client, auth_as):
    cid = _onboard(client)
    client.post("/transactions", json=[_cash(f"V{i}", cid, 9000.0) for i in range(3)])

    body = client.post("/monitoring/simulate", json={"candidate": "live", "compareTo": "none"}).json()
    assert body["candidate"]["byTypology"].get("structuring", 0) >= 1
    assert body["scannedCustomers"] == 1
    assert body["scannedTxns"] == 3
    # The per-customer breakdown names the customer + samples the txns.
    fired = body["candidate"]["perCustomer"][0]["fired"]
    assert any(f["ruleKey"] == "structuring" and f["sampleTxnRefs"] for f in fired)
    # Honesty note is always present.
    assert any("approximation" in n.lower() for n in body["notes"])


def test_sliding_window_counts_distinct_episodes(client, auth_as):
    """Sustained activity over several windows yields MULTIPLE distinct alerts,
    not one (regression for the transitive over-merge). Cash credits every 6h for
    ~5 days with a 24h window → the structuring rule re-fires once per window-cycle,
    mirroring the live monitor's open-alert dedup."""
    cid = _onboard(client)
    now = int(time.time() * 1000)
    base = now - 6 * _DAY
    txns = [_cash(f"R{k}", cid, 9000.0, ts=base + k * 6 * 3600 * 1000) for k in range(20)]
    client.post("/transactions", json=txns)
    body = client.post(
        "/monitoring/simulate", json={"candidate": "live", "compareTo": "none"}
    ).json()
    # The old transitive-merge collapsed this contiguous run to 1; the windowed
    # dedup yields several distinct would-fire alerts.
    assert body["candidate"]["byTypology"].get("structuring", 0) >= 2


def test_simulate_configs_candidate_fires_and_validates(client, auth_as):
    """Ad-hoc `configs` candidate runs (and bad ad-hoc params hit the 422 branch)."""
    cid = _onboard(client)
    client.post("/transactions", json=[_cash(f"C{i}", cid, 9000.0) for i in range(2)])
    good = client.post(
        "/monitoring/simulate",
        json={
            "configs": [
                {
                    "ruleKey": "adhoc-str",
                    "name": "Adhoc structuring",
                    "typology": "structuring",
                    "params": {"amountThreshold": 10000, "minCount": 2},
                }
            ],
            "compareTo": "none",
        },
    ).json()
    assert good["candidate"]["byTypology"].get("structuring", 0) >= 1

    bad = client.post(
        "/monitoring/simulate",
        json={
            "configs": [
                {"typology": "structuring", "params": {"amountThreshold": -5, "minCount": 2}}
            ]
        },
    )
    assert bad.status_code == 422


def test_simulate_rule_ids_candidate(client, auth_as):
    """A `ruleIds` candidate runs only the named stored rules."""
    cid = _onboard(client)
    client.post("/transactions", json=[_cash(f"D{i}", cid, 9000.0) for i in range(3)])
    rules = client.get("/monitoring/rules").json()
    struct_id = next(r["id"] for r in rules if r["ruleKey"] == "structuring")
    body = client.post(
        "/monitoring/simulate", json={"ruleIds": [struct_id], "compareTo": "none"}
    ).json()
    assert body["candidate"]["byTypology"].get("structuring", 0) >= 1
    assert "velocity" not in body["candidate"]["byTypology"]  # only structuring ran


def test_simulate_customer_id_scoping(client, auth_as):
    """`customerId` scopes the replay to a single customer."""
    a = _onboard(client, "Cust A")
    b = _onboard(client, "Cust B")
    client.post("/transactions", json=[_cash(f"A{i}", a, 9000.0) for i in range(3)])
    client.post("/transactions", json=[_cash(f"B{i}", b, 9000.0) for i in range(3)])
    body = client.post(
        "/monitoring/simulate", json={"customerId": a, "compareTo": "none"}
    ).json()
    assert body["scannedCustomers"] == 1
    assert all(pc["customerId"] == a for pc in body["candidate"]["perCustomer"])


def test_simulate_explicit_window(client, auth_as):
    """Explicit fromTs/toTs override the default day span."""
    cid = _onboard(client)
    now = int(time.time() * 1000)
    client.post(
        "/transactions",
        json=[
            _cash("OLD", cid, 9000.0, ts=now - 200 * _DAY),
            _cash("NEW", cid, 9000.0, ts=now - 2 * _DAY),
        ],
    )
    body = client.post(
        "/monitoring/simulate",
        json={"fromTs": now - 30 * _DAY, "toTs": now, "compareTo": "none"},
    ).json()
    assert body["scannedTxns"] == 1  # only NEW is inside the explicit 30-day window
    assert body["window"]["days"] == 30


def test_simulation_window_scopes_history(client, auth_as):
    """A txn outside the window is not scanned (here: 200 days ago, window 90d)."""
    cid = _onboard(client)
    now = int(time.time() * 1000)
    client.post(
        "/transactions",
        json=[
            _cash("OLD", cid, 9000.0, ts=now - 200 * _DAY),
            _cash("NEW", cid, 9000.0, ts=now - 1 * _DAY),
        ],
    )
    body = client.post("/monitoring/simulate", json={"days": 90, "compareTo": "none"}).json()
    assert body["scannedTxns"] == 1  # only NEW is in the 90-day window


# --- Champion / Challenger ---------------------------------------------------


def test_champion_challenger_diff(client, auth_as):
    """A looser challenger fires where the live champion does not.

    Edit the stored structuring rule to ``minCount=2`` (live default is 3), ingest
    exactly two sub-threshold cash credits (so live raises NOTHING), then diff the
    stored candidate against the live champion: the challenger adds one alert."""
    cid = _onboard(client)
    # Tighten/loosen the stored structuring rule as a manager.
    rules = client.get("/monitoring/rules").json()
    struct_id = next(r["id"] for r in rules if r["ruleKey"] == "structuring")
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.patch(
        f"/monitoring/rules/{struct_id}",
        json={"params": {"amountThreshold": 10000, "minCount": 2, "windowMs": _DAY}},
    )

    auth_as("analyst1", ("analyst_l1",))
    ingest = client.post("/transactions", json=[_cash(f"C{i}", cid, 9000.0) for i in range(2)]).json()
    assert ingest["alertsCreated"] == 0  # live (minCount=3) raised nothing

    body = client.post(
        "/monitoring/simulate", json={"candidate": "stored", "compareTo": "live"}
    ).json()
    assert body["candidate"]["byTypology"].get("structuring", 0) >= 1
    assert body["champion"]["byTypology"].get("structuring", 0) == 0
    assert body["diff"]["added"] >= 1
    assert any(d["ruleKey"] == "structuring" for d in body["diff"]["addedDetail"])


# --- the sandbox boundary ----------------------------------------------------


def test_stored_rule_does_not_change_live_ingest(client, auth_as):
    """Sandbox-only v1: an aggressive stored rule must NOT alter live alerting.

    Create a structuring rule that fires on a single deposit; a live ingest of one
    cash credit must still raise nothing (live runs the built-in defaults), while a
    simulation of the stored ruleset *would* fire — proving the store is sandboxed."""
    cid = _onboard(client)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.post(
        "/monitoring/rules",
        json={
            "ruleKey": "STR-AGGRO",
            "name": "Trigger-happy structuring",
            "typology": "structuring",
            "params": {"amountThreshold": 10000, "minCount": 1, "windowMs": _DAY},
            "severity": "critical",
            "score": 0.95,
        },
    )

    auth_as("analyst1", ("analyst_l1",))
    ingest = client.post("/transactions", json=[_cash("ONE", cid, 9000.0)]).json()
    assert ingest["alertsCreated"] == 0  # live is unaffected by the stored rule

    body = client.post("/monitoring/simulate", json={"candidate": "stored", "compareTo": "none"}).json()
    # The stored ruleset (incl. the aggressive rule) WOULD fire in the sandbox.
    assert body["candidate"]["byTypology"].get("structuring", 0) >= 1


# --- RBAC (read floor; ingest excluded) --------------------------------------


def test_analyst_can_simulate(client, auth_as):
    cid = _onboard(client)
    client.post("/transactions", json=[_cash("A1", cid, 100.0)])
    auth_as("analyst1", ("analyst_l1",))
    assert client.post("/monitoring/simulate", json={}).status_code == 200


def test_ingest_role_cannot_simulate(client, auth_as):
    auth_as("feed", ("ingest",))
    assert client.post("/monitoring/simulate", json={}).status_code == 403
