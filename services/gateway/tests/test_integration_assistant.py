"""Live assistant tests against a running gateway (ADR 0012, issue #119).

Auto-skipped unless the target gateway is reachable AND serves the assistant
surface; the WS chat tests additionally require the assistant to be configured
(API key present), so a key-less stack only runs the config round-trip.

Run against a disposable worktree gateway (SQLite, auth off, real provider key):
    E2E_GATEWAY_URL=http://localhost:8123 uv run pytest tests/test_integration_assistant.py -v

Against the full stack, Keycloak auth is detected from GET / and used.
Note: the tool-loop test asks the model to use a specific tool with a directive
prompt — near-deterministic with a tools-capable model, but model-dependent.
"""

from __future__ import annotations

import json
import os
import uuid

import httpx
import pytest

GATEWAY = os.environ.get("E2E_GATEWAY_URL", "http://localhost:8090")
ISSUER = os.environ.get("E2E_ISSUER", "http://localhost:8081/realms/aml-demo")
PASSWORD = os.environ.get("E2E_PASSWORD", "demo1234")

_WS_URL = GATEWAY.replace("http://", "ws://").replace("https://", "wss://") + "/assistant/ws"


def _gateway_info() -> dict | None:
    try:
        r = httpx.get(f"{GATEWAY}/", timeout=3)
        r.raise_for_status()
        return r.json()
    except Exception:
        return None


def _assistant_deployed(info: dict | None) -> bool:
    return bool(info and "/assistant/ws" in (info.get("routes") or []))


_INFO = _gateway_info()
_AUTH_ON = bool(_INFO and _INFO.get("auth") == "enabled")

pytestmark = pytest.mark.skipif(
    not _assistant_deployed(_INFO),
    reason="live gateway not reachable or assistant surface not deployed there",
)


def _password_token(user: str, password: str = PASSWORD) -> str:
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


def _headers(user: str = "analyst1") -> dict:
    if not _AUTH_ON:
        return {}
    return {"Authorization": f"Bearer {_password_token(user)}"}


def _ws_token(user: str = "analyst1") -> str:
    return _password_token(user) if _AUTH_ON else "dev"


def _config() -> dict:
    r = httpx.get(f"{GATEWAY}/assistant/config", headers=_headers(), timeout=10)
    r.raise_for_status()
    return r.json()


def test_assistant_config_round_trip_and_admin_audit():
    """PUT config as admin → readable back → AdminEvent appended → restored.

    AdminEvents are append-only by design (no delete API) — the two events this
    test appends are the audit trail working as specified.
    """
    before = _config()

    marker_model = f"e2e/probe-{uuid.uuid4().hex[:8]}"
    admin = _headers("admin1")
    r = httpx.put(
        f"{GATEWAY}/admin/assistant/config",
        json={"model": marker_model, "enabled": before["enabled"]},
        headers=admin,
        timeout=10,
    )
    assert r.status_code == 200, r.text
    assert r.json()["model"] == marker_model

    try:
        # Round-trip: visible to a plain business-role reader.
        assert _config()["model"] == marker_model
        # The change is audited (ADR 0008 pattern).
        ev = httpx.get(f"{GATEWAY}/admin/events", headers=admin, timeout=10)
        assert ev.status_code == 200
        actions = [e for e in ev.json() if e["action"] == "assistant_config_set"]
        assert actions and actions[0]["detail"]["model"] == marker_model
    finally:
        # Teardown: restore what we found.
        restore = httpx.put(
            f"{GATEWAY}/admin/assistant/config",
            json={"model": before["model"], "enabled": before["enabled"]},
            headers=admin,
            timeout=10,
        )
        assert restore.status_code == 200
    assert _config()["model"] == before["model"]


def _chat_over_ws(content: str, timeout: float = 120.0) -> list[dict]:
    """One authenticated chat turn; returns every frame up to message_end."""
    from websockets.sync.client import connect  # bundled via uvicorn[standard]

    frames: list[dict] = []
    with connect(_WS_URL, open_timeout=10, close_timeout=5) as ws:
        ws.send(json.dumps({"type": "auth", "token": _ws_token()}))
        hello = json.loads(ws.recv(timeout=10))
        assert hello["type"] == "auth_ok", hello
        ws.send(json.dumps({"type": "chat", "content": content}))
        while True:
            frame = json.loads(ws.recv(timeout=timeout))
            frames.append(frame)
            if frame["type"] in {"message_end", "error"}:
                return frames


def test_assistant_ws_streams_a_real_reply_and_persists():
    if not _config()["available"]:
        pytest.skip("assistant not configured on the target (no API key)")

    frames = _chat_over_ws("Reply with the single word: pong. Do not use any tool.")
    kinds = [f["type"] for f in frames]
    assert kinds[-1] == "message_end", frames[-3:]
    assert any(f["type"] == "delta" and f["text"].strip() for f in frames)

    conv_id = next(f["conversationId"] for f in frames if f["type"] == "conversation")
    # Round-trip over REST: the turn persisted under the caller.
    r = httpx.get(f"{GATEWAY}/assistant/conversations", headers=_headers(), timeout=10)
    assert r.status_code == 200
    assert conv_id in [c["id"] for c in r.json()]
    msgs = httpx.get(
        f"{GATEWAY}/assistant/conversations/{conv_id}/messages",
        headers=_headers(),
        timeout=10,
    )
    assert msgs.status_code == 200
    roles = [m["role"] for m in msgs.json()]
    assert roles[0] == "user" and "assistant" in roles


def test_assistant_ws_tool_loop_executes_a_read_tool():
    if not _config()["available"]:
        pytest.skip("assistant not configured on the target (no API key)")

    frames = _chat_over_ws(
        "Call the list_cases tool now (no arguments) and tell me how many cases it returned."
    )
    tool_results = [f for f in frames if f["type"] == "tool_result"]
    assert tool_results, f"model never called a tool; frames: {[f['type'] for f in frames]}"
    assert tool_results[0]["status"] == "ok", tool_results[0]
    assert frames[-1]["type"] == "message_end"
