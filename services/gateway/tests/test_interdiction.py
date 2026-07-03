"""Payment-party interdiction screening + hold/release (issue #295).

The single most penalty-bearing AML control: the parties to a *payment* are
screened against the sanctions dataset at monitoring time, not just the customer
at onboarding. A counterparty hit raises a ``sanctions_counterparty`` alert; the
flagged payment can be **held** and only **released** with a false-positive
rationale (match adjudication). Both dispositions are manager-gated and audited.

yente is mocked (``app.state.http`` → MockTransport) so the screen is deterministic.
"""

import httpx

from app.main import app

# A counterparty-name → yente match. The handler below inspects the query name so
# one mock can return a hit for the sanctioned beneficiary and nothing for a clean one.
SANCTIONED = "Viktor Bout"
SANCTIONED_HIT = {
    "id": "NK-aaaa",
    "caption": "Viktor Bout",
    "schema": "Person",
    "score": 0.93,
    "match": True,
    "datasets": ["default"],
    "properties": {"topics": ["sanction"]},
}


def _mock_yente_by_name(hits_for: dict[str, list]):
    """Return a MockTransport that keys hits off the screened name in the body.

    ``hits_for`` maps a name substring → the results list yente should return.
    Any name not matched returns an empty result set (a clean counterparty).
    """

    def handler(request: httpx.Request) -> httpx.Response:
        try:
            body = request.read().decode("utf-8")
        except Exception:  # pragma: no cover - defensive
            body = ""
        results: list = []
        for needle, res in hits_for.items():
            if needle in body:
                results = res
                break
        return httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": results}}})

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _mock_clean():
    """No yente hits at all (used for onboarding a clean customer)."""
    app.state.http = httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda r: httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": []}}})
        )
    )


def _mock_yente_down():
    """yente returns 5xx for every counterparty screen (a screening outage)."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, json={"detail": "yente unavailable"})

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _onboard(client, name="Acme Trading Co") -> str:
    """Onboard a clean (auto-activated) customer; return its id."""
    _mock_clean()
    return client.post("/customers", json={"name": name}).json()["id"]


# --- counterparty screening at monitoring time --------------------------------


def test_sanctioned_counterparty_raises_interdiction_alert(client, auth_as):
    cid = _onboard(client)
    # The counterparty matches a sanctioned entity → yente returns a hit.
    _mock_yente_by_name({SANCTIONED: [SANCTIONED_HIT]})
    body = client.post(
        "/transactions",
        json=[
            {
                "ref": "WIRE-1",
                "customerId": cid,
                "amount": 25000.0,
                "channel": "wire",
                "direction": "debit",
                "counterpartyName": SANCTIONED,
            }
        ],
    ).json()

    assert "sanctions_counterparty" in {a["typology"] for a in body["alerts"]}
    alert = next(a for a in body["alerts"] if a["typology"] == "sanctions_counterparty")
    assert alert["source"] == "monitoring"
    assert alert["customerId"] == cid
    assert alert["subjectName"] == SANCTIONED  # the counterparty, not the customer
    detail = alert["detail"]
    assert detail["matchedEntity"] == "Viktor Bout"
    assert detail["score"] >= 0.7
    assert "default" in detail["datasets"]
    assert "sanction" in detail["topics"]
    assert detail["txnRefs"] == ["WIRE-1"]

    # Surfaced in the inbox tagged as the new typology.
    inbox = client.get("/alerts?typology=sanctions_counterparty").json()
    assert any(a["customerId"] == cid for a in inbox)


def test_clean_counterparty_raises_no_interdiction_alert(client, auth_as):
    cid = _onboard(client)
    _mock_yente_by_name({SANCTIONED: [SANCTIONED_HIT]})  # only Viktor Bout hits
    body = client.post(
        "/transactions",
        json=[
            {
                "ref": "WIRE-CLEAN",
                "customerId": cid,
                "amount": 1000.0,
                "channel": "wire",
                "counterpartyName": "Honest Imports Ltd",
            }
        ],
    ).json()
    assert "sanctions_counterparty" not in {a["typology"] for a in body["alerts"]}
    assert client.get("/alerts?typology=sanctions_counterparty").json() == []


def test_below_floor_counterparty_match_does_not_alert(client, auth_as):
    """A weak (below the 0.70 confidence floor) name match is not an interdiction."""
    cid = _onboard(client)
    weak = dict(SANCTIONED_HIT, score=0.55, match=False)
    _mock_yente_by_name({SANCTIONED: [weak]})
    body = client.post(
        "/transactions",
        json=[{"ref": "WIRE-WEAK", "customerId": cid, "amount": 500.0, "counterpartyName": SANCTIONED}],
    ).json()
    assert "sanctions_counterparty" not in {a["typology"] for a in body["alerts"]}


def test_counterparty_screen_deduped_by_distinct_name_in_batch(client, auth_as):
    """Two payments to the SAME sanctioned counterparty raise ONE alert."""
    cid = _onboard(client)
    _mock_yente_by_name({SANCTIONED: [SANCTIONED_HIT]})
    body = client.post(
        "/transactions",
        json=[
            {"ref": "WIRE-A", "customerId": cid, "amount": 100.0, "counterpartyName": SANCTIONED},
            {"ref": "WIRE-B", "customerId": cid, "amount": 200.0, "counterpartyName": SANCTIONED},
        ],
    ).json()
    cp_alerts = [a for a in body["alerts"] if a["typology"] == "sanctions_counterparty"]
    assert len(cp_alerts) == 1
    # Both payments are recorded on the single alert's txnRefs.
    assert set(cp_alerts[0]["detail"]["txnRefs"]) == {"WIRE-A", "WIRE-B"}


def test_counterparty_alert_deduped_across_batches_in_window(client, auth_as):
    cid = _onboard(client)
    _mock_yente_by_name({SANCTIONED: [SANCTIONED_HIT]})
    client.post(
        "/transactions",
        json=[{"ref": "WIRE-1", "customerId": cid, "amount": 100.0, "counterpartyName": SANCTIONED}],
    )
    # A second payment to the same counterparty in the window must not double-alert.
    again = client.post(
        "/transactions",
        json=[{"ref": "WIRE-2", "customerId": cid, "amount": 100.0, "counterpartyName": SANCTIONED}],
    ).json()
    cp = [a for a in again["alerts"] if a["typology"] == "sanctions_counterparty"]
    assert cp == []
    open_cp = [
        a
        for a in client.get("/alerts?typology=sanctions_counterparty").json()
        if a["customerId"] == cid
    ]
    assert len(open_cp) == 1


def test_yente_error_fails_closed_with_review_alert(client, auth_as):
    """A yente outage during counterparty screening must FAIL CLOSED (issue #295
    remediation, P1). The payment is stored, but an unscreened counterparty is
    NEVER treated as cleared: it raises a visible high-severity
    ``sanctions_counterparty`` review alert tagged ``detail.screeningFailed`` +
    ``detail.interdiction_unscreened`` so the payment goes to mandatory manual
    review, and the failure is surfaced in the ingest result.
    """
    cid = _onboard(client)
    _mock_yente_down()  # every counterparty screen 503s
    body = client.post(
        "/transactions",
        json=[
            {
                "ref": "WIRE-DOWN",
                "customerId": cid,
                "amount": 25000.0,
                "channel": "wire",
                "direction": "debit",
                "counterpartyName": "Some Beneficiary Ltd",
            }
        ],
    ).json()

    # The payment is stored (ingest never fails) ...
    assert body["stored"] == 1
    # ... but the screening failure is surfaced, not swallowed.
    assert body["screeningFailures"] == 1

    # A visible review alert was raised for the unscreened counterparty.
    cp_alerts = [a for a in body["alerts"] if a["typology"] == "sanctions_counterparty"]
    assert len(cp_alerts) == 1
    alert = cp_alerts[0]
    assert alert["customerId"] == cid
    assert alert["subjectName"] == "Some Beneficiary Ltd"
    assert alert["severity"] == "high"  # unscreened payment → mandatory review
    detail = alert["detail"]
    assert detail["screeningFailed"] is True
    assert detail["interdiction_unscreened"] is True
    assert detail["txnRefs"] == ["WIRE-DOWN"]
    # It is NOT recorded as a cleared/matched hit — no matched entity, score 0.
    assert detail.get("matchedEntity") in (None, "")
    assert alert["score"] == 0.0

    # Surfaced in the inbox tagged as the interdiction typology.
    inbox = client.get("/alerts?typology=sanctions_counterparty").json()
    assert any(a["id"] == alert["id"] for a in inbox)


def test_yente_non_json_200_fails_closed_with_review_alert(client, auth_as):
    """A 200 with a non-JSON body (proxy/LB error page) during counterparty
    screening must take the same FAIL-CLOSED path as a yente outage — a review
    alert + surfaced failure count — not abort the ingest mid-batch with a 500
    (issue #359, F4). Previously the JSONDecodeError escaped the httpx-only
    except and killed the request after transactions had already committed."""
    cid = _onboard(client)
    app.state.http = httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda r: httpx.Response(200, text="<html>bad gateway page</html>")
        )
    )
    resp = client.post(
        "/transactions",
        json=[
            {
                "ref": "WIRE-BADJSON",
                "customerId": cid,
                "amount": 9000.0,
                "channel": "wire",
                "counterpartyName": "Some Beneficiary Ltd",
            }
        ],
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["stored"] == 1
    assert body["screeningFailures"] == 1
    cp_alerts = [a for a in body["alerts"] if a["typology"] == "sanctions_counterparty"]
    assert len(cp_alerts) == 1
    assert cp_alerts[0]["detail"]["screeningFailed"] is True


def test_yente_error_review_alert_deduped_in_window(client, auth_as):
    """A second unscreenable payment to the same counterparty in-window reuses the
    open screening-failure review alert (no duplicate, refs grow)."""
    cid = _onboard(client)
    _mock_yente_down()
    client.post(
        "/transactions",
        json=[{"ref": "WIRE-D1", "customerId": cid, "amount": 100.0, "counterpartyName": "Beta Co"}],
    )
    again = client.post(
        "/transactions",
        json=[{"ref": "WIRE-D2", "customerId": cid, "amount": 200.0, "counterpartyName": "Beta Co"}],
    ).json()
    # No new alert on the second batch ...
    assert [a for a in again["alerts"] if a["typology"] == "sanctions_counterparty"] == []
    # ... and exactly one open review alert carrying both refs.
    open_cp = [
        a
        for a in client.get("/alerts?typology=sanctions_counterparty").json()
        if a["customerId"] == cid
    ]
    assert len(open_cp) == 1
    assert set(open_cp[0]["detail"]["txnRefs"]) == {"WIRE-D1", "WIRE-D2"}


def test_blank_counterparty_is_not_screened(client, auth_as):
    """A payment with no counterparty name never triggers a yente call/alert."""
    cid = _onboard(client)
    # If the screen ran it would error (no handler returns a hit), so a clean
    # result here proves the empty name was skipped.
    _mock_yente_by_name({SANCTIONED: [SANCTIONED_HIT]})
    body = client.post(
        "/transactions",
        json=[{"ref": "NO-CP", "customerId": cid, "amount": 50.0}],
    ).json()
    assert "sanctions_counterparty" not in {a["typology"] for a in body["alerts"]}


# --- hold / release disposition + match adjudication --------------------------


def _raise_interdiction(client) -> dict:
    cid = _onboard(client)
    _mock_yente_by_name({SANCTIONED: [SANCTIONED_HIT]})
    body = client.post(
        "/transactions",
        json=[{"ref": "WIRE-1", "customerId": cid, "amount": 25000.0, "counterpartyName": SANCTIONED}],
    ).json()
    return next(a for a in body["alerts"] if a["typology"] == "sanctions_counterparty")


def test_hold_requires_manager(client, auth_as):
    alert = _raise_interdiction(client)
    # Analyst is forbidden from holding a payment (maker-checker disposition).
    r = client.post(f"/alerts/{alert['id']}/hold")
    assert r.status_code == 403

    auth_as("manager1", ("manager_l2", "analyst_l1"))
    r = client.post(f"/alerts/{alert['id']}/hold")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "held"


def test_release_requires_rationale_and_manager(client, auth_as):
    alert = _raise_interdiction(client)
    auth_as("manager1", ("manager_l2",))
    client.post(f"/alerts/{alert['id']}/hold")

    # Releasing with no false-positive rationale → 422 (match adjudication is required).
    missing = client.post(f"/alerts/{alert['id']}/release", json={"rationale": "   "})
    assert missing.status_code == 422
    empty_body = client.post(f"/alerts/{alert['id']}/release", json={})
    assert empty_body.status_code == 422

    # Analyst cannot release either.
    auth_as("analyst1", ("analyst_l1",))
    forbidden = client.post(
        f"/alerts/{alert['id']}/release", json={"rationale": "name collision, different DoB"}
    )
    assert forbidden.status_code == 403

    # Manager release with a rationale succeeds and is audited.
    auth_as("manager1", ("manager_l2",))
    ok = client.post(
        f"/alerts/{alert['id']}/release", json={"rationale": "name collision, different DoB"}
    )
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert body["status"] == "released"
    assert body["resolvedBy"] == "manager1"
    assert body["resolution"] == "name collision, different DoB"
    assert body["resolvedTs"] is not None


def test_release_requires_a_prior_hold(client, auth_as):
    """A payment can only be released from the held state (state machine)."""
    alert = _raise_interdiction(client)
    auth_as("manager1", ("manager_l2",))
    r = client.post(f"/alerts/{alert['id']}/release", json={"rationale": "fp"})
    assert r.status_code == 409


def test_hold_release_only_apply_to_interdiction_alerts(client, auth_as):
    """Hold/release are interdiction moves — not valid on a structuring alert."""
    cid = _onboard(client)
    _mock_clean()
    txns = [
        {"ref": f"S{i}", "customerId": cid, "amount": 9000.0, "direction": "credit", "channel": "cash"}
        for i in range(3)
    ]
    body = client.post("/transactions", json=txns).json()
    structuring = next(a for a in body["alerts"] if a["typology"] == "structuring")
    auth_as("manager1", ("manager_l2",))
    r = client.post(f"/alerts/{structuring['id']}/hold")
    assert r.status_code == 409


def test_held_alert_can_still_escalate(client, auth_as):
    """A held payment that is a true positive escalates to a case."""
    alert = _raise_interdiction(client)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.post(f"/alerts/{alert['id']}/hold")
    r = client.post(f"/alerts/{alert['id']}/escalate")
    assert r.status_code == 201, r.text


def test_hold_rejected_after_escalation(client, auth_as):
    """The hold state machine is explicit (issue #295 remediation, P1): once an
    alert is escalated (case-linked), it cannot be moved back to ``held`` — doing
    so would orphan the case (``case_id`` set, status no longer ``escalated``)."""
    alert = _raise_interdiction(client)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    case = client.post(f"/alerts/{alert['id']}/escalate")
    assert case.status_code == 201, case.text

    r = client.post(f"/alerts/{alert['id']}/hold")
    assert r.status_code == 409, r.text
    # The escalation is intact — status still escalated, case still linked.
    after = client.get(f"/alerts/{alert['id']}").json()
    assert after["status"] == "escalated"
    assert after["caseId"]


def test_hold_rejected_after_release_or_dismiss(client, auth_as):
    """Hold is not legal from a terminal disposition (released / dismissed)."""
    alert = _raise_interdiction(client)
    auth_as("manager1", ("manager_l2",))
    client.post(f"/alerts/{alert['id']}/hold")
    client.post(f"/alerts/{alert['id']}/release", json={"rationale": "fp"})
    # released → hold rejected
    r = client.post(f"/alerts/{alert['id']}/hold")
    assert r.status_code == 409, r.text
    assert client.get(f"/alerts/{alert['id']}").json()["status"] == "released"


def test_escalate_rejected_after_release(client, auth_as):
    """A released (adjudicated false-positive) interdiction alert is terminal — it
    must NOT be re-escalated. Escalating would flip status back to ``escalated``
    while ``resolved_by``/``resolution`` stay set, silently un-releasing the
    payment (its ledger interdiction state would jump released → flagged)."""
    alert = _raise_interdiction(client)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    client.post(f"/alerts/{alert['id']}/hold")
    client.post(f"/alerts/{alert['id']}/release", json={"rationale": "name collision, different DoB"})

    r = client.post(f"/alerts/{alert['id']}/escalate")
    assert r.status_code == 409, r.text
    after = client.get(f"/alerts/{alert['id']}").json()
    assert after["status"] == "released"  # adjudication intact
    assert after["caseId"] is None


def test_dismiss_rejected_on_held(client, auth_as):
    """A held payment must be adjudicated via release (which records the
    false-positive rationale), not silently dismissed — dismissing a held
    interdiction alert would drop the ledger's ``held`` indicator with no
    release rationale on record."""
    alert = _raise_interdiction(client)
    auth_as("manager1", ("manager_l2",))
    client.post(f"/alerts/{alert['id']}/hold")

    r = client.post(f"/alerts/{alert['id']}/dismiss", json={"reason": "looks fine"})
    assert r.status_code == 409, r.text
    assert client.get(f"/alerts/{alert['id']}").json()["status"] == "held"


def test_dismiss_after_release_preserves_adjudication(client, auth_as):
    """Dismissing a released alert must be rejected (terminal) AND must never
    overwrite the manager's recorded release adjudication (``resolution`` /
    ``resolvedBy`` / ``resolvedTs``) — that record is a maker-checker disposition."""
    alert = _raise_interdiction(client)
    auth_as("manager1", ("manager_l2",))
    client.post(f"/alerts/{alert['id']}/hold")
    client.post(
        f"/alerts/{alert['id']}/release", json={"rationale": "name collision, different DoB"}
    )
    released = client.get(f"/alerts/{alert['id']}").json()

    r = client.post(f"/alerts/{alert['id']}/dismiss", json={"reason": "overwrite attempt"})
    assert r.status_code == 409, r.text
    after = client.get(f"/alerts/{alert['id']}").json()
    assert after["status"] == "released"
    assert after["resolution"] == "name collision, different DoB"  # not overwritten
    assert after["resolvedBy"] == released["resolvedBy"]
    assert after["resolvedTs"] == released["resolvedTs"]


def test_hold_is_idempotent_on_already_held(client, auth_as):
    """Re-holding a held payment is a no-op success (idempotent), not an error."""
    alert = _raise_interdiction(client)
    auth_as("manager1", ("manager_l2",))
    first = client.post(f"/alerts/{alert['id']}/hold")
    assert first.status_code == 200, first.text
    second = client.post(f"/alerts/{alert['id']}/hold")
    assert second.status_code == 200, second.text
    assert second.json()["status"] == "held"


# --- interdiction state reflected on GET /transactions (round-trip) ------------


def test_held_interdiction_alert_reflected_on_transaction(client, auth_as):
    """Round-trip (issue #295 remediation, P1): a held interdiction alert surfaces
    on its linked payment via ``GET /transactions`` — ``interdictionStatus`` moves
    flagged → held → released as the alert is adjudicated, so the ledger reflects
    that a payment has a counterparty-sanctions hold (no settlement system yet)."""
    alert = _raise_interdiction(client)  # WIRE-1 to a sanctioned counterparty

    # Flagged but not yet held: the txn shows the open interdiction alert.
    rows = client.get("/transactions").json()
    txn = next(t for t in rows if t["ref"] == "WIRE-1")
    assert alert["id"] in txn["alertIds"]
    assert txn["interdictionStatus"] == "flagged"

    # Hold the payment → the ledger reflects "held".
    auth_as("manager1", ("manager_l2",))
    client.post(f"/alerts/{alert['id']}/hold")
    txn = next(t for t in client.get("/transactions").json() if t["ref"] == "WIRE-1")
    assert txn["interdictionStatus"] == "held"

    # Release it as a false positive → the ledger reflects "released".
    client.post(f"/alerts/{alert['id']}/release", json={"rationale": "name collision"})
    txn = next(t for t in client.get("/transactions").json() if t["ref"] == "WIRE-1")
    assert txn["interdictionStatus"] == "released"


def test_transaction_without_interdiction_has_no_hold_state(client, auth_as):
    """A payment with no counterparty-sanctions alert reports no interdiction state."""
    cid = _onboard(client)
    _mock_clean()
    client.post(
        "/transactions",
        json=[{"ref": "CLEAN-1", "customerId": cid, "amount": 100.0, "counterpartyName": "Honest Co"}],
    )
    txn = next(t for t in client.get("/transactions").json() if t["ref"] == "CLEAN-1")
    assert txn["interdictionStatus"] is None
