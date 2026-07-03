# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import logging
from contextlib import asynccontextmanager

import httpx
from fastapi import (
    Depends,
    FastAPI,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
    WebSocket,
)
from fastapi.responses import JSONResponse, Response
from sqlalchemy.ext.asyncio import AsyncSession

from . import (
    admin_repo,
    alert_repo,
    case_sm,
    ctr_repo,
    customer_repo,
    document_repo,
    document_validation,
    keycloak_admin,
    notification_repo,
    observability,
    queue,
    repository as repo,
    sar_repo,
    search_repo,
    transaction_repo,
    watchlist_repo,
    yente_client,
)
from .assistant import conversation_repo as assistant_repo
from .assistant import ws as assistant_ws
from .assistant.provider import OpenRouterProvider
from . import rule_repo
from .routers import (
    admin_assistant,
    admin_sanctions,
    admin_system,
    monitoring as monitoring_routes,
    network,
    query,
    sanctions,
)
from .auth import (
    require_feed_role,
    require_role,
    require_user,
    require_user_role,
    roles_of,
)
from .config import settings
from .db import SessionLocal, get_session, run_migrations
from .schemas import (
    AdminEventOut,
    AdminRolesUpdate,
    AdminUserCreate,
    AdminUserOut,
    AlertDismiss,
    AlertOut,
    AlertRelease,
    AnalyticsSummary,
    AssistantConfigOut,
    AssistantConfigUpdate,
    AssistantConversationOut,
    AssistantMessageOut,
    AssigneeOut,
    AssistantTestRequest,
    AssistantTestResult,
    CaseAssign,
    CaseCreate,
    CaseOut,
    CaseStatusUpdate,
    CtrDecision,
    CtrReportOut,
    CustomerCreate,
    CustomerDecision,
    CustomerKycUpdate,
    CustomerOut,
    DocumentOut,
    DocumentReviewUpdate,
    HistoryItem,
    ImportResult,
    IngestResult,
    NoteCreate,
    NotificationsResponse,
    RiskRatingOut,
    RiskRatingOverride,
    SarDecision,
    SarDraftUpdate,
    SarReportOut,
    ScreenRequest,
    ScreenResponse,
    SearchResponse,
    TransactionIn,
    TransactionOut,
    WatchlistEntryCreate,
    WatchlistEntryOut,
    WatchlistEntryUpdate,
    WatchlistImportOut,
)
from .storage import ObjectStorage, StorageUnavailable, get_storage

# Structured logs + request-id correlation; silences uvicorn's access log
# (it prints query strings — PII on /search?q=). See ADR 0010.
observability.setup_logging(settings.gateway_log_level, settings.gateway_log_format)
log = logging.getLogger("gateway")

_MANAGER_ROLES = {"manager_l2", "admin"}

# Manager-gated dependency (maker-checker): watchlist mutations, customer
# dispositions/overrides, and the terminal SAR file/no-file decision (#296).
# Defined here (not inline lower down) so routes above the watchlist block can
# also depend on it.
_manager_only = require_role("manager_l2", "admin")


def _is_manager(user: dict) -> bool:
    return bool(_MANAGER_ROLES & set(roles_of(user)))


@asynccontextmanager
async def lifespan(app: FastAPI):
    # One shared async client for the process lifetime.
    app.state.http = httpx.AsyncClient(timeout=settings.request_timeout)
    # Bring the schema up to head (Alembic; replaces the old create_all — ADR 0006).
    await run_migrations()
    # Seed the managed watchlist from the static demo data (idempotent) and make
    # sure the object-storage buckets exist. Both are best-effort: a storage
    # outage must not stop the gateway from serving screening/cases.
    try:
        async with SessionLocal() as session:
            seeded = await watchlist_repo.seed_if_empty(session)
            if seeded:
                log.info("seeded %d watchlist entries", seeded)
    except Exception:  # noqa: BLE001
        log.exception("watchlist seed failed")
    # Seed the built-in monitoring rules (ADR 0017, sandbox-only). Best-effort +
    # race-safe (UNIQUE rule_key); a failure must not stop the gateway booting.
    try:
        async with SessionLocal() as session:
            seeded_rules = await rule_repo.seed_defaults_if_empty(session)
            if seeded_rules:
                log.info("seeded %d monitoring rules", seeded_rules)
    except Exception:  # noqa: BLE001
        log.exception("monitoring-rule seed failed")
    try:
        get_storage().ensure_buckets()
    except Exception:  # noqa: BLE001
        log.exception("could not ensure object-storage buckets")
    log.info(
        "gateway started; yente=%s dataset=%s db=%s",
        settings.yente_base_url,
        settings.yente_dataset,
        settings.database_url.split("://", 1)[0],
    )
    try:
        yield
    finally:
        await app.state.http.aclose()


app = FastAPI(title="AML Integration Gateway", version="0.3.0", lifespan=lifespan)
observability.instrument(app)  # request-id + access log + HTTP metrics (ADR 0010)

# Feature surfaces that live in their own router module (keeps main.py bounded).
app.include_router(admin_sanctions.router)
app.include_router(admin_assistant.router)
app.include_router(admin_system.router)
app.include_router(query.router)
app.include_router(network.router)
app.include_router(sanctions.router)
app.include_router(monitoring_routes.router)


@app.get("/health")
async def health() -> dict:
    """Liveness probe (no dependency on yente)."""
    return {"status": "ok", "service": "gateway"}


@app.get("/health/ready")
async def health_ready() -> JSONResponse:
    """Readiness probe: DB + yente reachable (ADR 0010). 503 until both are."""
    ready, checks = await observability.readiness(app.state.http)
    return JSONResponse(
        status_code=200 if ready else 503,
        content={"status": "ready" if ready else "not_ready", "checks": checks},
    )


@app.get("/metrics", include_in_schema=False)
async def metrics(request: Request) -> Response:
    """Prometheus exposition, gated by the static scrape token (ADR 0010)."""
    return observability.metrics_response(request.headers.get("authorization"))


@app.get("/")
async def root() -> dict:
    return {
        "service": "aml-gateway",
        "yente": settings.yente_base_url,
        "dataset": settings.yente_dataset,
        "auth": "enabled" if settings.auth_enabled else "disabled",
        "routes": [
            "/health",
            "/health/ready",
            "/metrics",
            "/me",
            "/notifications",
            "/screen",
            "/search",
            "/history",
            "/cases",
            "/cases/assignees",
            "/cases/{id}",
            "/cases/{id}/status",
            "/cases/{id}/assign",
            "/cases/{id}/notes",
            "/cases/{id}/sar",
            "/cases/{id}/sar/decision",
            "/ctr",
            "/ctr/{id}",
            "/ctr/{id}/decision",
            "/customers/{id}/ctr",
            "/analytics/summary",
            "/customers",
            "/customers/{id}",
            "/customers/{id}/decision",
            "/customers/{id}/kyc",
            "/customers/{id}/risk-rating",
            "/customers/{id}/risk-ratings",
            "/customers/{id}/documents",
            "/customers/{id}/documents/{docId}",
            "/customers/{id}/documents/{docId}/review",
            "/cases/{id}/documents",
            "/cases/{id}/documents/{docId}",
            "/cases/{id}/documents/{docId}/review",
            "/transactions",
            "/query",
            "/network/overview",
            "/network/path",
            "/network/customers/{id}",
            "/network/{id}",
            "/alerts",
            "/alerts/{id}",
            "/alerts/{id}/escalate",
            "/alerts/{id}/dismiss",
            "/alerts/{id}/hold",
            "/alerts/{id}/release",
            "/watchlist",
            "/watchlist/{id}",
            "/watchlist/{id}/deactivate",
            "/watchlist/import",
            "/watchlist/imports",
            "/admin/users",
            "/admin/users/{id}/disable",
            "/admin/users/{id}/enable",
            "/admin/users/{id}/roles",
            "/admin/events",
            "/sanctions/lists",
            "/sanctions/lists/{name}",
            "/admin/sanctions/status",
            "/admin/sanctions/refresh",
            "/admin/sanctions/publish",
            "/admin/system/health",
            "/assistant/ws",
            "/assistant/config",
            "/assistant/conversations",
            "/assistant/conversations/{id}/messages",
            "/admin/assistant/config",
            "/admin/assistant/status",
            "/admin/assistant/actions",
        ],
    }


@app.get("/me")
async def me(user: dict = Depends(require_user)) -> dict:
    """Identity of the caller — echoes the Keycloak username + realm roles."""
    return {
        "username": user.get("preferred_username"),
        "roles": roles_of(user),
        "is_manager": _is_manager(user),
    }


@app.get("/notifications", response_model=NotificationsResponse)
async def notifications(
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> NotificationsResponse:
    """The caller's derived notification feed (issue #303).

    A migration-free, per-caller operational feed computed from existing state:
    overdue/due-soon cases I own, SARs approaching their statutory deadline,
    interdiction holds awaiting a manager, cases awaiting manager approval, and
    critical new alerts — each with a deep-link descriptor.

    **Anti-tipping-off (need-to-know):** items about a SAR-subject case surface
    only to the case owner and managers; ``notification_repo`` enforces that in
    the derivation, so the feed never broadens SAR-confidential work to staff
    outside need-to-know. Role floor (ADR 0008); ``ingest`` is rejected.
    """
    items = await notification_repo.build_feed(
        session,
        username=user.get("preferred_username") or "",
        roles=roles_of(user),
    )
    return NotificationsResponse(items=items, count=len(items))


@app.post("/screen", response_model=ScreenResponse)
async def screen(
    req: ScreenRequest,
    user: dict = Depends(require_feed_role),
    session: AsyncSession = Depends(get_session),
) -> ScreenResponse:
    """Screen a subject against yente; persist the run to history (best-effort).

    Requires a known business role; the `ingest` service-account role is also
    accepted here (it is a data feed — ADR 0008).
    """
    try:
        result = await yente_client.screen(req, app.state.http)
    except httpx.HTTPStatusError as e:
        raise HTTPException(
            status_code=502,
            detail=f"yente returned {e.response.status_code}: {e.response.text[:300]}",
        ) from e
    except httpx.RequestError as e:
        raise HTTPException(
            status_code=502,
            detail=f"cannot reach yente at {settings.yente_base_url}: {e}",
        ) from e

    # History is a side effect — never fail the screen because persistence failed.
    try:
        await repo.record_run(session, req, result, user.get("preferred_username") or "")
    except Exception:  # noqa: BLE001
        log.exception("failed to persist screening run")

    return result


@app.get("/search", response_model=SearchResponse)
async def global_search(
    q: str = Query(..., min_length=2, max_length=200, description="contains-match, case-insensitive"),
    limit: int = Query(5, ge=1, le=20, description="max hits per entity group"),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> SearchResponse:
    """Unified search across customers, cases, alerts, watchlist, transactions
    and screening runs (ADR 0009). The query is subject PII — never logged."""
    return await search_repo.search(session, q, limit=limit)


@app.get("/history", response_model=list[HistoryItem])
async def history(
    limit: int = Query(200, ge=1, le=500),
    offset: int = Query(0, ge=0),
    q: str | None = Query(None, min_length=1, max_length=200, description="subject contains-match"),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[HistoryItem]:
    """Past screening runs, newest first."""
    return await repo.list_runs(session, limit=limit, offset=offset, q=q)


@app.get("/cases", response_model=list[CaseOut])
async def list_cases(
    status: str | None = Query(None),
    customer_id: str | None = Query(None, alias="customerId"),
    q: str | None = Query(None, min_length=1, max_length=200, description="subject/ref contains-match"),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[CaseOut]:
    cases = await repo.list_cases(session, status=status, customer_id=customer_id, q=q)
    return [repo.to_case_out(c) for c in cases]


@app.post("/cases", response_model=CaseOut, status_code=201)
async def open_case(
    data: CaseCreate,
    response: Response,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> CaseOut:
    """Open a case from a screening hit. Idempotent per entity: returns the
    existing **active** case if one is open for that entity (as a 200, so a
    client can tell created from reused). A disposed (confirmed/cleared) case
    does not block a new one — a fresh hit re-opens investigation (issue #14)."""
    existing = await repo.get_case_by_entity(session, data.entity_id)
    if existing:
        response.status_code = 200
        return repo.to_case_out(existing)
    case = await repo.create_case(session, data, user.get("preferred_username") or "")
    return repo.to_case_out(case)


# NB: declared BEFORE `/cases/{case_id}` so "assignees" isn't captured as an id.
@app.get("/cases/assignees", response_model=list[AssigneeOut])
async def list_case_assignees(
    user: dict = Depends(_manager_only),
    admin: keycloak_admin.KeycloakAdmin = Depends(keycloak_admin.get_keycloak_admin),
) -> list[AssigneeOut]:
    """Eligible case owners for the manager's assign autocomplete (issue #297):
    enabled users holding an **owning** business role (``analyst_l1``/
    ``manager_l2``) — the same eligibility ``_validate_assignee_eligible``
    enforces on assign, surfaced so a manager picks from real analysts instead of
    typing a username blind. **Manager-only.** When the Keycloak admin adapter is
    not configured (dev/test/auth-disabled) eligibility can't be enumerated, so
    this returns an empty list and the UI falls back to a free-text assignee box
    (mirrors how the rest of the app degrades without the admin adapter). yente/
    Keycloak transport errors map to 502/503, never 500."""
    if not admin.available:
        return []
    try:
        users = await admin.list_users()
    except _KC_ERRORS as e:
        raise _kc_http_error(e) from e
    out: list[AssigneeOut] = []
    for u in users:
        if not u.get("enabled", True):
            continue
        roles = set(u.get("roles") or [])
        if not (_CASE_OWNING_ROLES & roles):
            continue
        name = " ".join(p for p in (u.get("first_name"), u.get("last_name")) if p).strip()
        out.append(
            AssigneeOut(
                username=u.get("username") or "",
                display_name=name or (u.get("username") or ""),
                roles=sorted(_CASE_OWNING_ROLES & roles),
            )
        )
    out.sort(key=lambda a: a.display_name.lower())
    return out


@app.get("/cases/{case_id}", response_model=CaseOut)
async def get_case(
    case_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> CaseOut:
    case = await repo.get_case(session, case_id)
    if not case:
        raise HTTPException(status_code=404, detail="case not found")
    return repo.to_case_out(case)


@app.post("/cases/{case_id}/status", response_model=CaseOut)
async def set_case_status(
    case_id: str,
    body: CaseStatusUpdate,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> CaseOut:
    """Transition a case. Enforces the state machine and the maker-checker rule
    (case dispositions and disposition reopens require a manager role)."""
    case = await repo.get_case(session, case_id)
    if not case:
        raise HTTPException(status_code=404, detail="case not found")
    if case_sm.requires_manager(case.status, body.status) and not _is_manager(user):
        raise HTTPException(
            status_code=403,
            detail="this case status transition requires a manager (manager_l2) role",
        )
    try:
        case = await repo.transition_case(
            session, case, body.status, user.get("preferred_username") or ""
        )
    except case_sm.InvalidTransition as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    return repo.to_case_out(case)


# Realm roles that may *own* a case. A case owner has to be a real analyst who
# works the queue — an auditor (read-only), an admin-only account, the `ingest`
# service account, or any account without a business owning role must never
# become the assignee, or the case silently leaves the analyst worklists. We
# validate the target against Keycloak (the same adapter the admin surface uses)
# before writing the owner.
_CASE_OWNING_ROLES = {"analyst_l1", "manager_l2"}


async def _validate_assignee_eligible(
    admin: keycloak_admin.KeycloakAdmin, username: str
) -> None:
    """Reject an assignee who is not a known, enabled, case-owning business user.

    Raises ``HTTPException`` 404 (no such user) / 422 (disabled, or lacks an
    owning role). When the Keycloak admin adapter is **not configured** (no
    client secret — dev/test/auth-disabled), eligibility cannot be checked, so we
    skip it rather than block assignment: this mirrors how the rest of the app
    degrades when the admin adapter is absent (the live deployment wires it). The
    upstream `_KC_ERRORS` (unreachable/unexpected) propagate as 502/503."""
    if not admin.available:
        return
    matches = await admin.list_users(q=username)
    target = next((u for u in matches if u.get("username") == username), None)
    if target is None:
        raise HTTPException(
            status_code=404, detail=f"no such user '{username}' to assign the case to"
        )
    if not target.get("enabled", True):
        raise HTTPException(
            status_code=422,
            detail=f"user '{username}' is disabled and cannot own a case",
        )
    if not (_CASE_OWNING_ROLES & set(target.get("roles") or [])):
        raise HTTPException(
            status_code=422,
            detail=f"user '{username}' is not an analyst and cannot own a case "
            "(requires analyst_l1 or manager_l2)",
        )


@app.post("/cases/{case_id}/assign", response_model=CaseOut)
async def assign_case(
    case_id: str,
    body: CaseAssign,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
    admin: keycloak_admin.KeycloakAdmin = Depends(keycloak_admin.get_keycloak_admin),
) -> CaseOut:
    """Assign or claim a case (issue #297).

    A **manager** (manager_l2/admin) may assign to any eligible analyst username.
    An **analyst** may only *claim* a case — assign it to themselves — and only
    when the case is unassigned or already theirs; reassigning someone else's
    case requires a manager (→ 403). The target must be a known, **enabled**
    user holding an owning business role (analyst_l1/manager_l2) — a typo, a
    disabled account, or an auditor/admin-only/no-role user is rejected (404
    unknown / 422 not-eligible) so the case never leaves the analyst queues.
    Appends an immutable ``assign`` audit event (Module H)."""
    case = await repo.get_case(session, case_id)
    if not case:
        raise HTTPException(status_code=404, detail="case not found")

    actor = user.get("preferred_username") or ""
    target = body.assignee
    if not _is_manager(user):
        # An analyst can only claim: assign to themselves, and only if the case
        # is unassigned or already theirs. Anything else is a manager action.
        if target != actor:
            raise HTTPException(
                status_code=403,
                detail="analysts may only claim a case for themselves; "
                "reassigning to another user requires a manager (manager_l2) role",
            )
        if case.assignee and case.assignee != actor:
            raise HTTPException(
                status_code=403,
                detail="this case is owned by another analyst; "
                "reassigning it requires a manager (manager_l2) role",
            )

    # The target has to be a real, enabled, case-owning user (not a typo, a
    # disabled account, or an auditor/admin-only/ingest identity).
    try:
        await _validate_assignee_eligible(admin, target)
    except _KC_ERRORS as e:
        raise _kc_http_error(e) from e

    # The optional handoff note is appended in the SAME transaction as the
    # ownership change (atomic — a note-write failure rolls the assignment back
    # too), so the new owner always sees *why* the case was routed to them, or
    # nothing changes at all (issue #297, PR #314 review).
    case = await repo.assign_case(session, case, target, actor, note=body.note)
    return repo.to_case_out(case)


@app.post("/cases/{case_id}/notes", response_model=CaseOut)
async def add_case_note(
    case_id: str,
    body: NoteCreate,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> CaseOut:
    case = await repo.get_case(session, case_id)
    if not case:
        raise HTTPException(status_code=404, detail="case not found")
    case = await repo.add_note(session, case, user.get("preferred_username") or "", body.text)
    return repo.to_case_out(case)


# --- SAR / STR filing (issue #296) -------------------------------------------
# The reporting pillar's filing object on a confirmed case. Drafting / viewing /
# editing is core analyst work (role floor); the terminal file/no-file decision
# is manager-gated (maker-checker) and appends a CaseEvent to the case audit.


@app.post("/cases/{case_id}/sar", response_model=SarReportOut, status_code=201)
async def create_case_sar(
    case_id: str,
    response: Response,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> SarReportOut:
    """Create (or return the existing) SAR/STR draft for a confirmed case.

    Idempotent per case — the existing draft answers 200, a newly drafted one
    201 (issue #14). Allowed only when the case status is ``confirmed`` —
    confirming suspicion is the regulatory trigger for a SAR (issue #296). A
    non-confirmed case → 409. The narrative is auto-drafted from the case
    evidence; the analyst edits it before any decision. Drafting appends an
    immutable ``CaseEvent`` (type ``sar``) attributed to the acting user."""
    case = await repo.get_case(session, case_id)
    if not case:
        raise HTTPException(status_code=404, detail="case not found")
    existing = await sar_repo.get_sar(session, case_id)
    if existing is not None:
        response.status_code = 200
        return sar_repo.to_sar_out(existing)
    try:
        report = await sar_repo.create_sar(
            session, case, user.get("preferred_username") or ""
        )
    except sar_repo.SarNotAllowed as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    return sar_repo.to_sar_out(report)


@app.get("/cases/{case_id}/sar", response_model=SarReportOut)
async def get_case_sar(
    case_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> SarReportOut:
    """The SAR/STR report for a case (404 if none has been drafted)."""
    case = await repo.get_case(session, case_id)
    if not case:
        raise HTTPException(status_code=404, detail="case not found")
    report = await sar_repo.get_sar(session, case_id)
    if not report:
        raise HTTPException(status_code=404, detail="no SAR for this case")
    return sar_repo.to_sar_out(report)


@app.patch("/cases/{case_id}/sar", response_model=SarReportOut)
async def update_case_sar(
    case_id: str,
    body: SarDraftUpdate,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> SarReportOut:
    """Edit the SAR narrative draft (any analyst/manager role). Allowed only
    while the SAR is still a draft (a decided SAR is terminal → 409). Each edit
    appends an immutable ``CaseEvent`` (type ``sar``) attributed to the acting
    user, carrying the new narrative's content fingerprint."""
    case = await repo.get_case(session, case_id)
    if not case:
        raise HTTPException(status_code=404, detail="case not found")
    report = await sar_repo.get_sar(session, case_id)
    if not report:
        raise HTTPException(status_code=404, detail="no SAR for this case")
    try:
        report = await sar_repo.update_narrative(
            session,
            report,
            body.narrative,
            case,
            user.get("preferred_username") or "",
        )
    except sar_repo.SarNotAllowed as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    return sar_repo.to_sar_out(report)


@app.post("/cases/{case_id}/sar/decision", response_model=SarReportOut)
async def decide_case_sar(
    case_id: str,
    body: SarDecision,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> SarReportOut:
    """File (with a regulator reference) or no-file (with a required rationale)
    a SAR. **Manager-gated** (maker-checker; analyst → 403). A no-file without a
    rationale is a 422 (the no-file reason is examined as heavily as a filing).
    Sets the SAR status + decision and appends a ``CaseEvent`` (issue #296)."""
    case = await repo.get_case(session, case_id)
    if not case:
        raise HTTPException(status_code=404, detail="case not found")
    report = await sar_repo.get_sar(session, case_id)
    if not report:
        raise HTTPException(status_code=404, detail="no SAR for this case")
    try:
        report = await sar_repo.decide(
            session,
            case,
            report,
            body.decision,
            user.get("preferred_username") or "",
            filed_ref=body.filed_ref,
            rationale=body.rationale,
        )
    except sar_repo.SarNotAllowed as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    return sar_repo.to_sar_out(report)


# --- CTR / threshold currency reporting (issue #302) -------------------------
# The OBJECTIVE-reporting pillar (parallel to SAR): CTR obligations are created
# automatically during transaction ingest when a customer's same-business-day
# cash aggregate meets the configured threshold (see ctr_repo.aggregate_cash_ctrs).
# Listing/viewing is core analyst/ops work (role floor); the terminal file/exempt
# decision is manager-gated (maker-checker) and appends a CtrEvent audit row.


@app.get("/ctr", response_model=list[CtrReportOut])
async def list_ctr(
    status: str | None = Query("draft", description="draft|filed|exempt|all"),
    customer_id: str | None = Query(None, alias="customerId"),
    overdue: bool = Query(False, description="only drafts past their filing deadline"),
    limit: int = Query(200, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[CtrReportOut]:
    """The CTR obligations queue (newest deadline first). Filter by ``status``,
    ``customerId`` or ``overdue`` (drafts past their filing deadline)."""
    reports = await ctr_repo.list_reports(
        session,
        status=status,
        customer_id=customer_id,
        overdue=overdue or None,
        limit=limit,
        offset=offset,
    )
    return [ctr_repo.to_ctr_out(r) for r in reports]


@app.get("/ctr/{ctr_id}", response_model=CtrReportOut)
async def get_ctr(
    ctr_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> CtrReportOut:
    """One CTR obligation (404 if unknown)."""
    report = await ctr_repo.get(session, ctr_id)
    if not report:
        raise HTTPException(status_code=404, detail="CTR not found")
    return ctr_repo.to_ctr_out(report)


@app.get("/customers/{customer_id}/ctr", response_model=list[CtrReportOut])
async def list_customer_ctr(
    customer_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[CtrReportOut]:
    """A customer's CTR obligations (404 if the customer is unknown)."""
    if not await customer_repo.get_customer(session, customer_id):
        raise HTTPException(status_code=404, detail="customer not found")
    reports = await ctr_repo.list_reports(session, status="all", customer_id=customer_id)
    return [ctr_repo.to_ctr_out(r) for r in reports]


@app.post("/ctr/{ctr_id}/decision", response_model=CtrReportOut)
async def decide_ctr(
    ctr_id: str,
    body: CtrDecision,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> CtrReportOut:
    """File (with a regulator reference) or exempt (with a required rationale) a
    CTR obligation. **Manager-gated** (maker-checker; analyst → 403). An exempt
    without a rationale is a 422 (the exemption reason is examined as heavily as a
    filing). Sets the status + decision and appends a ``CtrEvent`` (issue #302)."""
    report = await ctr_repo.get(session, ctr_id)
    if not report:
        raise HTTPException(status_code=404, detail="CTR not found")
    try:
        report = await ctr_repo.decide(
            session,
            report,
            body.decision,
            user.get("preferred_username") or "",
            filed_ref=body.filed_ref,
            rationale=body.rationale,
        )
    except ctr_repo.CtrNotAllowed as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    return ctr_repo.to_ctr_out(report)


@app.get("/analytics/summary", response_model=AnalyticsSummary)
async def analytics_summary(
    days: int = Query(14, ge=1, le=90),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> AnalyticsSummary:
    """Server-computed dashboard metrics (Module G)."""
    return await repo.analytics_summary(session, days=days)


# --- watchlist management (Module B) -----------------------------------------
# Viewing is open to any realm user; all mutations (add/edit/deactivate/import)
# require a manager (manager_l2 / admin) — enforced via the module-level
# `_manager_only` dependency (defined near the top), mirrored in the UI.


@app.get("/watchlist", response_model=list[WatchlistEntryOut])
async def list_watchlist(
    status: str = Query("active", description="active | inactive | all"),
    q: str | None = Query(None, description="match name or id (contains)"),
    limit: int = Query(200, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[WatchlistEntryOut]:
    entries = await watchlist_repo.list_entries(
        session, status=status, q=q, limit=limit, offset=offset
    )
    return [watchlist_repo.to_entry_out(e) for e in entries]


@app.post("/watchlist", response_model=WatchlistEntryOut, status_code=201)
async def create_watchlist_entry(
    data: WatchlistEntryCreate,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> WatchlistEntryOut:
    if data.id and await watchlist_repo.get_entry(session, data.id):
        raise HTTPException(status_code=409, detail=f"entry '{data.id}' already exists")
    entry = await watchlist_repo.create_entry(
        session, data, user.get("preferred_username") or ""
    )
    return watchlist_repo.to_entry_out(entry)


@app.patch("/watchlist/{entry_id}", response_model=WatchlistEntryOut)
async def update_watchlist_entry(
    entry_id: str,
    patch: WatchlistEntryUpdate,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> WatchlistEntryOut:
    entry = await watchlist_repo.get_entry(session, entry_id)
    if not entry:
        raise HTTPException(status_code=404, detail="watchlist entry not found")
    entry = await watchlist_repo.update_entry(
        session, entry, patch, user.get("preferred_username") or ""
    )
    return watchlist_repo.to_entry_out(entry)


@app.post("/watchlist/{entry_id}/deactivate", response_model=WatchlistEntryOut)
async def deactivate_watchlist_entry(
    entry_id: str,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> WatchlistEntryOut:
    entry = await watchlist_repo.get_entry(session, entry_id)
    if not entry:
        raise HTTPException(status_code=404, detail="watchlist entry not found")
    entry = await watchlist_repo.deactivate_entry(
        session, entry, user.get("preferred_username") or ""
    )
    return watchlist_repo.to_entry_out(entry)


@app.get("/watchlist/imports", response_model=list[WatchlistImportOut])
async def list_watchlist_imports(
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[WatchlistImportOut]:
    return await watchlist_repo.list_imports(session)


@app.post("/watchlist/import", response_model=ImportResult)
async def import_watchlist_csv(
    file: UploadFile = File(...),
    commit: bool = Query(False, description="false = dry-run preview; true = apply"),
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
    storage: ObjectStorage = Depends(get_storage),
) -> ImportResult:
    """Bulk-import watchlist entries from a CSV. Dry-run by default.

    Always archives the raw upload to object storage (provenance). With
    ``commit=true`` it upserts the valid rows and writes one audit row per change.
    """
    data = await file.read()
    if len(data) > settings.watchlist_import_max_bytes:
        raise HTTPException(status_code=413, detail="file too large")
    try:
        return await watchlist_repo.import_csv(
            session,
            storage,
            filename=file.filename or "upload.csv",
            data=data,
            actor=user.get("preferred_username") or "",
            commit=commit,
        )
    except watchlist_repo.WatchlistImportTooLarge as e:
        raise HTTPException(status_code=413, detail=str(e)) from e
    except watchlist_repo.WatchlistImportError as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    except StorageUnavailable as e:
        raise HTTPException(
            status_code=503, detail=f"object storage unavailable: {e}"
        ) from e


# --- customers + onboarding gate (Module D, ADR 0007) ------------------------
# Onboarding screens the subject before the customer is usable: no customer is
# activated without a screening decision. Activating/rejecting a flagged customer
# is a manager-gated maker-checker disposition.


@app.get("/customers", response_model=list[CustomerOut])
async def list_customers(
    status: str | None = Query(None, description="pending|active|rejected|inactive|all"),
    q: str | None = Query(None, description="match name or ref (contains)"),
    risk: str | None = Query(None, description="high|medium|low"),
    limit: int = Query(200, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[CustomerOut]:
    customers = await customer_repo.list_customers(
        session, status=status, q=q, risk=risk, limit=limit, offset=offset
    )
    counts = await alert_repo.open_alert_counts(session, [c.id for c in customers])
    return [
        customer_repo.to_customer_out(c, open_alerts=counts.get(c.id, 0)) for c in customers
    ]


@app.post("/customers", response_model=CustomerOut, status_code=201)
async def onboard_customer(
    data: CustomerCreate,
    user: dict = Depends(require_feed_role),
    session: AsyncSession = Depends(get_session),
) -> CustomerOut:
    """Onboard a customer. Screens the subject first (the gate): a screening
    failure blocks onboarding (502) — no customer is created without a decision."""
    req = ScreenRequest(
        name=data.name,
        birth_date=data.birth_date,
        nationality=data.nationality,
        id_number=data.id_number,
        passport_number=data.passport_number,
        registration_number=data.registration_number,
        address=data.address,
        entity_schema=data.schema_,
        source="onboarding",
    )
    try:
        result = await yente_client.screen(req, app.state.http)
    except httpx.HTTPStatusError as e:
        raise HTTPException(
            status_code=502,
            detail=f"yente returned {e.response.status_code}: {e.response.text[:300]}",
        ) from e
    except httpx.RequestError as e:
        raise HTTPException(
            status_code=502,
            detail=f"cannot reach yente at {settings.yente_base_url}: {e}",
        ) from e

    customer = await customer_repo.onboard(
        session, data, req, result, user.get("preferred_username") or ""
    )
    open_alerts = await alert_repo.count_open_alerts(session, customer.id)
    return customer_repo.to_customer_out(customer, open_alerts=open_alerts, include_events=True)


# --- client / KYC documents (Module D/H, ADR 0014) ---------------------------
# Upload + view KYC / evidence files (PDF / JPEG / PNG) attached to a customer OR
# a case so an analyst can judge customer suitability. Any known user role may
# upload and view (it is core analyst work) — `ingest` (machine feed role) is
# rejected via require_user_role. Append-only: there is no delete. Bytes stream
# back through the gateway behind this role floor (never presigned URLs).


async def _owner_exists(session: AsyncSession, owner_type: str, owner_id: str) -> bool:
    if owner_type == document_repo.OWNER_CUSTOMER:
        return await customer_repo.get_customer(session, owner_id) is not None
    return await repo.get_case(session, owner_id) is not None


async def _upload_document(
    owner_type: str,
    owner_id: str,
    file: UploadFile,
    doc_type: str,
    user: dict,
    session: AsyncSession,
    storage: ObjectStorage,
) -> DocumentOut:
    if not await _owner_exists(session, owner_type, owner_id):
        raise HTTPException(status_code=404, detail=f"{owner_type} not found")
    data = await file.read()
    if len(data) > settings.document_max_bytes:
        raise HTTPException(status_code=413, detail="file too large")
    try:
        content_type = document_validation.validate_upload(data, file.content_type, doc_type)
    except document_validation.DocTypeInvalid as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    except document_validation.DocumentTypeNotAllowed as e:
        raise HTTPException(status_code=415, detail=str(e)) from e
    try:
        doc = await document_repo.add_document(
            session,
            storage,
            owner_type=owner_type,
            owner_id=owner_id,
            data=data,
            filename=document_repo.safe_filename(file.filename or "upload"),
            content_type=content_type,
            doc_type=doc_type,
            actor=user.get("preferred_username") or "",
        )
    except StorageUnavailable as e:
        raise HTTPException(status_code=503, detail=f"object storage unavailable: {e}") from e
    # PII-safe: identifiers + size only, never bytes or filename contents.
    log.info(
        "document uploaded owner=%s/%s doc=%s type=%s size=%d",
        owner_type,
        owner_id,
        doc.id,
        doc_type,
        doc.size_bytes,
    )
    return document_repo.to_document_out(doc)


async def _list_documents(
    owner_type: str, owner_id: str, session: AsyncSession
) -> list[DocumentOut]:
    if not await _owner_exists(session, owner_type, owner_id):
        raise HTTPException(status_code=404, detail=f"{owner_type} not found")
    docs = await document_repo.list_documents(session, owner_type, owner_id)
    return [document_repo.to_document_out(d) for d in docs]


async def _download_document(
    owner_type: str,
    owner_id: str,
    doc_id: str,
    session: AsyncSession,
    storage: ObjectStorage,
) -> Response:
    # get_document also guards tenancy (path owner must match the row's owner).
    doc = await document_repo.get_document(session, owner_type, owner_id, doc_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="document not found")
    try:
        data = await document_repo.read_bytes(storage, doc)
    except StorageUnavailable as e:
        raise HTTPException(status_code=503, detail=f"object storage unavailable: {e}") from e
    return Response(
        content=data,
        media_type=doc.content_type,
        headers={
            # RFC 6266 — escapes the (attacker-controlled) filename and keeps the
            # header latin-1-encodable for non-ASCII (e.g. Arabic) names.
            "Content-Disposition": document_repo.content_disposition_inline(doc.filename),
            # Defense-in-depth for serving user-uploaded bytes inline same-origin:
            # don't MIME-sniff, and sandbox the document if ever opened directly.
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
        },
    )


@app.post("/customers/{customer_id}/documents", response_model=DocumentOut, status_code=201)
async def upload_customer_document(
    customer_id: str,
    file: UploadFile = File(...),
    doc_type: str = Form("other"),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
    storage: ObjectStorage = Depends(get_storage),
) -> DocumentOut:
    """Attach a KYC / evidence document to a customer."""
    return await _upload_document(
        document_repo.OWNER_CUSTOMER, customer_id, file, doc_type, user, session, storage
    )


@app.get("/customers/{customer_id}/documents", response_model=list[DocumentOut])
async def list_customer_documents(
    customer_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[DocumentOut]:
    return await _list_documents(document_repo.OWNER_CUSTOMER, customer_id, session)


@app.get("/customers/{customer_id}/documents/{doc_id}")
async def download_customer_document(
    customer_id: str,
    doc_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
    storage: ObjectStorage = Depends(get_storage),
) -> Response:
    return await _download_document(
        document_repo.OWNER_CUSTOMER, customer_id, doc_id, session, storage
    )


@app.post("/cases/{case_id}/documents", response_model=DocumentOut, status_code=201)
async def upload_case_document(
    case_id: str,
    file: UploadFile = File(...),
    doc_type: str = Form("other"),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
    storage: ObjectStorage = Depends(get_storage),
) -> DocumentOut:
    """Attach a KYC / evidence document to a case."""
    return await _upload_document(
        document_repo.OWNER_CASE, case_id, file, doc_type, user, session, storage
    )


@app.get("/cases/{case_id}/documents", response_model=list[DocumentOut])
async def list_case_documents(
    case_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[DocumentOut]:
    return await _list_documents(document_repo.OWNER_CASE, case_id, session)


@app.get("/cases/{case_id}/documents/{doc_id}")
async def download_case_document(
    case_id: str,
    doc_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
    storage: ObjectStorage = Depends(get_storage),
) -> Response:
    return await _download_document(
        document_repo.OWNER_CASE, case_id, doc_id, session, storage
    )


async def _review_document(
    owner_type: str,
    owner_id: str,
    doc_id: str,
    body: DocumentReviewUpdate,
    user: dict,
    session: AsyncSession,
) -> DocumentOut:
    """Apply a review decision to one document (shared by both owners).

    The owner must exist (404) and the document must belong to it (tenancy guard,
    404). The status/date/reason validation happens in ``DocumentReviewUpdate``
    (→ 422). Appends an immutable ``document`` audit event on the owner.
    """
    if not await _owner_exists(session, owner_type, owner_id):
        raise HTTPException(status_code=404, detail=f"{owner_type} not found")
    doc = await document_repo.set_review(
        session,
        owner_type,
        owner_id,
        doc_id,
        status=body.review_status,
        actor=user.get("preferred_username") or "",
        expiry=body.expiry_date,
        reason=body.rejection_reason,
    )
    if doc is None:
        raise HTTPException(status_code=404, detail="document not found")
    log.info(
        "document reviewed owner=%s/%s doc=%s status=%s",
        owner_type,
        owner_id,
        doc_id,
        body.review_status,
    )
    return doc


@app.post("/customers/{customer_id}/documents/{doc_id}/review", response_model=DocumentOut)
async def review_customer_document(
    customer_id: str,
    doc_id: str,
    body: DocumentReviewUpdate,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> DocumentOut:
    """Record a review decision (accept/reject/expire) + expiry on a customer
    document. Any known analyst/manager role may review (it is core analyst
    work); appends an immutable ``document`` audit event (issue #238)."""
    return await _review_document(
        document_repo.OWNER_CUSTOMER, customer_id, doc_id, body, user, session
    )


@app.post("/cases/{case_id}/documents/{doc_id}/review", response_model=DocumentOut)
async def review_case_document(
    case_id: str,
    doc_id: str,
    body: DocumentReviewUpdate,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> DocumentOut:
    """Record a review decision (accept/reject/expire) + expiry on a case
    document (issue #238)."""
    return await _review_document(
        document_repo.OWNER_CASE, case_id, doc_id, body, user, session
    )


@app.get("/customers/{customer_id}", response_model=CustomerOut)
async def get_customer(
    customer_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> CustomerOut:
    customer = await customer_repo.get_customer(session, customer_id)
    if not customer:
        raise HTTPException(status_code=404, detail="customer not found")
    open_alerts = await alert_repo.count_open_alerts(session, customer.id)
    return customer_repo.to_customer_out(customer, open_alerts=open_alerts, include_events=True)


@app.post("/customers/{customer_id}/decision", response_model=CustomerOut)
async def decide_customer(
    customer_id: str,
    body: CustomerDecision,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> CustomerOut:
    """Maker-checker onboarding disposition: activate or reject a pending customer."""
    customer = await customer_repo.get_customer(session, customer_id)
    if not customer:
        raise HTTPException(status_code=404, detail="customer not found")
    try:
        customer = await customer_repo.decide(
            session, customer, body.decision, user.get("preferred_username") or "", body.note
        )
    except customer_repo.InvalidCustomerTransition as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    open_alerts = await alert_repo.count_open_alerts(session, customer.id)
    return customer_repo.to_customer_out(customer, open_alerts=open_alerts, include_events=True)


@app.patch("/customers/{customer_id}/kyc", response_model=CustomerOut)
async def update_customer_kyc(
    customer_id: str,
    body: CustomerKycUpdate,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> CustomerOut:
    """Update a customer's KYC/EDD fields (review dates, SoF/SoW, occupation,
    expected activity). Any known analyst/manager role may edit (it is core
    analyst work); the update appends an immutable ``kyc`` audit event. This is
    display/context data — it does not change the customer's risk band or status
    (issue #269)."""
    customer = await customer_repo.get_customer(session, customer_id)
    if not customer:
        raise HTTPException(status_code=404, detail="customer not found")
    customer = await customer_repo.update_kyc(
        session, customer, body, user.get("preferred_username") or ""
    )
    open_alerts = await alert_repo.count_open_alerts(session, customer.id)
    return customer_repo.to_customer_out(customer, open_alerts=open_alerts, include_events=True)


@app.post("/customers/{customer_id}/risk-rating", response_model=CustomerOut)
async def override_customer_risk_rating(
    customer_id: str,
    body: RiskRatingOverride,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> CustomerOut:
    """Manually override a customer's risk band (issue #290, audit R1).

    Maker-checker: manager-gated like the onboarding disposition. The override
    supersedes the engine-computed band for display but the computed rating is
    retained; a non-empty rationale is required (422), and the override appends
    an immutable ``customer_risk_ratings`` history row + a ``CustomerEvent``."""
    customer = await customer_repo.get_customer(session, customer_id)
    if not customer:
        raise HTTPException(status_code=404, detail="customer not found")
    customer = await customer_repo.set_risk_override(
        session, customer, body.band, body.rationale, user.get("preferred_username") or ""
    )
    open_alerts = await alert_repo.count_open_alerts(session, customer.id)
    return customer_repo.to_customer_out(customer, open_alerts=open_alerts, include_events=True)


@app.get("/customers/{customer_id}/risk-ratings", response_model=list[RiskRatingOut])
async def list_customer_risk_ratings(
    customer_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[RiskRatingOut]:
    """The customer's effective-dated rating history (computed + overrides),
    newest first — append-only (issue #290)."""
    customer = await customer_repo.get_customer(session, customer_id)
    if not customer:
        raise HTTPException(status_code=404, detail="customer not found")
    ratings = await customer_repo.list_risk_ratings(session, customer_id)
    return [customer_repo.to_risk_rating_out(r) for r in ratings]


# --- transactions + monitoring (Module C, ADR 0007) --------------------------
# Ingest is a JSON-batch stand-in for Core-Banking/ISO ingestion. Each batch is
# stored (idempotent per ref) and run through the monitoring rules inline; the
# queue module is the seam an ARQ worker would slot into.


@app.post("/transactions", response_model=IngestResult)
async def ingest_transactions(
    batch: list[TransactionIn],
    user: dict = Depends(require_feed_role),
    session: AsyncSession = Depends(get_session),
) -> IngestResult:
    """Ingest a transaction batch and run monitoring → alerts."""
    if not batch:
        raise HTTPException(status_code=422, detail="empty transaction batch")
    if len(batch) > settings.transaction_ingest_max_rows:
        raise HTTPException(status_code=413, detail="batch too large")
    # app.state.http is the yente client for counterparty interdiction screening
    # (issue #295). Passed through the queue seam into the monitoring orchestration.
    return await queue.submit_ingest(
        session, batch, user.get("preferred_username") or "", app.state.http
    )


@app.get("/transactions", response_model=list[TransactionOut])
async def list_transactions(
    customer_id: str | None = Query(None, alias="customerId"),
    date_from: int | None = Query(None, ge=0),
    date_to: int | None = Query(None, ge=0),
    direction: str | None = Query(None, description="credit|debit"),
    channel: str | None = Query(None, description="cash|wire|transfer|atm|card"),
    min_amount: float | None = Query(None, ge=0),
    country: str | None = Query(None, max_length=64, description="counterparty country code"),
    limit: int = Query(200, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[TransactionOut]:
    txns = await transaction_repo.list_transactions(
        session,
        customer_id=customer_id,
        date_from=date_from,
        date_to=date_to,
        direction=direction,
        channel=channel,
        min_amount=min_amount,
        country=country,
        limit=limit,
        offset=offset,
    )
    alert_ids, interdiction = await transaction_repo.txn_context_by_ref(session, txns)
    return [
        transaction_repo.to_transaction_out(
            t, alert_ids.get(t.ref, []), interdiction.get(t.ref)
        )
        for t in txns
    ]


# --- alerts (Module C/D, ADR 0007) -------------------------------------------
# Alerts are generated (onboarding screen + monitoring), never POSTed. Escalation
# opens a Case (analyst action); dismissal is a manager-gated disposition.


@app.get("/alerts", response_model=list[AlertOut])
async def list_alerts(
    status: str | None = Query("open", description="open|new|in_review|escalated|dismissed|all"),
    severity: str | None = Query(None),
    typology: str | None = Query(None),
    source: str | None = Query(None),
    customer_id: str | None = Query(None, alias="customerId"),
    case_id: str | None = Query(None, alias="caseId"),
    q: str | None = Query(None, min_length=1, max_length=200, description="subject/ref contains-match"),
    limit: int = Query(200, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[AlertOut]:
    alerts = await alert_repo.list_alerts(
        session,
        status=status,
        severity=severity,
        typology=typology,
        source=source,
        customer_id=customer_id,
        case_id=case_id,
        q=q,
        limit=limit,
        offset=offset,
    )
    return [alert_repo.to_alert_out(a) for a in alerts]


@app.get("/alerts/{alert_id}", response_model=AlertOut)
async def get_alert(
    alert_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> AlertOut:
    alert = await alert_repo.get_alert(session, alert_id)
    if not alert:
        raise HTTPException(status_code=404, detail="alert not found")
    return alert_repo.to_alert_out(alert)


@app.post("/alerts/{alert_id}/escalate", response_model=CaseOut, status_code=201)
async def escalate_alert(
    alert_id: str,
    response: Response,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> CaseOut:
    """Open (or reuse) a Case from an alert and link it. Idempotent per alert —
    a reused case answers 200, a newly opened one 201 (issue #14)."""
    alert = await alert_repo.get_alert(session, alert_id)
    if not alert:
        raise HTTPException(status_code=404, detail="alert not found")
    # Terminal dispositions cannot be re-escalated. Escalating a `released`
    # (adjudicated false-positive) interdiction alert would flip it back to
    # `escalated` while `resolved_by`/`resolution` stay set — silently
    # un-releasing the payment (issue #359, F1).
    if alert.status in ("dismissed", "released"):
        raise HTTPException(
            status_code=409, detail=f"cannot escalate a {alert.status} alert"
        )
    _alert, case, created = await alert_repo.escalate(
        session, alert, user.get("preferred_username") or ""
    )
    if not created:
        response.status_code = 200
    return repo.to_case_out(case)


@app.post("/alerts/{alert_id}/dismiss", response_model=AlertOut)
async def dismiss_alert(
    alert_id: str,
    body: AlertDismiss,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> AlertOut:
    """Close an alert without escalation (manager-gated maker-checker disposition)."""
    alert = await alert_repo.get_alert(session, alert_id)
    if not alert:
        raise HTTPException(status_code=404, detail="alert not found")
    if alert.status == "escalated":
        raise HTTPException(status_code=409, detail="alert already escalated to a case")
    # A `held` interdiction payment must be adjudicated via /release (which records
    # the false-positive rationale), never silently dismissed; `released` and
    # `dismissed` are terminal — re-dismissing must not overwrite the recorded
    # disposition (issue #359, F1).
    if alert.status in ("held", "released", "dismissed"):
        raise HTTPException(
            status_code=409,
            detail=f"cannot dismiss a {alert.status} alert; use release to adjudicate a held payment",
        )
    try:
        alert = await alert_repo.dismiss(
            session, alert, user.get("preferred_username") or "", body.reason
        )
    except alert_repo.AlertDispositionError as e:
        # Defense-in-depth: the repo refuses to clobber an existing adjudication
        # record even if a status the guard above missed reaches it.
        raise HTTPException(status_code=409, detail=str(e)) from e
    return alert_repo.to_alert_out(alert)


# --- interdiction: hold / release a flagged payment (issue #295) -------------
# Manager-gated dispositions on counterparty-sanctions alerts: hold the payment,
# then either escalate it (true positive → a case) or release it as a false
# positive with a recorded adjudication rationale. Only valid on a
# ``sanctions_counterparty`` alert; the state machine is hold → released|escalated.


def _require_interdiction_alert(alert):
    if alert is None:
        raise HTTPException(status_code=404, detail="alert not found")
    if alert.typology != alert_repo.SANCTIONS_COUNTERPARTY:
        raise HTTPException(
            status_code=409, detail="hold/release apply only to interdiction alerts"
        )
    return alert


# Hold is legal only from the open pre-escalation statuses. `held` is allowed so
# the action is idempotent; `escalated` is rejected (an escalated, case-linked
# alert must not be silently moved back to `held` — that would leave `case_id`
# set with a status other than `escalated`), as are the terminal dispositions.
_HOLDABLE_STATUSES = ("new", "in_review", "held")


@app.post("/alerts/{alert_id}/hold", response_model=AlertOut)
async def hold_alert(
    alert_id: str,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> AlertOut:
    """Hold the flagged payment (manager-gated interdiction-alert adjudication).

    **Honest scope:** this records the interdiction *alert* disposition; it does
    NOT propagate a settlement stop to a core-banking feed — there is no
    settlement system in this slice (the propagation is an explicit follow-up).

    State machine (issue #295 remediation): legal only from an open
    pre-escalation status (`new`/`in_review`), idempotent from `held`. An
    `escalated` (case-linked) alert cannot be moved back to `held`, and the
    terminal `dismissed`/`released` states are not re-holdable → 409."""
    alert = _require_interdiction_alert(await alert_repo.get_alert(session, alert_id))
    if alert.status not in _HOLDABLE_STATUSES:
        raise HTTPException(
            status_code=409,
            detail=f"cannot hold an alert in status {alert.status!r}",
        )
    alert = await alert_repo.hold(session, alert, user.get("preferred_username") or "")
    return alert_repo.to_alert_out(alert)


@app.post("/alerts/{alert_id}/release", response_model=AlertOut)
async def release_alert(
    alert_id: str,
    body: AlertRelease,
    user: dict = Depends(_manager_only),
    session: AsyncSession = Depends(get_session),
) -> AlertOut:
    """Release a held payment as a false positive (match adjudication).

    Requires a prior hold (state machine: only ``held`` is releasable) and a
    false-positive rationale (a blank one is a 422, enforced on ``AlertRelease``).
    Manager-gated."""
    alert = _require_interdiction_alert(await alert_repo.get_alert(session, alert_id))
    if alert.status != "held":
        raise HTTPException(status_code=409, detail="only a held payment can be released")
    alert = await alert_repo.release(
        session, alert, user.get("preferred_username") or "", body.rationale
    )
    return alert_repo.to_alert_out(alert)


# --- admin: user lifecycle (ADR 0008, issue #84) -------------------------------
# The first admin-only surface — onboarding/offboarding realm users and role
# assignment through the Keycloak admin adapter. Offboarding disables the
# account and revokes its sessions; it never deletes (the audit trail keeps its
# actor). Every action appends an immutable AdminEvent.

_admin_only = require_role("admin")

_KC_ERRORS = (
    keycloak_admin.KeycloakAdminUnavailable,
    keycloak_admin.KeycloakAdminNotFound,
    keycloak_admin.KeycloakAdminConflict,
    keycloak_admin.KeycloakAdminError,
)


def _kc_http_error(e: Exception) -> HTTPException:
    """Translate adapter errors to HTTP (503 unconfigured / 404 / 409 / 502)."""
    if isinstance(e, keycloak_admin.KeycloakAdminUnavailable):
        return HTTPException(status_code=503, detail=str(e))
    if isinstance(e, keycloak_admin.KeycloakAdminNotFound):
        return HTTPException(status_code=404, detail=str(e))
    if isinstance(e, keycloak_admin.KeycloakAdminConflict):
        return HTTPException(status_code=409, detail=str(e))
    return HTTPException(status_code=502, detail=str(e))


@app.get("/admin/users", response_model=list[AdminUserOut])
async def admin_list_users(
    q: str | None = Query(None, description="filter by username/email (contains)"),
    user: dict = Depends(_admin_only),
    admin: keycloak_admin.KeycloakAdmin = Depends(keycloak_admin.get_keycloak_admin),
) -> list[AdminUserOut]:
    try:
        users = await admin.list_users(q=q)
    except _KC_ERRORS as e:
        raise _kc_http_error(e) from e
    return [AdminUserOut(**u) for u in users]


@app.post("/admin/users", response_model=AdminUserOut, status_code=201)
async def admin_create_user(
    data: AdminUserCreate,
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
    admin: keycloak_admin.KeycloakAdmin = Depends(keycloak_admin.get_keycloak_admin),
) -> AdminUserOut:
    """Onboard a user with a temporary password (must be changed at first login)."""
    actor = user.get("preferred_username") or ""
    try:
        created = await admin.create_user(
            username=data.username,
            email=data.email,
            first_name=data.first_name,
            last_name=data.last_name,
            temporary_password=data.temporary_password,
            roles=data.roles,
        )
    except _KC_ERRORS as e:
        raise _kc_http_error(e) from e
    # Audit the lifecycle action — roles/email only, never the credential.
    await admin_repo.record_event(
        session,
        actor=actor,
        action="user_created",
        target_username=created["username"],
        target_id=created["id"],
        detail={"roles": created["roles"], "email": created.get("email")},
    )
    return AdminUserOut(**created)


@app.post("/admin/users/{user_id}/disable", response_model=AdminUserOut)
async def admin_disable_user(
    user_id: str,
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
    admin: keycloak_admin.KeycloakAdmin = Depends(keycloak_admin.get_keycloak_admin),
) -> AdminUserOut:
    """Offboard: disable the account and revoke its sessions. Never deletes."""
    actor = user.get("preferred_username") or ""
    try:
        target = await admin.get_user(user_id)
        if not target:
            raise HTTPException(status_code=404, detail="user not found")
        if target["username"] == actor:
            raise HTTPException(status_code=409, detail="you cannot disable your own account")
        updated = await admin.set_enabled(user_id, False)
    except _KC_ERRORS as e:
        raise _kc_http_error(e) from e
    await admin_repo.record_event(
        session,
        actor=actor,
        action="user_disabled",
        target_username=updated["username"],
        target_id=user_id,
    )
    return AdminUserOut(**updated)


@app.post("/admin/users/{user_id}/enable", response_model=AdminUserOut)
async def admin_enable_user(
    user_id: str,
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
    admin: keycloak_admin.KeycloakAdmin = Depends(keycloak_admin.get_keycloak_admin),
) -> AdminUserOut:
    actor = user.get("preferred_username") or ""
    try:
        target = await admin.get_user(user_id)
        if not target:
            raise HTTPException(status_code=404, detail="user not found")
        updated = await admin.set_enabled(user_id, True)
    except _KC_ERRORS as e:
        raise _kc_http_error(e) from e
    await admin_repo.record_event(
        session,
        actor=actor,
        action="user_enabled",
        target_username=updated["username"],
        target_id=user_id,
    )
    return AdminUserOut(**updated)


@app.put("/admin/users/{user_id}/roles", response_model=AdminUserOut)
async def admin_set_user_roles(
    user_id: str,
    body: AdminRolesUpdate,
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
    admin: keycloak_admin.KeycloakAdmin = Depends(keycloak_admin.get_keycloak_admin),
) -> AdminUserOut:
    """Replace the user's business-role set (whitelisted roles only — 422 otherwise)."""
    actor = user.get("preferred_username") or ""
    try:
        target = await admin.get_user(user_id)
        if not target:
            raise HTTPException(status_code=404, detail="user not found")
        updated = await admin.set_roles(user_id, body.roles)
    except _KC_ERRORS as e:
        raise _kc_http_error(e) from e
    await admin_repo.record_event(
        session,
        actor=actor,
        action="roles_set",
        target_username=updated["username"],
        target_id=user_id,
        detail={"roles": updated["roles"], "previous": target["roles"]},
    )
    return AdminUserOut(**updated)


@app.get("/admin/events", response_model=list[AdminEventOut])
async def admin_list_events(
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
) -> list[AdminEventOut]:
    """The immutable user-lifecycle audit trail, newest first."""
    return await admin_repo.list_events(session, limit=limit, offset=offset)


# --- conversational assistant (ADR 0012, issue #119) ---------------------------
# The chat itself runs over a WebSocket (browsers can't set an Authorization
# header there, so auth is the first frame — see assistant/ws.py). The REST
# surface below is config + the caller's own conversation history.


@app.websocket("/assistant/ws")
async def assistant_chat_ws(websocket: WebSocket) -> None:
    """Streaming assistant chat. First frame: {"type": "auth", "token": <jwt>}."""
    await assistant_ws.chat_ws(websocket)


@app.get("/assistant/config", response_model=AssistantConfigOut)
async def get_assistant_config(
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> AssistantConfigOut:
    """Assistant availability + model — the UI gates the chat panel off this.
    Never carries the API key (env-only by design)."""
    return AssistantConfigOut(**await assistant_repo.config_state(session))


@app.put("/admin/assistant/config", response_model=AssistantConfigOut)
async def set_assistant_config(
    body: AssistantConfigUpdate,
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
) -> AssistantConfigOut:
    """Set the runtime model id / enabled flag (admin-only). The change is a
    lifecycle action: it appends an immutable AdminEvent (ADR 0008 pattern)."""
    actor = user.get("preferred_username") or ""
    state = await assistant_repo.set_config(
        session, model=body.model, enabled=body.enabled, actor=actor
    )
    await admin_repo.record_event(
        session,
        actor=actor,
        action="assistant_config_set",
        target_username="",
        target_id="assistant",
        detail={"model": body.model, "enabled": body.enabled},
    )
    return AssistantConfigOut(**state)


@app.post("/admin/assistant/test", response_model=AssistantTestResult)
async def test_assistant_model(
    body: AssistantTestRequest,
    user: dict = Depends(_admin_only),
    session: AsyncSession = Depends(get_session),
) -> AssistantTestResult:
    """Admin diagnostic (#151): ping the LLM provider with a model id so a typo or
    bad key is caught here — not when an analyst opens the chat. Read-only (a
    minimal 1-token completion); makes no DB change and never returns the key."""
    model = (body.model or "").strip() or (await assistant_repo.config_state(session))["model"]
    if not settings.assistant_enabled:
        return AssistantTestResult(
            ok=False, model=model,
            error="the assistant is disabled by the gateway env (ASSISTANT_ENABLED=false)",
        )
    if not settings.openrouter_api_key:
        return AssistantTestResult(
            ok=False, model=model,
            error="no API key configured — set OPENROUTER_API_KEY on the gateway",
        )
    provider = OpenRouterProvider(
        base_url=settings.openrouter_base_url,
        api_key=settings.openrouter_api_key,
        model=model,
        timeout=settings.assistant_request_timeout,
        http=app.state.http,
    )
    result = await provider.probe()
    return AssistantTestResult(
        ok=result["ok"],
        model=model,
        latency_ms=result.get("latency_ms"),
        error=result.get("error"),
    )


@app.get("/assistant/conversations", response_model=list[AssistantConversationOut])
async def list_assistant_conversations(
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[AssistantConversationOut]:
    """The caller's own chat threads, most recently active first."""
    username = user.get("preferred_username") or ""
    convs = await assistant_repo.list_conversations(session, username)
    return [assistant_repo.to_conversation_out(c) for c in convs]


@app.get(
    "/assistant/conversations/{conversation_id}/messages",
    response_model=list[AssistantMessageOut],
)
async def list_assistant_messages(
    conversation_id: str,
    user: dict = Depends(require_user_role),
    session: AsyncSession = Depends(get_session),
) -> list[AssistantMessageOut]:
    """Messages of one of the caller's conversations (owner-scoped: another
    user's id behaves like a missing one). User/assistant turns plus replayable
    tool activity — the chips + per-record "Open" cards a resumed thread rebuilds
    (issue #197); the bare tool-call proposal is dropped."""
    username = user.get("preferred_username") or ""
    try:
        conv = await assistant_repo.get_or_create(session, username, conversation_id)
    except LookupError:
        raise HTTPException(status_code=404, detail="conversation not found") from None
    messages = await assistant_repo.list_messages(session, conv.id)
    return assistant_repo.conversation_view(messages)
