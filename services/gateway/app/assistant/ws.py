"""The ``/assistant/ws`` WebSocket (ADR 0012).

Browsers cannot set an ``Authorization`` header on a WebSocket, and a token in
the URL would leak into proxy/access logs — so the **first frame** must be
``{"type": "auth", "token": "<jwt>"}`` within a short deadline. The token is
verified with the same JWKS path as REST and the ADR 0008 role floor applies
(``ingest`` is rejected). Close codes: 4401 unauthenticated · 4403 forbidden ·
4503 assistant unavailable.

Never log frame contents here: chat messages carry screened-subject PII.
"""

from __future__ import annotations

import asyncio
import logging

import httpx
from fastapi import HTTPException, WebSocket, WebSocketDisconnect

from ..auth import _DEV_USER, USER_ROLES, roles_of, verify_token
from ..config import settings
from ..db import SessionLocal
from . import conversation_repo, service
from .provider import AssistantProviderError
from .service import AssistantUnavailable

log = logging.getLogger("gateway.assistant.ws")

AUTH_TIMEOUT_S = 15.0
MAX_CONTENT_CHARS = 4000

CLOSE_UNAUTHENTICATED = 4401
CLOSE_FORBIDDEN = 4403
CLOSE_UNAVAILABLE = 4503


class WsAuthError(Exception):
    pass


async def authenticate(token: str | None, http: httpx.AsyncClient) -> dict:
    """Validate the first-frame token; mirrors ``require_user`` for sockets."""
    if not settings.auth_enabled:
        return _DEV_USER
    if not token:
        raise WsAuthError("missing token")
    try:
        return await verify_token(token, http)
    except HTTPException as e:
        raise WsAuthError("invalid token") from e
    except httpx.HTTPError as e:  # JWKS fetch failed — an auth failure, not a crash
        raise WsAuthError("auth backend unreachable") from e


async def chat_ws(websocket: WebSocket) -> None:
    await websocket.accept()
    http: httpx.AsyncClient = websocket.app.state.http

    # 1) Authenticate: first frame, bounded wait.
    try:
        first = await asyncio.wait_for(websocket.receive_json(), timeout=AUTH_TIMEOUT_S)
    except (TimeoutError, ValueError):
        await websocket.close(code=CLOSE_UNAUTHENTICATED, reason="expected an auth frame")
        return
    except WebSocketDisconnect:
        return
    if not isinstance(first, dict) or first.get("type") != "auth":
        await websocket.close(code=CLOSE_UNAUTHENTICATED, reason="expected an auth frame")
        return
    try:
        user = await authenticate(first.get("token"), http)
    except WsAuthError as e:
        await websocket.close(code=CLOSE_UNAUTHENTICATED, reason=str(e))
        return

    # 2) Role floor (ADR 0008): a business role is required; ingest is not one.
    roles = set(roles_of(user))
    if not roles & set(USER_ROLES):
        await websocket.close(code=CLOSE_FORBIDDEN, reason="requires a business role")
        return

    # 3) Availability: key configured + enabled (admins flip this at runtime).
    async with SessionLocal() as session:
        state = await conversation_repo.config_state(session)
    if not state["available"]:
        await websocket.close(code=CLOSE_UNAVAILABLE, reason="assistant is not configured")
        return

    username = user.get("preferred_username") or ""
    await websocket.send_json(
        {
            "type": "auth_ok",
            "username": username,
            "roles": sorted(roles),
            "model": state["model"],
        }
    )

    # 4) Chat loop — one turn at a time; tool/provider failures are frames,
    #    not socket teardowns.
    try:
        while True:
            try:
                frame = await websocket.receive_json()
            except ValueError:
                await websocket.send_json(
                    {"type": "error", "code": "bad_frame", "message": "frames must be JSON"}
                )
                continue
            ftype = frame.get("type") if isinstance(frame, dict) else None
            if ftype == "ping":
                await websocket.send_json({"type": "pong"})
                continue
            if ftype != "chat":
                await websocket.send_json(
                    {"type": "error", "code": "bad_frame", "message": "expected a chat frame"}
                )
                continue
            # The screen the user is on (a UI route id, e.g. "cases") — a hint for
            # the model, bounded and never logged (same rule as chat content).
            screen = str(frame.get("screen") or "").strip()[:64]
            content = str(frame.get("content") or "").strip()
            if not content or len(content) > MAX_CONTENT_CHARS:
                await websocket.send_json(
                    {
                        "type": "error",
                        "code": "bad_content",
                        "message": f"message must be 1..{MAX_CONTENT_CHARS} characters",
                    }
                )
                continue

            async with SessionLocal() as session:
                try:
                    conversation = await conversation_repo.get_or_create(
                        session, username, frame.get("conversationId")
                    )
                except LookupError:
                    await websocket.send_json(
                        {"type": "error", "code": "not_found", "message": "conversation not found"}
                    )
                    continue
                await websocket.send_json(
                    {"type": "conversation", "conversationId": conversation.id}
                )
                try:
                    await service.run_turn(
                        session=session,
                        http=http,
                        user=user,
                        conversation=conversation,
                        content=content,
                        emit=websocket.send_json,
                        screen=screen,
                    )
                except AssistantUnavailable as e:
                    await websocket.send_json(
                        {"type": "error", "code": "unavailable", "message": str(e)}
                    )
                except AssistantProviderError as e:
                    await websocket.send_json(
                        {"type": "error", "code": "provider", "message": str(e)}
                    )
    except WebSocketDisconnect:
        return
    except Exception:  # noqa: BLE001 — log type only; frames carry PII
        log.exception("assistant websocket failed")
        await websocket.close(code=1011, reason="internal error")
