"""CTR / threshold currency reporting (issue #302).

The objective-reporting stream (parallel to SAR): cash transactions whose
per-customer same-business-day aggregate meets the CTR threshold raise ONE CTR
obligation per (customer, business_day) — idempotent as more same-day cash
lands — with a deadline clock and a manager-gated file / exempt decision.
"""

import httpx

from app.config import settings
from app.ctr_repo import business_day_of
from app.main import app

# A fixed business day (UTC). 2026-06-15 12:00:00 UTC in epoch-ms; all the
# same-day transactions below share this day. A second day is +1 day.
DAY1_TS = 1_781_870_400_000  # 2026-06-19 12:00:00 UTC (within a single UTC day)
DAY2_TS = DAY1_TS + 24 * 3600 * 1000


def _mock_yente(results):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": results}}})

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _onboard(client, name="Acme Trading Co") -> str:
    """Onboard a clean (auto-activated) customer; return its id."""
    _mock_yente([])
    return client.post("/customers", json={"name": name}).json()["id"]


def _cash(ref: str, cid: str, amount: float, ts: int, currency: str = "USD") -> dict:
    return {
        "ref": ref,
        "customerId": cid,
        "amount": amount,
        "ts": ts,
        "direction": "credit",
        "channel": "cash",
        "currency": currency,
    }


# --- detection / aggregation -------------------------------------------------


def test_same_day_cash_over_threshold_creates_one_ctr(client, auth_as):
    cid = _onboard(client)
    # Two same-day cash deposits summing to >= 10,000 (the default threshold).
    body = client.post(
        "/transactions",
        json=[_cash("C1", cid, 6000.0, DAY1_TS), _cash("C2", cid, 5000.0, DAY1_TS)],
    ).json()
    assert body["stored"] == 2
    assert body["ctrReports"] == 1

    reports = client.get("/ctr").json()
    assert len(reports) == 1
    ctr = reports[0]
    assert ctr["customerId"] == cid
    assert ctr["businessDay"] == business_day_of(DAY1_TS)
    assert ctr["amount"] == 11000.0
    assert ctr["currency"] == "USD"
    assert set(ctr["txnRefs"]) == {"C1", "C2"}
    assert ctr["status"] == "draft"
    assert ctr["decision"] is None


def test_single_cash_at_threshold_creates_ctr(client, auth_as):
    cid = _onboard(client)
    body = client.post(
        "/transactions", json=[_cash("C1", cid, settings.ctr_threshold, DAY1_TS)]
    ).json()
    assert body["ctrReports"] == 1
    assert len(client.get("/ctr").json()) == 1


def test_under_threshold_creates_no_ctr(client, auth_as):
    cid = _onboard(client)
    body = client.post(
        "/transactions",
        json=[_cash("C1", cid, 4000.0, DAY1_TS), _cash("C2", cid, 5000.0, DAY1_TS)],
    ).json()
    # 9,000 < 10,000 threshold.
    assert body["ctrReports"] == 0
    assert client.get("/ctr").json() == []


def test_non_cash_is_ignored(client, auth_as):
    cid = _onboard(client)
    # Large transfers + wires + cards — none is cash, so no CTR even well over
    # the threshold.
    txns = [
        {"ref": "T1", "customerId": cid, "amount": 50000.0, "ts": DAY1_TS, "channel": "transfer"},
        {"ref": "W1", "customerId": cid, "amount": 80000.0, "ts": DAY1_TS, "channel": "wire"},
        {"ref": "A1", "customerId": cid, "amount": 20000.0, "ts": DAY1_TS, "channel": "card"},
    ]
    body = client.post("/transactions", json=txns).json()
    assert body["ctrReports"] == 0
    assert client.get("/ctr").json() == []


def test_more_same_day_cash_grows_the_same_ctr_idempotently(client, auth_as):
    cid = _onboard(client)
    # First batch crosses the threshold → one report.
    client.post(
        "/transactions",
        json=[_cash("C1", cid, 6000.0, DAY1_TS), _cash("C2", cid, 5000.0, DAY1_TS)],
    )
    first = client.get("/ctr").json()
    assert len(first) == 1
    ctr_id = first[0]["id"]
    assert first[0]["amount"] == 11000.0

    # A later same-day cash deposit GROWS the existing obligation, never a 2nd.
    body = client.post("/transactions", json=[_cash("C3", cid, 3000.0, DAY1_TS)]).json()
    assert body["ctrReports"] == 1  # the grown report
    after = client.get("/ctr").json()
    assert len(after) == 1  # still exactly ONE
    assert after[0]["id"] == ctr_id  # same obligation
    assert after[0]["amount"] == 14000.0
    assert set(after[0]["txnRefs"]) == {"C1", "C2", "C3"}


def test_reingesting_same_batch_does_not_duplicate_or_grow(client, auth_as):
    cid = _onboard(client)
    batch = [_cash("C1", cid, 6000.0, DAY1_TS), _cash("C2", cid, 5000.0, DAY1_TS)]
    client.post("/transactions", json=batch)
    # Re-ingest the identical batch: refs are idempotent (duplicates), so the
    # aggregate is unchanged and the report is neither duplicated nor re-grown.
    body = client.post("/transactions", json=batch).json()
    assert body["duplicates"] == 2
    assert body["ctrReports"] == 0
    reports = client.get("/ctr").json()
    assert len(reports) == 1
    assert reports[0]["amount"] == 11000.0


def test_distinct_business_days_are_separate_obligations(client, auth_as):
    cid = _onboard(client)
    client.post("/transactions", json=[_cash("D1", cid, 11000.0, DAY1_TS)])
    client.post("/transactions", json=[_cash("D2", cid, 12000.0, DAY2_TS)])
    reports = client.get("/ctr").json()
    assert len(reports) == 2
    days = {r["businessDay"] for r in reports}
    assert days == {business_day_of(DAY1_TS), business_day_of(DAY2_TS)}


def test_per_customer_isolation(client, auth_as):
    a = _onboard(client, "Customer A")
    b = _onboard(client, "Customer B")
    client.post("/transactions", json=[_cash("A1", a, 11000.0, DAY1_TS)])
    client.post("/transactions", json=[_cash("B1", b, 4000.0, DAY1_TS)])  # under
    reports = client.get("/ctr").json()
    assert len(reports) == 1
    assert reports[0]["customerId"] == a


# --- boundary: aggregation is over the whole business day in SQL, no row cap ---


def test_over_500_same_day_cash_still_aggregates(client, auth_as):
    """Regression (issue #302 review P1): the day aggregate is a SQL SUM over the
    whole UTC day, not a capped recent-row scan. >500 sub-threshold same-day cash
    deposits must still cross the threshold and raise the CTR — the old 500-row
    lookback would have missed the 501st row's contribution."""
    cid = _onboard(client)
    # 600 cash deposits of 100 each = 60,000 on one day (each well under the
    # threshold). With a 500-row cap the last 100 rows would be invisible.
    spread = 3600 * 1000  # spread inside the day so order is well-defined
    txns = [_cash(f"R{i}", cid, 100.0, DAY1_TS + (i % 12) * spread) for i in range(600)]
    body = client.post("/transactions", json=txns).json()
    assert body["stored"] == 600
    assert body["ctrReports"] == 1
    ctr = client.get("/ctr").json()[0]
    assert ctr["amount"] == 60000.0
    assert len(ctr["txnRefs"]) == 600  # every row is part of the aggregate


def test_backdated_cash_into_prior_day_creates_that_days_ctr(client, auth_as):
    """Regression (issue #302 review P1): a late/backdated cash transaction into a
    PRIOR day must aggregate that prior day — even when many newer rows exist —
    rather than being shadowed by a recent-row cap. Two days at threshold, ingested
    newest-first, then a backdated top-up to the older day."""
    cid = _onboard(client)
    # Fill the NEWER day with lots of cash first (would dominate a recent scan).
    newer = [_cash(f"N{i}", cid, 1000.0, DAY2_TS + i) for i in range(600)]
    client.post("/transactions", json=newer)
    # The older day starts just under threshold (no CTR yet).
    client.post("/transactions", json=[_cash("OLD1", cid, 9000.0, DAY1_TS)])
    day1 = business_day_of(DAY1_TS)
    assert all(r["businessDay"] != day1 for r in client.get("/ctr").json())

    # A backdated cash deposit into the OLDER day pushes it over the threshold.
    body = client.post("/transactions", json=[_cash("OLD2", cid, 2000.0, DAY1_TS)]).json()
    assert body["ctrReports"] == 1
    older = [r for r in client.get("/ctr").json() if r["businessDay"] == day1]
    assert len(older) == 1
    assert older[0]["amount"] == 11000.0
    assert set(older[0]["txnRefs"]) == {"OLD1", "OLD2"}


# --- per-currency partitioning (no cross-currency summing) --------------------


def test_mixed_currency_cash_day_is_partitioned_per_currency(client, auth_as):
    """Regression (issue #302 review P1): currencies are never summed. A
    6,000 USD + 5,000 EUR cash day is two INDEPENDENT sub-threshold legs — neither
    meets the 10,000 threshold on its own, so NO obligation is raised (the old
    cross-currency sum would have produced a spurious 11,000 USD CTR)."""
    cid = _onboard(client)
    body = client.post(
        "/transactions",
        json=[
            _cash("U1", cid, 6000.0, DAY1_TS, currency="USD"),
            _cash("E1", cid, 5000.0, DAY1_TS, currency="EUR"),
        ],
    ).json()
    assert body["ctrReports"] == 0
    assert client.get("/ctr").json() == []


def test_each_currency_judged_independently_against_threshold(client, auth_as):
    """A mixed-currency day where TWO currencies each independently cross the
    threshold yields TWO separate per-currency CTRs (and a third under-threshold
    currency yields none)."""
    cid = _onboard(client)
    body = client.post(
        "/transactions",
        json=[
            _cash("U1", cid, 7000.0, DAY1_TS, currency="USD"),
            _cash("U2", cid, 4000.0, DAY1_TS, currency="USD"),  # USD = 11,000
            _cash("E1", cid, 12000.0, DAY1_TS, currency="EUR"),  # EUR = 12,000
            _cash("G1", cid, 2000.0, DAY1_TS, currency="GBP"),  # GBP = 2,000 (under)
        ],
    ).json()
    assert body["ctrReports"] == 2
    reports = client.get("/ctr").json()
    assert len(reports) == 2
    by_ccy = {r["currency"]: r for r in reports}
    assert set(by_ccy) == {"USD", "EUR"}
    assert by_ccy["USD"]["amount"] == 11000.0
    assert set(by_ccy["USD"]["txnRefs"]) == {"U1", "U2"}
    assert by_ccy["EUR"]["amount"] == 12000.0
    assert by_ccy["EUR"]["txnRefs"] == ["E1"]
    # All three share the same customer + business day but are distinct rows.
    assert {r["businessDay"] for r in reports} == {business_day_of(DAY1_TS)}


def test_same_day_same_currency_still_grows_one_report(client, auth_as):
    """Per-currency partitioning does not break idempotent growth: more same-day
    SAME-currency cash grows the one currency's obligation, not a duplicate."""
    cid = _onboard(client)
    client.post(
        "/transactions",
        json=[
            _cash("U1", cid, 6000.0, DAY1_TS, currency="USD"),
            _cash("U2", cid, 5000.0, DAY1_TS, currency="USD"),
        ],
    )
    first = client.get("/ctr").json()
    assert len(first) == 1 and first[0]["currency"] == "USD"
    ctr_id = first[0]["id"]
    client.post("/transactions", json=[_cash("U3", cid, 3000.0, DAY1_TS, currency="USD")])
    after = client.get("/ctr").json()
    assert len(after) == 1
    assert after[0]["id"] == ctr_id
    assert after[0]["amount"] == 14000.0
    assert set(after[0]["txnRefs"]) == {"U1", "U2", "U3"}


# --- deadline clock ----------------------------------------------------------


def test_filing_deadline_is_business_day_start_plus_window(client, auth_as):
    cid = _onboard(client)
    client.post("/transactions", json=[_cash("C1", cid, 11000.0, DAY1_TS)])
    ctr = client.get("/ctr").json()[0]
    # Business-day start (UTC midnight) + the configured filing window.
    day = business_day_of(DAY1_TS)
    from datetime import datetime, timezone

    start = int(datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp() * 1000)
    assert ctr["filingDueTs"] == start + settings.ctr_filing_window_ms


# --- queue / filtering -------------------------------------------------------


def test_customer_ctr_endpoint(client, auth_as):
    cid = _onboard(client)
    client.post("/transactions", json=[_cash("C1", cid, 11000.0, DAY1_TS)])
    reports = client.get(f"/customers/{cid}/ctr").json()
    assert len(reports) == 1
    assert reports[0]["customerId"] == cid
    # Unknown customer → 404.
    assert client.get("/customers/nope/ctr").status_code == 404


def test_get_one_ctr_and_404(client, auth_as):
    cid = _onboard(client)
    client.post("/transactions", json=[_cash("C1", cid, 11000.0, DAY1_TS)])
    ctr_id = client.get("/ctr").json()[0]["id"]
    assert client.get(f"/ctr/{ctr_id}").json()["id"] == ctr_id
    assert client.get("/ctr/nope").status_code == 404


def test_status_filter(client, auth_as):
    cid = _onboard(client)
    client.post("/transactions", json=[_cash("C1", cid, 11000.0, DAY1_TS)])
    # Default status is draft; filing it removes it from the draft queue.
    ctr_id = client.get("/ctr").json()[0]["id"]
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.post(f"/ctr/{ctr_id}/decision", json={"decision": "file", "filedRef": "FIU-1"})
    auth_as("analyst1", ("analyst_l1",))
    assert client.get("/ctr?status=draft").json() == []
    filed = client.get("/ctr?status=filed").json()
    assert len(filed) == 1 and filed[0]["status"] == "filed"
    assert len(client.get("/ctr?status=all").json()) == 1


# --- file / exempt decision (manager-gated) ----------------------------------


def _ctr_id(client, cid: str) -> str:
    client.post("/transactions", json=[_cash("C1", cid, 11000.0, DAY1_TS)])
    return client.get("/ctr").json()[0]["id"]


def test_analyst_cannot_decide_ctr(client, auth_as):
    cid = _onboard(client)
    ctr_id = _ctr_id(client, cid)
    r = client.post(f"/ctr/{ctr_id}/decision", json={"decision": "file", "filedRef": "FIU-1"})
    assert r.status_code == 403


def test_manager_can_file_ctr_with_reference(client, auth_as):
    cid = _onboard(client)
    ctr_id = _ctr_id(client, cid)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/ctr/{ctr_id}/decision", json={"decision": "file", "filedRef": "FIU-2026-CTR-1"})
    assert r.status_code == 200, r.text
    ctr = r.json()
    assert ctr["status"] == "filed"
    assert ctr["decision"] == "file"
    assert ctr["filedRef"] == "FIU-2026-CTR-1"
    assert ctr["decidedTs"] is not None
    assert ctr["actor"] == "manager1"


def test_exempt_requires_a_rationale(client, auth_as):
    cid = _onboard(client)
    ctr_id = _ctr_id(client, cid)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    # exempt with no rationale → 422 (schema validation).
    assert client.post(f"/ctr/{ctr_id}/decision", json={"decision": "exempt"}).status_code == 422
    assert (
        client.post(f"/ctr/{ctr_id}/decision", json={"decision": "exempt", "rationale": "  "}).status_code
        == 422
    )
    ok = client.post(
        f"/ctr/{ctr_id}/decision",
        json={"decision": "exempt", "rationale": "Customer on the exemption list (cash-intensive retailer)."},
    )
    assert ok.status_code == 200, ok.text
    ctr = ok.json()
    assert ctr["status"] == "exempt"
    assert ctr["rationale"].startswith("Customer on the exemption list")


def test_file_requires_a_reference(client, auth_as):
    cid = _onboard(client)
    ctr_id = _ctr_id(client, cid)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    assert client.post(f"/ctr/{ctr_id}/decision", json={"decision": "file"}).status_code == 422


def test_invalid_decision_value_is_422(client, auth_as):
    cid = _onboard(client)
    ctr_id = _ctr_id(client, cid)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    assert client.post(f"/ctr/{ctr_id}/decision", json={"decision": "maybe"}).status_code == 422


def test_a_decided_ctr_is_terminal(client, auth_as):
    cid = _onboard(client)
    ctr_id = _ctr_id(client, cid)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.post(f"/ctr/{ctr_id}/decision", json={"decision": "file", "filedRef": "FIU-1"})
    again = client.post(
        f"/ctr/{ctr_id}/decision", json={"decision": "exempt", "rationale": "changed mind"}
    )
    assert again.status_code == 409


def test_decided_ctr_is_not_regrown_by_later_cash(client, auth_as):
    """Once filed/exempted a CTR's figures are frozen — a later same-day cash
    deposit does not silently re-open or re-grow the decided obligation."""
    cid = _onboard(client)
    ctr_id = _ctr_id(client, cid)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.post(f"/ctr/{ctr_id}/decision", json={"decision": "file", "filedRef": "FIU-1"})
    auth_as("analyst1", ("analyst_l1",))
    body = client.post("/transactions", json=[_cash("C9", cid, 7000.0, DAY1_TS)]).json()
    assert body["ctrReports"] == 0  # the decided report is frozen
    ctr = client.get(f"/ctr/{ctr_id}").json()
    assert ctr["status"] == "filed"
    assert ctr["amount"] == 11000.0  # unchanged
    assert "C9" not in ctr["txnRefs"]


# --- auth --------------------------------------------------------------------


def test_ctr_routes_listed_on_root(client, auth_as):
    routes = client.get("/").json()["routes"]
    assert "/ctr" in routes
    assert "/ctr/{id}/decision" in routes
    assert "/customers/{id}/ctr" in routes
