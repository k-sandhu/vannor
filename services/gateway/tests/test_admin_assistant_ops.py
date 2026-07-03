"""Admin: assistant operational status & action audit (issue #272).

Two admin-only read views over the append-only ``assistant_actions`` table:
``GET /admin/assistant/status`` (health summary) and ``GET /admin/assistant/actions``
(recent actions, newest-first). The contract that matters for an AML system is the
**privacy projection**: the action list returns tool / status / error-class / ts /
actor only — never the tool ``args`` or any chat content (AGENTS.md invariant 4).

Actions are seeded directly through ``conversation_repo.record_action`` (no LLM /
no socket); the routes are exercised through the TestClient.
"""

from __future__ import annotations

import asyncio

import pytest

from app.assistant import conversation_repo as assistant_repo
from app.config import settings
from app.db import SessionLocal
from app.models import AssistantAction, now_ms

pytestmark = pytest.mark.usefixtures("reset_db")


def _seed(actions: list[dict]) -> None:
    """Insert a batch of audit rows in order through the real repo."""

    async def _go() -> None:
        async with SessionLocal() as session:
            for a in actions:
                await assistant_repo.record_action(
                    session,
                    actor=a.get("actor", "analyst1"),
                    conversation_id=a.get("conversation_id", "c1"),
                    tool=a.get("tool", "get_case"),
                    # A real tool records the validated args here — they can hold
                    # screened-subject PII, so the seed mirrors that to prove the
                    # admin projection never echoes them back.
                    args=a.get("args", {"name": "Vladimir Putin", "id": "secret"}),
                    status=a["status"],
                    error=a.get("error"),
                    detail=a.get("detail"),
                )

    asyncio.run(_go())


def _set_action_ts(action_id: int, ts: int) -> None:
    """Backdate a seeded row's ts (the 24h window is relative to now)."""

    async def _go() -> None:
        async with SessionLocal() as session:
            row = await session.get(AssistantAction, action_id)
            row.ts = ts
            await session.commit()

    asyncio.run(_go())


# --- actions list: newest-first + projection ---------------------------------


def test_actions_newest_first(client, auth_as):
    _seed(
        [
            {"tool": "get_case", "status": "ok"},
            {"tool": "list_alerts", "status": "ok"},
            {"tool": "search_customers", "status": "refused", "error": "not permitted"},
        ]
    )
    auth_as("admin1", ("admin",))
    body = client.get("/admin/assistant/actions").json()
    # id desc → the last-seeded row is first.
    assert [r["tool"] for r in body] == ["search_customers", "list_alerts", "get_case"]
    assert body[0]["id"] > body[1]["id"] > body[2]["id"]


def test_actions_never_leak_args_or_chat_content(client, auth_as):
    _seed([{"tool": "get_case", "status": "ok", "args": {"name": "Vladimir Putin"}}])
    auth_as("admin1", ("admin",))
    res = client.get("/admin/assistant/actions")
    assert res.status_code == 200
    raw = res.text  # whole serialized body — nothing PII-bearing may appear
    assert "Vladimir Putin" not in raw
    assert "args" not in raw and "detail" not in raw and "content" not in raw
    row = res.json()[0]
    assert set(row.keys()) == {"id", "ts", "actor", "tool", "status", "errorClass"}


def test_actions_error_class_is_coarse_not_raw_message(client, auth_as):
    # A tool-exception path records str(e), which could echo subject text. The
    # admin projection must surface a bounded *class*, not that raw message.
    _seed(
        [
            {"tool": "get_case", "status": "ok"},
            {"tool": "list_cases", "status": "refused", "error": "role analyst_l1 not permitted"},
            {"tool": "get_customer", "status": "error", "error": "upstream unreachable: ConnectError"},
            {"tool": "get_alert", "status": "error", "error": "boom while reading Vladimir Putin"},
        ]
    )
    auth_as("admin1", ("admin",))
    by_tool = {r["tool"]: r for r in client.get("/admin/assistant/actions").json()}
    assert by_tool["get_case"]["errorClass"] is None
    assert by_tool["list_cases"]["errorClass"] == "refused"
    assert by_tool["get_customer"]["errorClass"] == "upstream_unreachable"
    # Raw exception text is collapsed to a generic class — no subject name leaks.
    assert by_tool["get_alert"]["errorClass"] == "tool_error"
    assert "Vladimir Putin" not in client.get("/admin/assistant/actions").text


def test_actions_paginated(client, auth_as):
    _seed([{"tool": f"t{i}", "status": "ok"} for i in range(5)])
    auth_as("admin1", ("admin",))
    page = client.get("/admin/assistant/actions?limit=2&offset=0").json()
    assert [r["tool"] for r in page] == ["t4", "t3"]
    page2 = client.get("/admin/assistant/actions?limit=2&offset=2").json()
    assert [r["tool"] for r in page2] == ["t2", "t1"]


# --- actions list: admin gating ----------------------------------------------


def test_actions_requires_auth(client):
    assert client.get("/admin/assistant/actions").status_code == 401


@pytest.mark.parametrize(
    "username,roles",
    [
        ("analyst1", ("analyst_l1",)),
        ("manager1", ("manager_l2",)),
        ("auditor1", ("auditor",)),
        ("feed", ("ingest",)),
    ],
)
def test_actions_is_admin_only(client, auth_as, username, roles):
    auth_as(username, roles)
    assert client.get("/admin/assistant/actions").status_code == 403


# --- health summary ----------------------------------------------------------


def test_health_counts_last_24h_by_status(client, auth_as):
    _seed(
        [
            {"tool": "a", "status": "ok"},
            {"tool": "b", "status": "ok"},
            {"tool": "c", "status": "refused", "error": "no"},
            {"tool": "d", "status": "error", "error": "boom"},
        ]
    )
    auth_as("admin1", ("admin",))
    body = client.get("/admin/assistant/status").json()
    # CamelModel serializes ok_24h -> ok24H (the trailing token is upper-cased).
    assert body["ok24H"] == 2
    assert body["refused24H"] == 1
    assert body["error24H"] == 1
    assert body["total24H"] == 4
    # No key configured in tests → not available; config is still reported.
    assert body["available"] is False
    assert body["enabled"] is True
    assert body["model"] == settings.assistant_default_model
    assert body["lastOkTs"] is not None
    assert body["lastActionTs"] >= body["lastOkTs"]


def test_health_excludes_actions_older_than_24h(client, auth_as):
    _seed([{"tool": "old", "status": "ok"}])
    # Backdate the only row to 25h ago → out of the 24h window, but it is still
    # the last successful call ever, so lastOkTs is set.
    _set_action_ts(1, now_ms() - 25 * 60 * 60 * 1000)
    auth_as("admin1", ("admin",))
    body = client.get("/admin/assistant/status").json()
    assert body["total24H"] == 0
    assert body["lastOkTs"] is not None


def test_health_empty_when_no_actions(client, auth_as):
    auth_as("admin1", ("admin",))
    body = client.get("/admin/assistant/status").json()
    assert body["total24H"] == 0
    assert body["lastOkTs"] is None
    assert body["lastActionTs"] is None


def test_health_available_when_key_and_enabled(client, auth_as, monkeypatch):
    monkeypatch.setattr(settings, "openrouter_api_key", "test-key")
    auth_as("admin1", ("admin",))
    body = client.get("/admin/assistant/status").json()
    assert body["available"] is True


def test_status_requires_auth(client):
    assert client.get("/admin/assistant/status").status_code == 401


@pytest.mark.parametrize(
    "username,roles",
    [
        ("analyst1", ("analyst_l1",)),
        ("manager1", ("manager_l2",)),
        ("auditor1", ("auditor",)),
        ("feed", ("ingest",)),
    ],
)
def test_status_is_admin_only(client, auth_as, username, roles):
    auth_as(username, roles)
    assert client.get("/admin/assistant/status").status_code == 403
