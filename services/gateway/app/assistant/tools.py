"""Read-only tool registry — the assistant's security boundary (ADR 0012).

Each tool wraps the **same repo function its REST route uses**; because tools
bypass HTTP, the registry re-applies the route's gates itself, in fixed order:

  known tool? → caller role permitted? → args validate (extra=forbid)? →
  run → **audit** (append-only ``assistant_actions``, every attempt).

The actor and roles come from the **verified JWT claims** passed in by the
socket — never from chat text. Unknown tools, forbidden roles and invalid args
are refused (audited, surfaced to the model as a tool error), never executed.
Phase 1 (issue #119) registers read-only tools exclusively.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from .. import alert_repo, customer_repo, repository as repo, search_repo
from .. import transaction_repo, watchlist_repo, yente_client
from ..auth import USER_ROLES, roles_of
from ..schemas import ScreenRequest
from . import conversation_repo

log = logging.getLogger("gateway.assistant")


@dataclass(frozen=True)
class ToolResult:
    status: str  # ok | refused | error
    content: dict  # model-facing payload (JSON-serializable)
    detail: dict  # compact audit summary (counts/ids — no bulk data)
    # Deep-link descriptors for the records this tool returned — {type, id, ref,
    # label}, derived deterministically from `content` (never the model), so the
    # UI can jump to a record the assistant actually looked up. See `_links_for`.
    links: list = field(default_factory=list)


class _Args(BaseModel):
    """Base for tool arguments: unknown fields are refusals, not silent drops."""

    model_config = ConfigDict(extra="forbid")


class ScreenSubjectArgs(_Args):
    name: str = Field(..., min_length=1, max_length=512, description="Full name to screen")
    birth_date: str | None = Field(None, description="ISO date or year, e.g. '1975-04-12' or '1975'")
    nationality: str | None = Field(None, description="ISO 3166 alpha-2 country code, e.g. 'iq'")
    country: str | None = Field(None, description="Country of residence / jurisdiction (ISO code)")
    id_number: str | None = Field(None, description="National ID / civil number")
    passport_number: str | None = Field(None, description="Passport number")
    registration_number: str | None = Field(None, description="Company registration number")
    address: str | None = Field(None, description="Street address")
    entity_schema: str = Field("Person", description="Person | Company | Organization")
    limit: int = Field(10, ge=1, le=20, description="Max candidates to return")


class AnalyticsArgs(_Args):
    days: int = Field(14, ge=1, le=90, description="Window in days")


class SearchArgs(_Args):
    q: str = Field(..., min_length=2, max_length=200, description="Name/ref/id to find (contains-match)")
    limit: int = Field(5, ge=1, le=10, description="Max hits per entity group")


class ListCasesArgs(_Args):
    status: str | None = Field(
        None, description="open | in_review | escalated | confirmed | cleared (omit for all)"
    )
    customer_id: str | None = Field(None, description="Only cases linked to this customer id")
    limit: int = Field(25, ge=1, le=50)


class GetCaseArgs(_Args):
    case_id: str = Field(..., min_length=1, max_length=64, description="Case id (not the CASE-n ref)")


class ListCustomersArgs(_Args):
    status: str | None = Field(None, description="pending | active | rejected | inactive (omit for all)")
    risk: str | None = Field(None, description="high | medium | low")
    q: str | None = Field(None, max_length=200, description="Name/ref contains-match")
    limit: int = Field(25, ge=1, le=50)


class ListAlertsArgs(_Args):
    status: str | None = Field(
        "open", description="open (= new+in_review) | new | in_review | escalated | dismissed | all"
    )
    severity: str | None = Field(None, description="critical | high | medium | low")
    customer_id: str | None = Field(None, description="Only alerts for this customer id")
    limit: int = Field(25, ge=1, le=50)


class ListTransactionsArgs(_Args):
    customer_id: str | None = Field(None, description="Only transactions of this customer id")
    limit: int = Field(25, ge=1, le=50)


class ListWatchlistArgs(_Args):
    status: str = Field("active", description="active | inactive | all")
    q: str | None = Field(None, max_length=200, description="Name/id contains-match")
    limit: int = Field(25, ge=1, le=50)


# --- handlers (return (model_content, audit_detail)) -----------------------------


async def _screen_subject(
    session: AsyncSession, http: httpx.AsyncClient, actor: str, args: ScreenSubjectArgs
) -> tuple[dict, dict]:
    req = ScreenRequest(
        name=args.name,
        birth_date=args.birth_date,
        nationality=args.nationality,
        country=args.country,
        id_number=args.id_number,
        passport_number=args.passport_number,
        registration_number=args.registration_number,
        address=args.address,
        entity_schema=args.entity_schema,
        limit=args.limit,
        source="assistant",
    )
    result = await yente_client.screen(req, http)
    # Same contract as POST /screen: history is a best-effort side effect. On
    # failure roll back so the session is not left in pending-rollback for the
    # caller's subsequent audit write (issue #359, F2).
    try:
        await repo.record_run(session, req, result, actor)
    except Exception:  # noqa: BLE001
        log.exception("assistant: failed to persist screening run")
        await session.rollback()
    hits = [
        {
            "id": h.id,
            "caption": h.caption,
            "score": h.score,
            "match": h.match,
            "datasets": h.datasets,
            "topics": h.topics,
        }
        for h in result.hits
    ]
    return (
        {"dataset": result.dataset, "total": result.total, "hits": hits},
        {"total": result.total},
    )


async def _get_analytics_summary(
    session: AsyncSession, http: httpx.AsyncClient, actor: str, args: AnalyticsArgs
) -> tuple[dict, dict]:
    summary = await repo.analytics_summary(session, days=args.days)
    return summary.model_dump(by_alias=True, mode="json"), {"days": args.days}


async def _search_records(
    session: AsyncSession, http: httpx.AsyncClient, actor: str, args: SearchArgs
) -> tuple[dict, dict]:
    res = await search_repo.search(session, args.q, limit=args.limit)
    return (
        res.model_dump(by_alias=True, mode="json"),
        {"groups": sum(1 for g in res.groups if g.total)},
    )


async def _list_cases(
    session: AsyncSession, http: httpx.AsyncClient, actor: str, args: ListCasesArgs
) -> tuple[dict, dict]:
    cases = await repo.list_cases(session, status=args.status, customer_id=args.customer_id)
    rows = [
        {
            "id": c.id,
            "ref": c.ref,
            "subject": c.subject_name,
            "entityCaption": c.entity_caption,
            "status": c.status,
            "risk": c.risk,
            "score": c.score,
            "createdTs": c.created_ts,
        }
        for c in cases[: args.limit]
    ]
    return {"count": len(rows), "cases": rows}, {"count": len(rows)}


async def _get_case(
    session: AsyncSession, http: httpx.AsyncClient, actor: str, args: GetCaseArgs
) -> tuple[dict, dict]:
    case = await repo.get_case(session, args.case_id)
    if case is None:
        return {"found": False}, {"found": False}
    out = repo.to_case_out(case).model_dump(by_alias=True, mode="json")
    out["events"] = out.get("events", [])[-10:]  # newest tail; keep tokens sane
    return {"found": True, "case": out}, {"found": True, "ref": case.ref}


async def _list_customers(
    session: AsyncSession, http: httpx.AsyncClient, actor: str, args: ListCustomersArgs
) -> tuple[dict, dict]:
    customers = await customer_repo.list_customers(
        session, status=args.status, q=args.q, risk=args.risk, limit=args.limit
    )
    rows = [
        {
            "id": c.id,
            "ref": c.ref,
            "name": c.name,
            "schema": c.schema_,
            "status": c.status,
            "risk": c.risk,
            "nationality": c.nationality,
        }
        for c in customers
    ]
    return {"count": len(rows), "customers": rows}, {"count": len(rows)}


async def _list_alerts(
    session: AsyncSession, http: httpx.AsyncClient, actor: str, args: ListAlertsArgs
) -> tuple[dict, dict]:
    alerts = await alert_repo.list_alerts(
        session,
        status=args.status,
        severity=args.severity,
        customer_id=args.customer_id,
        limit=args.limit,
    )
    rows = [
        {
            "id": a.id,
            "ref": a.ref,
            "severity": a.severity,
            "typology": a.typology,
            "status": a.status,
            "subject": a.subject_name,
            "customerId": a.customer_id,
            "caseId": a.case_id,
            "createdTs": a.created_ts,
        }
        for a in alerts
    ]
    return {"count": len(rows), "alerts": rows}, {"count": len(rows)}


async def _list_transactions(
    session: AsyncSession, http: httpx.AsyncClient, actor: str, args: ListTransactionsArgs
) -> tuple[dict, dict]:
    txns = await transaction_repo.list_transactions(
        session, customer_id=args.customer_id, limit=args.limit
    )
    rows = [
        {
            "id": t.id,
            "ref": t.ref,
            "customerId": t.customer_id,
            "ts": t.ts,
            "amount": t.amount,
            "currency": t.currency,
            "direction": t.direction,
            "channel": t.channel,
            "counterpartyCountry": t.counterparty_country,
        }
        for t in txns
    ]
    return {"count": len(rows), "transactions": rows}, {"count": len(rows)}


async def _list_watchlist(
    session: AsyncSession, http: httpx.AsyncClient, actor: str, args: ListWatchlistArgs
) -> tuple[dict, dict]:
    entries = await watchlist_repo.list_entries(
        session, status=args.status, q=args.q, limit=args.limit
    )
    rows = [
        {
            "id": e.id,
            "name": e.name,
            "schema": e.schema_,
            "topics": e.topics,
            "status": e.status,
        }
        for e in entries
    ]
    return {"count": len(rows), "entries": rows}, {"count": len(rows)}


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    args_model: type[_Args]
    roles: tuple[str, ...]
    handler: Callable[..., Awaitable[tuple[dict, dict]]]


# Phase 1: every tool is read-only and open to all business roles (the same
# floor as the GET routes it mirrors). Mutation tools arrive in Phase 2 with
# per-tool manager gates + confirmation.
REGISTRY: dict[str, ToolSpec] = {
    spec.name: spec
    for spec in (
        ToolSpec(
            "screen_subject",
            "Screen a person or company against the sanctions/watchlist datasets "
            "(OpenSanctions + the local blacklist). Returns scored candidate matches. "
            "The run is recorded to screening history.",
            ScreenSubjectArgs,
            USER_ROLES,
            _screen_subject,
        ),
        ToolSpec(
            "get_analytics_summary",
            "Dashboard metrics for the last N days: screening volume, open cases, "
            "high-risk counts, risk distribution, case pipeline, alert and customer roll-ups.",
            AnalyticsArgs,
            USER_ROLES,
            _get_analytics_summary,
        ),
        ToolSpec(
            "search_records",
            "Unified search across customers, cases, alerts, watchlist entries, "
            "transactions and screening history by name/reference/id.",
            SearchArgs,
            USER_ROLES,
            _search_records,
        ),
        ToolSpec(
            "list_cases",
            "List investigation cases, optionally filtered by status or customer.",
            ListCasesArgs,
            USER_ROLES,
            _list_cases,
        ),
        ToolSpec(
            "get_case",
            "Fetch one case with its decision log and audit trail.",
            GetCaseArgs,
            USER_ROLES,
            _get_case,
        ),
        ToolSpec(
            "list_customers",
            "List customers, optionally filtered by status, risk band or a name/ref search.",
            ListCustomersArgs,
            USER_ROLES,
            _list_customers,
        ),
        ToolSpec(
            "list_alerts",
            "List alerts (screening/onboarding/monitoring), filterable by status, "
            "severity or customer.",
            ListAlertsArgs,
            USER_ROLES,
            _list_alerts,
        ),
        ToolSpec(
            "list_transactions",
            "List ingested transactions, optionally for one customer (newest first).",
            ListTransactionsArgs,
            USER_ROLES,
            _list_transactions,
        ),
        ToolSpec(
            "list_watchlist",
            "List entries on the managed local watchlist (read-only).",
            ListWatchlistArgs,
            USER_ROLES,
            _list_watchlist,
        ),
    )
}


def tool_definitions(user: dict) -> list[dict]:
    """OpenAI-format tool definitions, pre-filtered to the caller's roles —
    the model is never shown a tool the caller could not run."""
    caller_roles = set(roles_of(user))
    out = []
    for spec in REGISTRY.values():
        if not caller_roles & set(spec.roles):
            continue
        schema = spec.args_model.model_json_schema()
        schema.setdefault("additionalProperties", False)
        out.append(
            {
                "type": "function",
                "function": {
                    "name": spec.name,
                    "description": spec.description,
                    "parameters": schema,
                },
            }
        )
    return out


def _clamp(value: object, limit: int = 500) -> str:
    try:
        text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    except (TypeError, ValueError):
        text = str(value)
    return text[:limit]


# A single answer can reference many records; cap how many become jump links so
# the panel stays scannable (the model can still summarise the rest in prose).
_LINK_CAP = 8


def _links_for(name: str, content: dict) -> list[dict]:
    """Deep-link descriptors for the records a read tool returned (issue #197/#137).

    Built deterministically from the tool's OWN ``content`` — so the assistant can
    only ever link to a record it actually looked up; the model never supplies an
    id. ``type`` reuses the unified-search vocabulary the UI already maps to pages
    (customer|case|alert|watchlist|transaction|screening). ``screen_subject`` hits
    are external OpenSanctions entities (not app records) → no link.
    """
    raw: list[dict] = []
    if name == "list_cases":
        for c in content.get("cases", []):
            raw.append({"type": "case", "id": c.get("id"), "ref": c.get("ref"),
                        "label": c.get("subject") or c.get("entityCaption")})
    elif name == "get_case":
        c = content.get("case")
        if c:
            # get_case serializes CaseOut (CamelModel) → subjectName, not subject.
            raw.append({"type": "case", "id": c.get("id"), "ref": c.get("ref"),
                        "label": c.get("subjectName") or c.get("entityCaption")})
    elif name == "list_customers":
        for c in content.get("customers", []):
            raw.append({"type": "customer", "id": c.get("id"), "ref": c.get("ref"),
                        "label": c.get("name")})
    elif name == "list_alerts":
        for a in content.get("alerts", []):
            raw.append({"type": "alert", "id": a.get("id"), "ref": a.get("ref"),
                        "label": a.get("subject")})
    elif name == "list_transactions":
        for t in content.get("transactions", []):
            raw.append({"type": "transaction", "id": t.get("id"), "ref": t.get("ref"),
                        "label": t.get("ref")})
    elif name == "list_watchlist":
        for e in content.get("entries", []):
            raw.append({"type": "watchlist", "id": e.get("id"), "ref": None,
                        "label": e.get("name")})
    elif name == "search_records":
        for g in content.get("groups", []):
            gtype = g.get("type")
            for h in g.get("hits", []):
                raw.append({"type": gtype, "id": h.get("id"), "ref": h.get("ref"),
                            "label": h.get("title")})

    out: list[dict] = []
    for link in raw:
        rid = link.get("id")
        if not rid:
            continue  # a record we can't address isn't a link
        label = link.get("label")
        out.append({
            "type": link["type"],
            "id": str(rid),
            "ref": link.get("ref"),
            "label": str(label)[:80] if label else None,
        })
        if len(out) >= _LINK_CAP:
            break
    return out


async def execute(
    name: str,
    raw_args: object,
    *,
    session: AsyncSession,
    http: httpx.AsyncClient,
    user: dict,
    conversation_id: str,
) -> ToolResult:
    """Run one proposed tool call through the security gate. Never raises for
    a bad proposal — refusals/errors come back as statuses (and are audited)."""
    actor = user.get("preferred_username") or ""

    async def refuse(reason: str) -> ToolResult:
        await conversation_repo.record_action(
            session,
            actor=actor,
            conversation_id=conversation_id,
            tool=name,
            args={"raw": _clamp(raw_args)},
            status="refused",
            error=reason[:512],
        )
        return ToolResult("refused", {"error": reason}, {})

    spec = REGISTRY.get(name)
    if spec is None:
        return await refuse(
            "unknown tool: the assistant has read-only tools; this action must be "
            "performed in the console by an authorized user"
        )
    if not set(spec.roles) & set(roles_of(user)):
        return await refuse(f"requires one of roles: {', '.join(spec.roles)}")
    try:
        args = spec.args_model.model_validate(raw_args)
    except ValidationError as e:
        first = "; ".join(
            f"{'.'.join(str(p) for p in err.get('loc', ()))}: {err.get('msg', '')}"
            for err in e.errors()[:3]
        )
        return await refuse(f"invalid arguments: {first}")

    args_dump = args.model_dump(exclude_none=True)
    try:
        content, detail = await spec.handler(session, http, actor, args)
    except httpx.HTTPError as e:
        # A handler failure may leave the session in a pending-rollback state (a DB
        # error mid-handler); roll back first so the audit write below can commit
        # instead of raising PendingRollbackError and tearing down the socket
        # (issue #359, F2).
        await session.rollback()
        await conversation_repo.record_action(
            session,
            actor=actor,
            conversation_id=conversation_id,
            tool=name,
            args=args_dump,
            status="error",
            error=f"upstream unreachable: {e.__class__.__name__}",
        )
        return ToolResult(
            "error",
            {"error": "the screening backend is unreachable — try again later"},
            {},
        )
    except Exception as e:  # noqa: BLE001 — a tool failure must not kill the socket
        log.exception("assistant tool %s failed", name)
        await session.rollback()  # clear any pending-rollback before auditing (F2)
        await conversation_repo.record_action(
            session,
            actor=actor,
            conversation_id=conversation_id,
            tool=name,
            args=args_dump,
            status="error",
            error=str(e)[:512],
        )
        return ToolResult("error", {"error": "tool execution failed"}, {})

    # Ok-path audit: if even this write fails, surface a tool error rather than
    # letting the exception propagate and kill the chat socket (issue #359, F2).
    try:
        await conversation_repo.record_action(
            session,
            actor=actor,
            conversation_id=conversation_id,
            tool=name,
            args=args_dump,
            status="ok",
            detail=detail,
        )
    except Exception:  # noqa: BLE001
        log.exception("assistant: failed to audit tool %s", name)
        await session.rollback()
        return ToolResult("error", {"error": "tool execution failed"}, {})
    return ToolResult("ok", content, detail, links=_links_for(name, content))
