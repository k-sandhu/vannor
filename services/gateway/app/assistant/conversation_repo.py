"""Assistant persistence (ADR 0012): conversations, messages, audit, config.

All DB access for the assistant lives here (mirrors the per-domain ``*_repo``
modules). ``assistant_actions`` is append-only — there is no update or delete
code path, like the other audit tables.
"""

from __future__ import annotations

import json

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..config import settings
from ..models import (
    AssistantAction,
    AssistantConfig,
    AssistantConversation,
    AssistantMessage,
    now_ms,
)
from ..schemas import (
    AssistantActionOut,
    AssistantConversationOut,
    AssistantHealthOut,
    AssistantLink,
    AssistantMessageOut,
)

_DAY_MS = 24 * 60 * 60 * 1000

# --- conversations / messages ---------------------------------------------------


async def get_or_create(
    session: AsyncSession, username: str, conversation_id: str | None = None
) -> AssistantConversation:
    """Fetch the caller's conversation (404 → LookupError) or start a new one.

    Ownership is enforced here: another user's conversation id behaves exactly
    like a missing one, so ids can't be probed.
    """
    if conversation_id:
        conv = await session.get(AssistantConversation, conversation_id)
        if conv is None or conv.username != username:
            raise LookupError("conversation not found")
        return conv
    conv = AssistantConversation(username=username)
    session.add(conv)
    await session.commit()
    await session.refresh(conv)
    return conv


async def append_message(
    session: AsyncSession,
    conversation: AssistantConversation,
    *,
    role: str,
    content: str = "",
    tool_calls: list | None = None,
    tool_call_id: str | None = None,
    tool_name: str | None = None,
    tool_status: str | None = None,
    tool_detail: dict | None = None,
    links: list | None = None,
) -> AssistantMessage:
    msg = AssistantMessage(
        conversation_id=conversation.id,
        role=role,
        content=content,
        tool_calls=tool_calls,
        tool_call_id=tool_call_id,
        tool_name=tool_name,
        tool_status=tool_status,
        tool_detail=tool_detail,
        links=links,
    )
    if role == "user" and not conversation.title:
        conversation.title = content[:160]
    conversation.updated_ts = now_ms()
    session.add_all([msg, conversation])
    await session.commit()
    await session.refresh(msg)
    return msg


async def list_messages(
    session: AsyncSession, conversation_id: str, limit: int = 500
) -> list[AssistantMessage]:
    stmt = (
        select(AssistantMessage)
        .where(AssistantMessage.conversation_id == conversation_id)
        .order_by(AssistantMessage.id)
        .limit(limit)
    )
    return list((await session.scalars(stmt)).all())


async def list_conversations(
    session: AsyncSession, username: str, limit: int = 50
) -> list[AssistantConversation]:
    stmt = (
        select(AssistantConversation)
        .where(AssistantConversation.username == username)
        .order_by(AssistantConversation.updated_ts.desc())
        .limit(limit)
    )
    return list((await session.scalars(stmt)).all())


# --- audit (append-only) ---------------------------------------------------------


async def record_action(
    session: AsyncSession,
    *,
    actor: str,
    conversation_id: str,
    tool: str,
    args: dict,
    status: str,
    error: str | None = None,
    detail: dict | None = None,
) -> AssistantAction:
    row = AssistantAction(
        actor=actor,
        conversation_id=conversation_id,
        tool=tool,
        args=args,
        status=status,
        error=error,
        detail=detail or {},
    )
    session.add(row)
    await session.commit()
    return row


def _error_class(action: AssistantAction) -> str | None:
    """A coarse, privacy-safe label for the admin activity view (issue #272).

    The stored ``error`` is a free-text message — a tool exception path records
    ``str(e)`` (``tools.py``), which could in principle echo a screened-subject
    name. So the admin projection **never** returns it verbatim: an ``ok`` row has
    no error class; everything else maps to a bounded category derived only from
    the recorded *status* and the leading, structured prefix the tool layer emits
    (``"upstream unreachable: …"``), not from any caller text."""
    if action.status == "ok":
        return None
    if action.status == "refused":
        return "refused"
    msg = (action.error or "").strip().lower()
    if msg.startswith("upstream unreachable"):
        return "upstream_unreachable"
    return "tool_error"


async def list_actions(
    session: AsyncSession, *, limit: int = 50, offset: int = 0
) -> list[AssistantActionOut]:
    """Recent assistant tool actions, newest-first, for the admin activity view.

    Ordered by ``id`` descending (a monotonic integer PK → a stable total order
    even when two rows share a millisecond ``ts``). Returns a **privacy-safe
    projection** only — tool name / status / error class / timestamp / actor;
    never the tool ``args`` or any chat content (AGENTS.md invariant 4)."""
    limit = max(1, min(limit, 200))
    offset = max(0, offset)
    stmt = (
        select(AssistantAction)
        .order_by(AssistantAction.id.desc())
        .limit(limit)
        .offset(offset)
    )
    rows = list((await session.scalars(stmt)).all())
    return [
        AssistantActionOut(
            id=r.id,
            ts=r.ts,
            actor=r.actor,
            tool=r.tool,
            status=r.status,
            error_class=_error_class(r),
        )
        for r in rows
    ]


async def health_summary(session: AsyncSession) -> AssistantHealthOut:
    """Operational health of the assistant (issue #272): availability (reusing
    ``config_state``) + a 24h ok/refused/error breakdown + the last successful
    call's timestamp. Counts and timestamps only — no chat content or args, so a
    misconfigured model surfaces here without a user hitting the chat."""
    state = await config_state(session)
    since = now_ms() - _DAY_MS

    counts_stmt = (
        select(AssistantAction.status, func.count())
        .where(AssistantAction.ts >= since)
        .group_by(AssistantAction.status)
    )
    by_status = {status: int(n) for status, n in (await session.execute(counts_stmt)).all()}
    ok = by_status.get("ok", 0)
    refused = by_status.get("refused", 0)
    error = by_status.get("error", 0)

    last_ok_ts = await session.scalar(
        select(func.max(AssistantAction.ts)).where(AssistantAction.status == "ok")
    )
    last_action_ts = await session.scalar(select(func.max(AssistantAction.ts)))

    return AssistantHealthOut(
        available=bool(state["available"]),
        enabled=bool(state["enabled"]),
        model=str(state["model"]),
        ok_24h=ok,
        refused_24h=refused,
        error_24h=error,
        total_24h=ok + refused + error,
        last_ok_ts=last_ok_ts,
        last_action_ts=last_action_ts,
    )


# --- runtime config ---------------------------------------------------------------


async def config_state(session: AsyncSession) -> dict:
    """Effective assistant state: db row (if any) merged with env.

    ``available`` = env master switch AND db enabled AND an API key configured.
    """
    row = await session.get(AssistantConfig, 1)
    model = row.model if row and row.model else settings.assistant_default_model
    enabled = row.enabled if row else True
    return {
        "model": model,
        "enabled": enabled,
        "available": bool(
            settings.assistant_enabled and settings.openrouter_api_key and enabled
        ),
        "updated_ts": row.updated_ts if row else None,
        "updated_by": row.updated_by if row else None,
    }


async def set_config(
    session: AsyncSession, *, model: str, enabled: bool, actor: str
) -> dict:
    row = await session.get(AssistantConfig, 1)
    if row is None:
        row = AssistantConfig(id=1)
        session.add(row)
    row.model = model
    row.enabled = enabled
    row.updated_by = actor
    row.updated_ts = now_ms()
    await session.commit()
    return await config_state(session)


# --- provider replay / API projections -------------------------------------------


def provider_messages(messages: list[AssistantMessage], limit: int) -> list[dict]:
    """Map stored messages onto the OpenAI-compatible wire shape, newest `limit`.

    After windowing, leading tool results whose proposing assistant message fell
    off the window are dropped (a tool message without its call is a protocol
    error on every compatible provider).
    """
    out: list[dict] = []
    for m in messages[-limit:]:
        if m.role == "assistant":
            entry: dict = {"role": "assistant", "content": m.content or ""}
            if m.tool_calls:
                entry["tool_calls"] = [
                    {
                        "id": c.get("id") or "",
                        "type": "function",
                        "function": {
                            "name": c.get("name") or "",
                            "arguments": c["arguments"]
                            if isinstance(c.get("arguments"), str)
                            else json.dumps(c.get("arguments") or {}, ensure_ascii=False),
                        },
                    }
                    for c in m.tool_calls
                ]
            out.append(entry)
        elif m.role == "tool":
            out.append(
                {
                    "role": "tool",
                    "tool_call_id": m.tool_call_id or "",
                    "content": m.content or "",
                }
            )
        else:
            out.append({"role": "user", "content": m.content or ""})
    while out and out[0]["role"] == "tool":
        out.pop(0)
    return out


def to_conversation_out(c: AssistantConversation) -> AssistantConversationOut:
    return AssistantConversationOut(
        id=c.id, title=c.title, created_ts=c.created_ts, updated_ts=c.updated_ts
    )


def to_message_out(m: AssistantMessage) -> AssistantMessageOut:
    return AssistantMessageOut(
        id=m.id, ts=m.ts, role=m.role, content=m.content, tool_name=m.tool_name
    )


def _tool_activity_out(m: AssistantMessage, args: dict) -> AssistantMessageOut:
    """Project one stored ``tool`` message onto the activity item the UI replays:
    the streamed status/detail/links plus the proposing call's arguments (joined
    by the caller) — everything the live chip + per-record cards were built from."""
    links = [
        AssistantLink(
            type=str(link.get("type") or ""),
            id=str(link.get("id") or ""),
            ref=link.get("ref"),
            label=link.get("label"),
        )
        for link in (m.links or [])
        if isinstance(link, dict)
    ]
    return AssistantMessageOut(
        id=m.id,
        ts=m.ts,
        role="tool",
        content="",
        tool_name=m.tool_name,
        tool_status=m.tool_status,
        summary=m.tool_detail if isinstance(m.tool_detail, dict) else None,
        links=links,
        args=args,
    )


def conversation_view(messages: list[AssistantMessage]) -> list[AssistantMessageOut]:
    """Project stored messages onto what the chat replays when a thread reopens.

    ``user``/``assistant`` turns map 1:1 — but the tool-call-*only* proposal (an
    assistant row the model emitted with no prose) is dropped, exactly as the
    live stream shows nothing for it. Each ``tool`` row becomes an *activity*
    item carrying the streamed outcome (status/detail/links) joined with its
    proposing call's arguments, so a resumed conversation rebuilds the same tool
    chips + per-record "Open" cards the session showed (issue #197). Stored order
    is preserved, so cards land before the assistant's answer just like live.
    """
    args_by_call: dict[str, dict] = {}
    for m in messages:
        if m.role == "assistant" and m.tool_calls:
            for call in m.tool_calls:
                call_id = call.get("id")
                if call_id:
                    arguments = call.get("arguments")
                    args_by_call[call_id] = arguments if isinstance(arguments, dict) else {}

    out: list[AssistantMessageOut] = []
    for m in messages:
        if m.role == "user":
            out.append(to_message_out(m))
        elif m.role == "assistant":
            if m.content:  # keep real prose; drop the empty tool-call proposal
                out.append(to_message_out(m))
        elif m.role == "tool":
            out.append(_tool_activity_out(m, args_by_call.get(m.tool_call_id or "", {})))
    return out
