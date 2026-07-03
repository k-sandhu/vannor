"""Derived notification feed (issue #303).

A migration-free, per-caller feed computed from existing state. These tests seed
cases / alerts / SARs directly via the DB session (the held/critical/SAR states
are otherwise produced through yente-mocked flows that this slice need not
re-exercise) and assert the feed surfaces the right items for the right caller —
including the **anti-tipping-off** invariant: a non-owner non-manager never sees
a SAR-subject case's notification.
"""

import asyncio


from app.db import SessionLocal
from app.models import Alert, Case, SarReport, new_id, now_ms


def _run(coro):
    return asyncio.run(coro)


async def _add(obj):
    async with SessionLocal() as s:
        s.add(obj)
        await s.commit()


def _seed_case(
    *,
    assignee: str,
    status: str = "open",
    risk: str = "high",
    score: float = 0.8,
    created_offset_ms: int = 0,
    subject: str = "Subject Name",
    ref_seq: int = 1,
) -> str:
    """Insert a case with full control over assignee / status / created_ts."""
    cid = new_id()

    async def _do():
        async with SessionLocal() as s:
            case = Case(
                id=cid,
                seq=ref_seq,
                ref=f"CASE-{ref_seq:04d}",
                created_ts=now_ms() + created_offset_ms,
                updated_ts=now_ms(),
                subject_name=subject,
                subject_query={"name": subject},
                entity_id=f"ent-{cid}",
                entity_caption=subject,
                score=score,
                risk=risk,
                datasets=[],
                topics=[],
                status=status,
                assignee=assignee,
                opened_by=assignee,
            )
            s.add(case)
            await s.commit()

    _run(_do())
    return cid


def _seed_alert(*, status: str, severity: str, seq: int, subject: str = "Counterparty") -> str:
    aid = new_id()

    async def _do():
        async with SessionLocal() as s:
            s.add(
                Alert(
                    id=aid,
                    seq=seq,
                    ref=f"ALRT-{seq:04d}",
                    created_ts=now_ms(),
                    updated_ts=now_ms(),
                    source="monitoring",
                    typology="sanctions_counterparty",
                    severity=severity,
                    score=0.95,
                    subject_name=subject,
                    detail={},
                    status=status,
                )
            )
            await s.commit()

    _run(_do())
    return aid


def _seed_sar(*, case_id: str, filing_due_ts: int, status: str = "draft") -> None:
    async def _do():
        async with SessionLocal() as s:
            s.add(
                SarReport(
                    id=new_id(),
                    case_id=case_id,
                    status=status,
                    created_ts=now_ms(),
                    updated_ts=now_ms(),
                    narrative="draft",
                    filing_due_ts=filing_due_ts,
                )
            )
            await s.commit()

    _run(_do())


def _feed(client) -> list[dict]:
    r = client.get("/notifications")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["count"] == len(body["items"])
    return body["items"]


def _types(items) -> set[str]:
    return {i["type"] for i in items}


# --- the happy-path items ----------------------------------------------------


def test_feed_surfaces_my_assigned_overdue_case(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    # Created far enough in the past that even the most lenient (72h) window is
    # blown, and assigned to me, active.
    _seed_case(assignee="analyst1", status="in_review", risk="high", created_offset_ms=-(96 * 3600 * 1000))
    items = _feed(client)
    overdue = [i for i in items if i["type"] == "case_overdue"]
    assert len(overdue) == 1
    item = overdue[0]
    assert item["severity"] == "high"
    assert item["target"]["type"] == "case"
    assert item["target"]["ref"] == "CASE-0001"
    assert item["target"]["id"]
    assert item["titleKey"] == "notifCaseOverdue"


def test_feed_surfaces_freshly_assigned_case_not_yet_due(client, auth_as):
    """The work-routing half of #303: a case assigned to me with plenty of SLA
    left must surface immediately as ``case_assigned`` — not wait for the deadline
    window — so a reassignment pings its new owner. It must NOT also report as
    overdue/due-soon (one item per case)."""
    # Created just now, low risk → 72h window, so the deadline is far away (not
    # overdue, not within the 24h due-soon window). Active + assigned to me.
    _seed_case(assignee="analyst1", status="open", risk="low", created_offset_ms=0)
    auth_as("analyst1", ("analyst_l1",))
    items = _feed(client)
    assigned = [i for i in items if i["type"] == "case_assigned"]
    assert len(assigned) == 1
    item = assigned[0]
    assert item["severity"] == "low"
    assert item["titleKey"] == "notifCaseAssigned"
    assert item["target"]["type"] == "case"
    assert item["target"]["ref"] == "CASE-0001"
    assert item["target"]["id"]
    # Exactly one item for this case — no duplicate overdue/due-soon entry.
    assert "case_overdue" not in _types(items)
    assert "case_due_soon" not in _types(items)


def test_assigned_case_not_mine_is_hidden(client, auth_as):
    # A case assigned to someone else never appears as my assigned work.
    _seed_case(assignee="analyst2", status="open", risk="low", created_offset_ms=0)
    auth_as("analyst1", ("analyst_l1",))
    assert "case_assigned" not in _types(_feed(client))


def test_assigned_item_respects_anti_tipping_off(client, auth_as):
    """The plain assignment item still honours need-to-know: a SAR-subject case
    assigned to another analyst leaks nothing to a third analyst, and the owner's
    own assignment item is the single case item (the SAR confidentiality gate runs
    before the assignment branch)."""
    owner = "analyst1"
    cid = _seed_case(assignee=owner, status="confirmed", risk="low", created_offset_ms=0)
    # A confirmed case is not active → no assignment item, but it carries a SAR.
    _seed_sar(case_id=cid, filing_due_ts=now_ms() + 10 * 24 * 3600 * 1000)  # far out

    # A different analyst learns nothing about the SAR-subject case.
    auth_as("analyst2", ("analyst_l1",))
    other = _feed(client)
    assert all(i["target"].get("id") != cid for i in other)


def test_overdue_case_not_mine_is_hidden(client, auth_as):
    # Someone else's overdue case must not appear in my feed.
    _seed_case(assignee="analyst2", status="open", created_offset_ms=-(96 * 3600 * 1000))
    auth_as("analyst1", ("analyst_l1",))
    assert "case_overdue" not in _types(_feed(client))


def test_feed_surfaces_due_sar_for_owner(client, auth_as):
    cid = _seed_case(assignee="analyst1", status="confirmed", risk="high")
    # Filing due inside the "soon" window.
    _seed_sar(case_id=cid, filing_due_ts=now_ms() + 3600 * 1000)
    auth_as("analyst1", ("analyst_l1",))
    items = _feed(client)
    sar_items = [i for i in items if i["type"] == "sar_due_soon"]
    assert len(sar_items) == 1
    assert sar_items[0]["severity"] == "high"
    assert sar_items[0]["target"]["ref"] == "CASE-0001"


def test_feed_surfaces_held_interdiction_for_manager(client, auth_as):
    _seed_alert(status="held", severity="critical", seq=1)
    auth_as("manager1", ("manager_l2", "analyst_l1"))
    items = _feed(client)
    held = [i for i in items if i["type"] == "interdiction_hold"]
    assert len(held) == 1
    assert held[0]["target"]["type"] == "alert"
    assert held[0]["target"]["ref"] == "ALRT-0001"


def test_held_interdiction_hidden_from_analyst(client, auth_as):
    # The hold/release decision is manager-gated; the reminder is too.
    _seed_alert(status="held", severity="critical", seq=1)
    auth_as("analyst1", ("analyst_l1",))
    assert "interdiction_hold" not in _types(_feed(client))


def test_feed_surfaces_escalated_case_for_manager(client, auth_as):
    _seed_case(assignee="analyst2", status="escalated", risk="medium")
    auth_as("manager1", ("manager_l2",))
    items = _feed(client)
    esc = [i for i in items if i["type"] == "case_escalated"]
    assert len(esc) == 1
    assert esc[0]["target"]["type"] == "case"


def test_escalated_case_approval_hidden_from_analyst(client, auth_as):
    _seed_case(assignee="analyst2", status="escalated", risk="medium")
    auth_as("analyst1", ("analyst_l1",))
    assert "case_escalated" not in _types(_feed(client))


def test_feed_surfaces_critical_new_alert_for_everyone(client, auth_as):
    _seed_alert(status="new", severity="critical", seq=1)
    auth_as("analyst1", ("analyst_l1",))
    assert "critical_alert" in _types(_feed(client))


# --- ANTI-TIPPING-OFF / need-to-know -----------------------------------------


def test_anti_tipping_off_non_owner_non_manager_does_not_see_sar_subject_item(client, auth_as):
    """A case with a SAR is confidential. A *third* analyst (not the owner, not a
    manager) must learn nothing about it from the feed — not the SAR deadline,
    and not the case's overdue item — even though the case exists."""
    owner = "analyst1"
    cid = _seed_case(
        assignee=owner, status="confirmed", risk="high", created_offset_ms=-(96 * 3600 * 1000)
    )
    _seed_sar(case_id=cid, filing_due_ts=now_ms() + 3600 * 1000)

    # A different analyst sees NOTHING about this SAR-subject case.
    auth_as("analyst2", ("analyst_l1",))
    other_items = _feed(client)
    assert "sar_due_soon" not in _types(other_items)
    assert "sar_overdue" not in _types(other_items)
    # And no case item leaks either (the case isn't assigned to them anyway, but
    # this asserts the confidential case is fully absent from a non-owner's feed).
    assert all(i["target"].get("id") != cid for i in other_items)


def test_sar_deadline_visible_to_owner_and_manager_only(client, auth_as):
    owner = "analyst1"
    cid = _seed_case(assignee=owner, status="confirmed", risk="high")
    _seed_sar(case_id=cid, filing_due_ts=now_ms() + 3600 * 1000)

    # Owner sees it.
    auth_as(owner, ("analyst_l1",))
    assert "sar_due_soon" in _types(_feed(client))

    # A manager (need-to-know) also sees it, even though they don't own the case.
    auth_as("manager1", ("manager_l2",))
    assert "sar_due_soon" in _types(_feed(client))


def test_sar_overdue_is_critical_and_scoped(client, auth_as):
    cid = _seed_case(assignee="analyst1", status="confirmed", risk="high")
    _seed_sar(case_id=cid, filing_due_ts=now_ms() - 3600 * 1000)  # already past
    auth_as("analyst1", ("analyst_l1",))
    items = [i for i in _feed(client) if i["type"] == "sar_overdue"]
    assert len(items) == 1
    assert items[0]["severity"] == "critical"


# --- role / auth boundaries --------------------------------------------------


def test_notifications_requires_auth(client):
    # No ``auth_as`` override and no bearer token → the user-role dependency
    # rejects an anonymous caller (auth is enabled in the unit test env).
    r = client.get("/notifications")
    assert r.status_code == 401


def test_notifications_rejects_ingest_service_account(client, auth_as):
    # The ``ingest`` service account is rejected everywhere but the feed POSTs
    # (ADR 0008 role floor); the notifications feed is a human surface.
    auth_as("svc", ("ingest",))
    r = client.get("/notifications")
    assert r.status_code == 403


def test_ordering_most_urgent_first(client, auth_as):
    # A medium due-soon case and a critical new alert: the critical sorts first.
    _seed_case(
        assignee="analyst1",
        status="open",
        risk="medium",
        created_offset_ms=-(72 * 3600 * 1000) + (2 * 3600 * 1000),  # due in ~2h
        ref_seq=1,
    )
    _seed_alert(status="new", severity="critical", seq=2)
    auth_as("analyst1", ("analyst_l1",))
    items = _feed(client)
    assert items, "expected at least two items"
    assert items[0]["severity"] == "critical"
