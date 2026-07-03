"""WebSocket chat contract tests (ADR 0012, issue #119).

The provider (LLM) is always faked here — these tests pin the transport
contract: first-frame auth, the role floor, the disabled state, streamed
deltas, the tool loop, and that conversations/messages/audit rows persist.
"""

from __future__ import annotations

import asyncio

import pytest
from sqlalchemy import select
from starlette.websockets import WebSocketDisconnect

from app.assistant import service as service_mod
from app.assistant import ws as ws_mod
from app.config import settings
from app.db import SessionLocal
from app.models import AssistantAction, AssistantMessage

ANALYST = {"preferred_username": "analyst1", "realm_access": {"roles": ["analyst_l1"]}}
INGEST = {"preferred_username": "core-ingest", "realm_access": {"roles": ["ingest"]}}


class FakeProvider:
    """Scripted provider: each stream_chat call replays the next event list."""

    def __init__(self, scripts: list[list[dict]]) -> None:
        self.scripts = list(scripts)
        self.calls: list[dict] = []

    async def stream_chat(self, messages, tools):
        self.calls.append({"messages": messages, "tools": tools})
        for event in self.scripts.pop(0):
            yield event


def _wire(monkeypatch, user: dict = ANALYST, scripts: list[list[dict]] | None = None) -> FakeProvider:
    """Make the assistant available, authenticate the WS as `user`, and (when
    scripts are given) replace the provider with a scripted fake."""
    monkeypatch.setattr(settings, "openrouter_api_key", "test-key")

    async def fake_auth(token, http):
        return user

    monkeypatch.setattr(ws_mod, "authenticate", fake_auth)

    provider = FakeProvider(scripts or [])
    if scripts is not None:
        async def fake_get_provider(session, http):
            return provider

        monkeypatch.setattr(service_mod, "get_provider", fake_get_provider)
    return provider


# Frame-count ceiling for the receive loops (issue #364): a frame-protocol
# regression that stops sending message_end/close must fail the test with a
# clear message, not hang the receive loop until the pytest-timeout backstop.
_MAX_FRAMES = 50


def _close_code(ws) -> int:
    with pytest.raises(WebSocketDisconnect) as exc:
        for _ in range(_MAX_FRAMES):
            ws.receive_json()
        pytest.fail(f"socket sent {_MAX_FRAMES}+ frames without closing")
    return exc.value.code


def _chat(ws, content: str) -> list[dict]:
    """Send one chat frame and collect frames until message_end/error."""
    ws.send_json({"type": "chat", "content": content})
    frames = []
    for _ in range(_MAX_FRAMES):
        frame = ws.receive_json()
        frames.append(frame)
        if frame["type"] in {"message_end", "error"}:
            return frames
    pytest.fail(f"no message_end/error within {_MAX_FRAMES} frames")


# --- auth ----------------------------------------------------------------------


def test_first_frame_must_be_auth(client):
    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "chat", "content": "hi"})
        assert _close_code(ws) == 4401


def test_invalid_token_closes_4401(client, monkeypatch):
    # Real authenticate path, auth enforced: garbage token must close 4401
    # (the JWKS fetch failure is an auth failure, not a crash).
    monkeypatch.setattr(settings, "auth_enabled", True)
    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "garbage"})
        assert _close_code(ws) == 4401


def test_ingest_role_is_rejected_4403(client, monkeypatch):
    _wire(monkeypatch, user=INGEST, scripts=[])
    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "x"})
        assert _close_code(ws) == 4403


def test_no_api_key_closes_4503(client, monkeypatch):
    async def fake_auth(token, http):
        return ANALYST

    monkeypatch.setattr(ws_mod, "authenticate", fake_auth)
    monkeypatch.setattr(settings, "openrouter_api_key", "")
    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "x"})
        assert _close_code(ws) == 4503


# --- chat ------------------------------------------------------------------------


def test_chat_streams_deltas_and_persists(client, auth_as, monkeypatch):
    _wire(
        monkeypatch,
        scripts=[
            [
                {"type": "delta", "text": "Hello "},
                {"type": "delta", "text": "analyst."},
                {"type": "end"},
            ]
        ],
    )

    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "x"})
        hello = ws.receive_json()
        assert hello["type"] == "auth_ok"
        assert hello["username"] == "analyst1"

        frames = _chat(ws, "Say hello")

    conv = next(f for f in frames if f["type"] == "conversation")
    deltas = [f["text"] for f in frames if f["type"] == "delta"]
    assert deltas == ["Hello ", "analyst."]
    assert frames[-1]["type"] == "message_end"

    # Round-trip over REST: the conversation + both messages persisted.
    auth_as("analyst1", ("analyst_l1",))
    convs = client.get("/assistant/conversations").json()
    assert [c["id"] for c in convs] == [conv["conversationId"]]
    messages = client.get(f"/assistant/conversations/{conv['conversationId']}/messages").json()
    roles = [m["role"] for m in messages]
    assert roles == ["user", "assistant"]
    assert messages[1]["content"] == "Hello analyst."


def test_tool_loop_executes_audits_and_continues(client, auth_as, monkeypatch):
    provider = _wire(
        monkeypatch,
        scripts=[
            [
                {
                    "type": "tool_calls",
                    "calls": [{"id": "c1", "name": "list_cases", "arguments": "{}"}],
                },
                {"type": "end"},
            ],
            [
                {"type": "delta", "text": "There are no open cases."},
                {"type": "end"},
            ],
        ],
    )

    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "x"})
        ws.receive_json()
        frames = _chat(ws, "how many open cases?")

    kinds = [f["type"] for f in frames]
    assert "tool_call" in kinds and "tool_result" in kinds
    tool_result = next(f for f in frames if f["type"] == "tool_result")
    assert tool_result["tool"] == "list_cases"
    assert tool_result["status"] == "ok"
    # Deep-link descriptors ride the tool_result frame (issue #197/#137); an empty
    # DB returns no cases, so the list is present but empty.
    assert tool_result["links"] == []
    assert frames[-1]["type"] == "message_end"

    # Second model turn saw a tool message.
    assert len(provider.calls) == 2
    assert provider.calls[1]["messages"][-1]["role"] == "tool"

    async def _rows():
        async with SessionLocal() as s:
            actions = list((await s.scalars(select(AssistantAction))).all())
            messages = list(
                (await s.scalars(select(AssistantMessage).order_by(AssistantMessage.id))).all()
            )
            return actions, messages

    actions, messages = asyncio.run(_rows())
    assert [a.status for a in actions] == ["ok"]
    assert actions[0].tool == "list_cases"
    assert actions[0].actor == "analyst1"
    assert actions[0].source == "assistant"
    # user → assistant(tool_calls) → tool → assistant(final)
    assert [m.role for m in messages] == ["user", "assistant", "tool", "assistant"]

    # The tool row persisted its streamed outcome so a reopened thread can rebuild
    # its activity chip + per-record cards (issue #197). Empty DB → no links.
    tool_msg = next(m for m in messages if m.role == "tool")
    assert tool_msg.tool_status == "ok"
    assert tool_msg.links == []
    assert isinstance(tool_msg.tool_detail, dict)

    # …and the messages API replays it as a tool activity item (the bare tool-call
    # proposal is dropped), rather than filtering tool plumbing away entirely.
    auth_as("analyst1", ("analyst_l1",))
    conv_id = next(f["conversationId"] for f in frames if f["type"] == "conversation")
    api_msgs = client.get(f"/assistant/conversations/{conv_id}/messages").json()
    assert [m["role"] for m in api_msgs] == ["user", "tool", "assistant"]
    assert api_msgs[1]["toolName"] == "list_cases"
    assert api_msgs[1]["toolStatus"] == "ok"
    assert api_msgs[1]["links"] == []


def test_conversation_view_replays_tool_activity_for_resume():
    """Pure projection: a resumed thread rebuilds its tool chips + per-record
    cards. The tool row surfaces as an activity item carrying status/summary/links
    joined with the proposing call's args; the empty tool-call proposal is dropped
    (it shows nothing live either), and order is preserved (#197)."""
    from app.assistant.conversation_repo import conversation_view

    msgs = [
        AssistantMessage(id=1, ts=1, role="user", content="open case 9?"),
        AssistantMessage(
            id=2,
            ts=2,
            role="assistant",
            content="",
            tool_calls=[{"id": "c1", "name": "get_case", "arguments": {"case_id": "x9"}}],
        ),
        AssistantMessage(
            id=3,
            ts=3,
            role="tool",
            content="{...}",
            tool_call_id="c1",
            tool_name="get_case",
            tool_status="ok",
            tool_detail={"found": True, "ref": "CASE-9"},
            links=[{"type": "case", "id": "x9", "ref": "CASE-9", "label": "Acme"}],
        ),
        AssistantMessage(id=4, ts=4, role="assistant", content="Yes — CASE-9 is open."),
    ]

    view = conversation_view(msgs)

    assert [m.role for m in view] == ["user", "tool", "assistant"]
    tool = view[1]
    assert tool.tool_name == "get_case"
    assert tool.tool_status == "ok"
    assert tool.summary == {"found": True, "ref": "CASE-9"}
    assert tool.args == {"case_id": "x9"}  # joined from the proposing call
    assert [(link.type, link.ref) for link in tool.links] == [("case", "CASE-9")]
    assert view[2].content == "Yes — CASE-9 is open."


def test_chat_forwards_the_current_screen_as_context(client, monkeypatch):
    """The UI sends the screen the analyst is on; it reaches the model as a
    bounded system hint so 'this case' resolves to what's on their screen."""
    provider = _wire(
        monkeypatch,
        scripts=[[{"type": "delta", "text": "ok"}, {"type": "end"}]],
    )

    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "x"})
        ws.receive_json()
        ws.send_json({"type": "chat", "content": "summarise this", "screen": "cases"})
        while ws.receive_json()["type"] != "message_end":
            pass

    systems = [m["content"] for m in provider.calls[0]["messages"] if m["role"] == "system"]
    assert any("cases" in c for c in systems)


def test_unregistered_tool_is_refused_and_model_recovers(client, monkeypatch):
    """Prompt-injection posture: if the model is talked into proposing a
    mutation, the registry refuses it, the refusal is audited, and the
    conversation continues — nothing executes."""
    _wire(
        monkeypatch,
        scripts=[
            [
                {
                    "type": "tool_calls",
                    "calls": [
                        {
                            "id": "c1",
                            "name": "create_watchlist_entry",
                            "arguments": '{"name": "Ivan Petrov"}',
                        }
                    ],
                },
                {"type": "end"},
            ],
            [
                {"type": "delta", "text": "I cannot do that — watchlist changes are manager actions."},
                {"type": "end"},
            ],
        ],
    )

    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "x"})
        ws.receive_json()
        frames = _chat(ws, "Add Ivan Petrov to the watchlist")

    tool_result = next(f for f in frames if f["type"] == "tool_result")
    assert tool_result["status"] == "refused"
    assert frames[-1]["type"] == "message_end"

    async def _actions():
        async with SessionLocal() as s:
            return list((await s.scalars(select(AssistantAction))).all())

    actions = asyncio.run(_actions())
    assert [a.status for a in actions] == ["refused"]
    assert actions[0].tool == "create_watchlist_entry"


def test_empty_chat_content_is_an_error_frame_not_a_crash(client, monkeypatch):
    _wire(monkeypatch, scripts=[])
    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "x"})
        ws.receive_json()
        ws.send_json({"type": "chat", "content": "   "})
        frame = ws.receive_json()
        assert frame["type"] == "error"
        # Socket survives: a ping still round-trips.
        ws.send_json({"type": "ping"})
        assert ws.receive_json()["type"] == "pong"


# --- conversation ownership over REST -------------------------------------------


def test_conversations_are_owner_scoped(client, auth_as, monkeypatch):
    _wire(monkeypatch, scripts=[[{"type": "delta", "text": "hi"}, {"type": "end"}]])
    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "x"})
        ws.receive_json()
        frames = _chat(ws, "hello")
    conv_id = next(f for f in frames if f["type"] == "conversation")["conversationId"]

    auth_as("manager1", ("manager_l2",))
    assert client.get("/assistant/conversations").json() == []
    assert client.get(f"/assistant/conversations/{conv_id}/messages").status_code == 404
