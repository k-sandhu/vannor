"""Assistant tool-registry tests (ADR 0012, issue #119).

The registry is the assistant's security boundary: every tool re-applies the
route's role gate from **verified JWT claims** (never chat text), validates args
strictly (``extra="forbid"``), and writes an append-only ``AssistantAction``
audit row tagged ``source=assistant`` for every attempt — executed, refused or
failed. The LLM is never involved here; yente is httpx.MockTransport.
"""

from __future__ import annotations

import httpx
import pytest
from sqlalchemy import select

from app.assistant import tools
from app.db import SessionLocal
from app.models import AssistantAction, ScreeningRun

pytestmark = pytest.mark.usefixtures("reset_db")

ANALYST = {"preferred_username": "analyst1", "realm_access": {"roles": ["analyst_l1"]}}
AUDITOR = {"preferred_username": "auditor1", "realm_access": {"roles": ["auditor"]}}
INGEST = {"preferred_username": "core-ingest", "realm_access": {"roles": ["ingest"]}}

SAMPLE_YENTE_RESPONSE = {
    "responses": {
        "q1": {
            "status": 200,
            "results": [
                {
                    "id": "Q7747",
                    "caption": "Vladimir Putin",
                    "schema": "Person",
                    "score": 0.95,
                    "match": True,
                    "datasets": ["default"],
                    "properties": {"topics": ["role.pep", "sanction"]},
                },
                {
                    "id": "demo-bl-001",
                    "caption": "Demo Watchlist Person",
                    "schema": "Person",
                    "score": 0.88,
                    "match": False,
                    "datasets": ["demo_local_blacklist"],
                    "properties": {"topics": ["sanction"]},
                },
            ],
        }
    }
}


def _yente_ok() -> httpx.AsyncClient:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=SAMPLE_YENTE_RESPONSE)

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _yente_down() -> httpx.AsyncClient:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("boom")

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def _actions() -> list[AssistantAction]:
    async with SessionLocal() as s:
        rows = await s.scalars(select(AssistantAction).order_by(AssistantAction.id))
        return list(rows.all())


async def _execute(name: str, args, user: dict, http: httpx.AsyncClient | None = None):
    async with SessionLocal() as session:
        return await tools.execute(
            name,
            args,
            session=session,
            http=http or _yente_ok(),
            user=user,
            conversation_id="conv-test",
        )


# --- refusal paths (the security boundary) ------------------------------------


async def test_unknown_tool_is_refused_and_audited():
    """A tool the registry doesn't know (e.g. a hallucinated mutation) is never
    executed — it is refused and the attempt is recorded."""
    result = await _execute("create_watchlist_entry", {"name": "Ivan Petrov"}, ANALYST)
    assert result.status == "refused"

    rows = await _actions()
    assert len(rows) == 1
    row = rows[0]
    assert row.tool == "create_watchlist_entry"
    assert row.status == "refused"
    assert row.source == "assistant"
    assert row.actor == "analyst1"
    assert row.conversation_id == "conv-test"


async def test_ingest_role_is_refused_on_every_tool():
    """The ingest service account holds no business role — the role floor
    (ADR 0008) applies inside the registry too."""
    result = await _execute("list_cases", {}, INGEST)
    assert result.status == "refused"
    rows = await _actions()
    assert rows and rows[-1].status == "refused"


async def test_invalid_args_are_refused_not_executed():
    # extra="forbid": an unexpected field is a refusal, not a silent drop.
    result = await _execute("list_cases", {"status": "open", "sql": "DROP TABLE"}, ANALYST)
    assert result.status == "refused"
    rows = await _actions()
    assert rows and rows[-1].status == "refused"


async def test_non_dict_args_are_refused():
    result = await _execute("list_cases", "not-a-json-object", ANALYST)
    assert result.status == "refused"


# --- read tools ----------------------------------------------------------------


async def test_list_cases_ok_and_audited():
    result = await _execute("list_cases", {}, AUDITOR)  # auditor may read
    assert result.status == "ok"
    assert result.content["count"] == 0
    assert result.content["cases"] == []

    rows = await _actions()
    assert len(rows) == 1
    assert rows[0].status == "ok"
    assert rows[0].actor == "auditor1"
    assert rows[0].source == "assistant"


async def test_analytics_summary_matches_api_shape():
    result = await _execute("get_analytics_summary", {"days": 7}, ANALYST)
    assert result.status == "ok"
    # Same camelCase contract as GET /analytics/summary.
    assert "openCases" in result.content
    assert "riskDistribution" in result.content


async def test_search_records_ok():
    result = await _execute("search_records", {"q": "Rashid"}, ANALYST)
    assert result.status == "ok"
    assert "groups" in result.content


async def test_screen_subject_records_history_tagged_assistant():
    """The screening tool goes through the real /screen path: yente + a history
    row, with source=assistant so the run is attributable."""
    result = await _execute("screen_subject", {"name": "Vladimir Putin"}, ANALYST)
    assert result.status == "ok"
    assert result.content["total"] == 2
    hits = result.content["hits"]
    assert hits[0]["id"] == "Q7747"

    async with SessionLocal() as s:
        runs = list((await s.scalars(select(ScreeningRun))).all())
    assert len(runs) == 1
    assert runs[0].source == "assistant"
    assert runs[0].user == "analyst1"


async def test_screen_subject_yente_down_is_error_status():
    result = await _execute("screen_subject", {"name": "Anyone"}, ANALYST, http=_yente_down())
    assert result.status == "error"
    rows = await _actions()
    assert rows and rows[-1].status == "error"


async def test_tool_failure_on_poisoned_session_still_audits(monkeypatch):
    """A handler that fails *after* a SQLAlchemy error leaves the session in a
    pending-rollback state. The error-path audit write must still succeed — it
    must not raise PendingRollbackError and tear down the chat socket (issue #359,
    F2). This reproduces the real chain (e.g. a Postgres VARCHAR overflow inside a
    handler) that on SQLite we force with a bad statement."""
    async def _poison_then_raise(session, http, actor, args):
        # Flush an ORM row that violates a NOT NULL constraint (ScreeningRun has a
        # required subject_name) → IntegrityError, exactly as a Postgres DataError
        # would from an oversized field. The session is now in pending-rollback, so
        # any later commit raises PendingRollbackError until a rollback happens.
        session.add(ScreeningRun())  # missing the required subject_name
        try:
            await session.flush()
        except Exception:  # noqa: BLE001 — deliberately swallow to poison the session
            pass
        raise RuntimeError("handler failed after poisoning the session")

    poisoned = tools.ToolSpec(
        name="list_cases",
        description=tools.REGISTRY["list_cases"].description,
        args_model=tools.REGISTRY["list_cases"].args_model,
        roles=tools.REGISTRY["list_cases"].roles,
        handler=_poison_then_raise,
    )
    monkeypatch.setitem(tools.REGISTRY, "list_cases", poisoned)

    result = await _execute("list_cases", {}, ANALYST)
    # The tool fails gracefully — no exception propagates to the socket.
    assert result.status == "error"
    # ...and the attempt is still recorded append-only (the audit invariant holds).
    rows = await _actions()
    assert len(rows) == 1
    assert rows[0].tool == "list_cases"
    assert rows[0].status == "error"
    assert rows[0].actor == "analyst1"


# --- definitions sent to the model ----------------------------------------------


def test_tool_definitions_are_role_filtered():
    analyst_tools = {d["function"]["name"] for d in tools.tool_definitions(ANALYST)}
    assert "screen_subject" in analyst_tools
    assert "list_cases" in analyst_tools
    assert "get_analytics_summary" in analyst_tools
    # Phase 1 is read-only: no mutation tool may exist in the registry at all.
    assert not any(t.startswith(("create_", "update_", "set_", "delete_")) for t in analyst_tools)

    assert tools.tool_definitions(INGEST) == []


def test_tool_definitions_forbid_extra_properties():
    for d in tools.tool_definitions(ANALYST):
        assert d["function"]["parameters"].get("additionalProperties") is False


# --- deep-link descriptors (issue #197 / #137) ---------------------------------
# Every record a read tool returns can be jumped to in the console. The links are
# derived from the tool's OWN output (never the model), so the assistant can only
# ever link to records it actually looked up — no hallucinated ids.


def test_links_for_list_cases_and_get_case():
    cases_content = {
        "count": 2,
        "cases": [
            {"id": "c1", "ref": "CASE-1", "subject": "Acme Trading", "status": "open"},
            {"id": "c2", "ref": "CASE-2", "entityCaption": "Beta LLC", "status": "open"},
        ],
    }
    links = tools._links_for("list_cases", cases_content)
    assert [link["type"] for link in links] == ["case", "case"]
    assert links[0] == {"type": "case", "id": "c1", "ref": "CASE-1", "label": "Acme Trading"}
    assert links[1]["label"] == "Beta LLC"  # falls back to entityCaption

    # get_case returns a serialized CaseOut (CamelModel): subjectName/entityCaption.
    one = tools._links_for(
        "get_case",
        {"found": True, "case": {"id": "c9", "ref": "CASE-9", "subjectName": "X", "entityCaption": "Y"}},
    )
    assert one == [{"type": "case", "id": "c9", "ref": "CASE-9", "label": "X"}]
    assert tools._links_for("get_case", {"found": False}) == []


def test_links_for_other_record_tools():
    assert tools._links_for(
        "list_customers", {"customers": [{"id": "cu1", "ref": "CUST-1", "name": "Ivan"}]}
    ) == [{"type": "customer", "id": "cu1", "ref": "CUST-1", "label": "Ivan"}]
    assert tools._links_for(
        "list_alerts", {"alerts": [{"id": "a1", "ref": "ALR-1", "subject": "Ivan"}]}
    ) == [{"type": "alert", "id": "a1", "ref": "ALR-1", "label": "Ivan"}]
    assert tools._links_for(
        "list_transactions", {"transactions": [{"id": "t1", "ref": "TXN-1"}]}
    ) == [{"type": "transaction", "id": "t1", "ref": "TXN-1", "label": "TXN-1"}]
    assert tools._links_for(
        "list_watchlist", {"entries": [{"id": "w1", "name": "Bad Co"}]}
    ) == [{"type": "watchlist", "id": "w1", "ref": None, "label": "Bad Co"}]


def test_links_for_search_spans_groups_including_screening_runs():
    content = {
        "groups": [
            {"type": "customer", "total": 1, "hits": [{"id": "cu1", "ref": "CUST-1", "title": "Ivan"}]},
            {"type": "case", "total": 1, "hits": [{"id": "c1", "ref": "CASE-1", "title": "Acme"}]},
            # A persisted screening run IS an app record (History) — keep it.
            {"type": "screening", "total": 1, "hits": [{"id": "s1", "ref": None, "title": "Putin"}]},
        ]
    }
    links = tools._links_for("search_records", content)
    assert {link["type"] for link in links} == {"customer", "case", "screening"}


def test_links_for_screen_subject_and_analytics_are_empty():
    # screen_subject hits are external OpenSanctions entities, not app records.
    assert tools._links_for("screen_subject", {"hits": [{"id": "Q7747"}], "total": 1}) == []
    assert tools._links_for("get_analytics_summary", {"openCases": 3}) == []


def test_links_are_capped_and_drop_idless_rows():
    rows = [{"id": f"c{i}", "ref": f"CASE-{i}", "subject": "S"} for i in range(20)]
    rows.append({"id": "", "ref": "CASE-X", "subject": "no id"})
    links = tools._links_for("list_cases", {"cases": rows})
    assert len(links) == tools._LINK_CAP
    assert all(link["id"] for link in links)


async def test_execute_ok_carries_links_attribute():
    # Every ToolResult exposes links; an empty DB → analytics → no record links.
    result = await _execute("get_analytics_summary", {"days": 7}, ANALYST)
    assert result.status == "ok"
    assert result.links == []
