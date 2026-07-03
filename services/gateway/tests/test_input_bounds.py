"""Input-bound tests (issue #359, F9).

Create-path string fields must be bounded to their column widths. SQLite does not
enforce VARCHAR lengths, so an unbounded Pydantic field slips through unit tests
and 500s on Postgres (`StringDataRightTruncation`) — *after* side effects like the
screening run have committed. Bounding at the schema layer turns those into 422s
on both engines. `TransactionIn.ts` additionally needs range bounds: a negative
epoch-ms crashes `business_day_of` (OSError on Windows `fromtimestamp`), and a
far-future value games the monitoring window and SLA clocks.
"""

import httpx

from app.main import app

_LONG = "x" * 600  # > every 512-char column


def _mock_clean_yente():
    app.state.http = httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda r: httpx.Response(
                200, json={"responses": {"q1": {"status": 200, "results": []}}}
            )
        )
    )


def test_screen_name_bounded_to_column(client, auth_as):
    r = client.post("/screen", json={"name": _LONG})
    assert r.status_code == 422


def test_customer_name_bounded_to_column(client, auth_as):
    _mock_clean_yente()
    r = client.post("/customers", json={"name": _LONG})
    assert r.status_code == 422


def test_watchlist_name_bounded_to_column(client, auth_as):
    auth_as("manager1", ("manager_l2",))
    r = client.post("/watchlist", json={"name": _LONG})
    assert r.status_code == 422


def test_watchlist_update_notes_bounded_to_column(client, auth_as):
    """PATCH must be bounded like create: watchlist_entries.notes is
    VARCHAR(2000) (issue #359 review — the Update model was missed)."""
    auth_as("manager1", ("manager_l2",))
    created = client.post("/watchlist", json={"name": "Bounds Patch Target"})
    assert created.status_code in (200, 201), created.text
    eid = created.json()["id"]
    r = client.patch(f"/watchlist/{eid}", json={"notes": "n" * 3000})
    assert r.status_code == 422


def test_case_caption_and_entity_id_bounded(client, auth_as):
    r = client.post(
        "/cases",
        json={
            "entityId": "Q1",
            "entityCaption": _LONG,
            "subjectQuery": {"name": "ok"},
        },
    )
    assert r.status_code == 422
    r = client.post(
        "/cases",
        json={
            "entityId": "e" * 300,
            "entityCaption": "ok",
            "subjectQuery": {"name": "ok"},
        },
    )
    assert r.status_code == 422


def test_transaction_ts_must_be_in_range(client, auth_as):
    _mock_clean_yente()
    cid = client.post("/customers", json={"name": "Bounds Test Co"}).json()["id"]
    # Negative epoch-ms → 422 (was an OSError crash in business_day_of on Windows).
    r = client.post(
        "/transactions",
        json=[{"ref": "TS-NEG", "customerId": cid, "amount": 10.0, "ts": -5}],
    )
    assert r.status_code == 422
    # Absurd far-future value time → 422 (games monitoring windows / SLA clocks).
    r = client.post(
        "/transactions",
        json=[{"ref": "TS-3000", "customerId": cid, "amount": 10.0, "ts": 32503680000000}],
    )
    assert r.status_code == 422


def test_transaction_ref_bounded_to_column(client, auth_as):
    _mock_clean_yente()
    cid = client.post("/customers", json={"name": "Bounds Test Co 2"}).json()["id"]
    r = client.post(
        "/transactions",
        json=[{"ref": "R" * 100, "customerId": cid, "amount": 10.0}],
    )
    assert r.status_code == 422


def test_bounded_but_valid_inputs_still_accepted(client, auth_as):
    """The bounds must not reject legitimate long-ish values (regression guard)."""
    _mock_clean_yente()
    r = client.post("/screen", json={"name": "y" * 512})
    assert r.status_code == 200
    r = client.post("/customers", json={"name": "z" * 512})
    assert r.status_code in (200, 201)
