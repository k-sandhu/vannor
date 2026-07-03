"""Assistant safety bounds + log-hygiene (issue #364).

Pins two guarantees the existing suite left untested:
- the tool loop terminates at ``assistant_max_steps`` with a bounded number of
  audited actions and a clean ``message_end`` (a runaway model can't loop
  forever or flood the audit table);
- a provider failure mid-stream ends the turn with an ``error`` frame and a
  persisted user message, instead of leaking the exception / killing the socket;
- invariant 4 on the assistant path: chat content and tool args are never logged
  (ADR 0012), even at DEBUG.
"""

from __future__ import annotations

import asyncio
import json

import pytest
from sqlalchemy import select

from app.assistant import service as service_mod
from app.assistant import ws as ws_mod
from app.assistant.provider import AssistantProviderError
from app.config import settings
from app.db import SessionLocal
from app.models import AssistantAction, AssistantMessage

ANALYST = {"preferred_username": "analyst1", "realm_access": {"roles": ["analyst_l1"]}}

# A distinctive subject that must never reach any log record (invariant 4).
SECRET_SUBJECT = "Zzyzx-Distinctive-Subject-9931"

# The frame ceiling of the ws receive helper.
_MAX_FRAMES = 80


def _auth(monkeypatch, user=ANALYST):
    monkeypatch.setattr(settings, "openrouter_api_key", "test-key")

    async def fake_auth(token, http):
        return user

    monkeypatch.setattr(ws_mod, "authenticate", fake_auth)


def _use_provider(monkeypatch, provider):
    async def fake_get_provider(session, http):
        return provider

    monkeypatch.setattr(service_mod, "get_provider", fake_get_provider)


def _chat(ws, content: str = "go") -> list[dict]:
    """Send one chat frame, then collect frames until message_end/error."""
    ws.send_json({"type": "chat", "content": content})
    frames = []
    for _ in range(_MAX_FRAMES):
        frame = ws.receive_json()
        frames.append(frame)
        if frame["type"] in {"message_end", "error"}:
            return frames
    pytest.fail(f"no terminal frame within {_MAX_FRAMES} frames")


class _AlwaysToolCalls:
    """A provider that proposes a tool call on every turn — never stops on its
    own, so only the step budget can end the loop."""

    def __init__(self) -> None:
        self.calls = 0

    async def stream_chat(self, messages, tools):
        self.calls += 1
        yield {
            "type": "tool_calls",
            "calls": [{"id": f"c{self.calls}", "name": "list_cases", "arguments": "{}"}],
        }


class _DeltaThenRaise:
    """Streams one delta, then fails like a real provider outage mid-turn."""

    async def stream_chat(self, messages, tools):
        yield {"type": "delta", "text": "working on it"}
        raise AssistantProviderError("upstream LLM 502")


def test_tool_loop_terminates_at_max_steps(client, monkeypatch):
    _auth(monkeypatch)
    monkeypatch.setattr(settings, "assistant_max_steps", 3)
    provider = _AlwaysToolCalls()
    _use_provider(monkeypatch, provider)

    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "x"})
        assert ws.receive_json()["type"] == "auth_ok"
        frames = _chat(ws)

    # The provider was called exactly max_steps times, then the loop stopped.
    assert provider.calls == 3
    tool_results = [f for f in frames if f["type"] == "tool_result"]
    assert len(tool_results) == 3
    end = frames[-1]
    assert end["type"] == "message_end"
    assert end.get("truncated") is True  # closed honestly, not silently

    # Exactly one audited action per step — the audit table can't be flooded.
    async def _actions():
        async with SessionLocal() as s:
            return list((await s.scalars(select(AssistantAction))).all())

    actions = asyncio.run(_actions())
    assert len(actions) == 3
    assert all(a.status == "ok" and a.tool == "list_cases" for a in actions)


def test_provider_error_midstream_emits_error_frame_and_survives(client, auth_as, monkeypatch):
    _auth(monkeypatch)
    _use_provider(monkeypatch, _DeltaThenRaise())

    with client.websocket_connect("/assistant/ws") as ws:
        ws.send_json({"type": "auth", "token": "x"})
        assert ws.receive_json()["type"] == "auth_ok"
        frames = _chat(ws)
        # The socket is still usable after the error (the turn failed, not the
        # connection): a second chat turn gets its own error frame, not a close.
        again = _chat(ws, "retry")
        assert again[-1]["type"] == "error"

    assert frames[-1]["type"] == "error"
    assert frames[-1]["code"] == "provider"
    # The user's turn was persisted even though the model failed.
    async def _messages():
        async with SessionLocal() as s:
            return list((await s.scalars(select(AssistantMessage))).all())

    roles = [m.role for m in asyncio.run(_messages())]
    assert "user" in roles


def test_assistant_never_logs_chat_content_or_tool_args(client, monkeypatch, caplog):
    """Invariant 4 on the assistant path: neither the chat content nor the tool
    args (which carry screened-subject PII) appear in any log record."""
    _auth(monkeypatch)

    class _ScreenThenAnswer:
        def __init__(self) -> None:
            self.n = 0

        async def stream_chat(self, messages, tools):
            self.n += 1
            if self.n == 1:
                yield {
                    "type": "tool_calls",
                    "calls": [
                        {
                            "id": "c1",
                            "name": "screen_subject",
                            "arguments": f'{{"name": "{SECRET_SUBJECT}"}}',
                        }
                    ],
                }
            else:
                yield {"type": "delta", "text": "done"}

    _use_provider(monkeypatch, _ScreenThenAnswer())

    # yente is app.state.http; make the screen resolve to nothing (no hits).
    import httpx

    from app.main import app as _app

    _app.state.http = httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda r: httpx.Response(200, json={"responses": {"q1": {"status": 200, "results": []}}})
        )
    )

    # Capture the whole `gateway.*` logger tree (app main + assistant + access;
    # children propagate up to `gateway` regardless of its propagate-to-root
    # setting). Infra loggers (aiosqlite/sqlalchemy DEBUG SQL echo, off in prod)
    # are deliberately NOT the app's log surface, so they're out of scope here.
    with caplog.at_level("DEBUG", logger="gateway"):
        with client.websocket_connect("/assistant/ws") as ws:
            ws.send_json({"type": "auth", "token": "x"})
            ws.receive_json()
            _chat(ws, f"screen {SECRET_SUBJECT}")

    app_records = [rec for rec in caplog.records if rec.name.startswith("gateway")]
    blob = "\n".join(
        json.dumps(rec.__dict__, default=str) for rec in app_records
    )
    assert SECRET_SUBJECT not in blob
