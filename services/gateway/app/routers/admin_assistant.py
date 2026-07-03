"""Admin: assistant operational status & action audit (issue #272, audit §5.3).

The assistant admin surface configures the model (``/admin/assistant/config``)
but said nothing about whether the assistant is actually *working* or what users
have asked it to do. This router adds two read-only admin views:

- ``GET /admin/assistant/status`` — a health summary (availability + a 24h
  ok/refused/error breakdown + the last successful call), so a misconfigured
  model surfaces here, not when an analyst opens the chat.
- ``GET /admin/assistant/actions`` — recent ``assistant_actions`` audit rows,
  newest-first, as a **privacy-safe projection**: tool name / status / error
  class / timestamp / actor only — **never** the tool args or any chat content
  (AGENTS.md invariant 4: no screened-subject PII leaves the gateway).

Admin-only (ADR 0008 role floor): analyst/manager/auditor and the ``ingest``
service account all get 403; only ``admin`` reaches these.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from ..assistant import conversation_repo as assistant_repo
from ..auth import require_role
from ..db import get_session
from ..schemas import AssistantActionOut, AssistantHealthOut

router = APIRouter(prefix="/admin/assistant", tags=["admin"])

_admin_only = require_role("admin")


@router.get("/status", response_model=AssistantHealthOut)
async def assistant_status(
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
) -> AssistantHealthOut:
    """Assistant operational health (admin-only): availability + a 24h
    ok/refused/error breakdown + the last successful call. Counts and timestamps
    only — never chat content or tool args."""
    return await assistant_repo.health_summary(session)


@router.get("/actions", response_model=list[AssistantActionOut])
async def assistant_actions(
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
) -> list[AssistantActionOut]:
    """Recent assistant tool actions, newest-first (admin-only). A privacy-safe
    projection of ``assistant_actions``: tool / status / error class / ts / actor.
    The tool args and chat content are deliberately omitted (PII)."""
    return await assistant_repo.list_actions(session, limit=limit, offset=offset)
