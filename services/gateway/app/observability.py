"""Observability: structured JSON logs, request-ID correlation, Prometheus
metrics, and the readiness probe (ADR 0010, issue #49).

PII discipline (invariant 4): nothing in this module logs a query string, a
request body, a token, or any screened-subject attribute. The access log
carries method / path / route template / status / duration / request-id only,
and uvicorn's own access log (which prints the full request line including
``/search?q=<name>``) is taken out of the pipeline by :func:`setup_logging`.

Single-process metrics registry: correct while the gateway runs one uvicorn
worker. When issue #45 adds workers, switch to prometheus_client multiprocess
mode.
"""

from __future__ import annotations

import hmac
import json
import logging
import re
import time
import uuid
from contextvars import ContextVar
from datetime import datetime, timezone

import httpx
from fastapi import FastAPI, HTTPException, Request, Response
from prometheus_client import (
    CONTENT_TYPE_LATEST,
    Counter,
    Gauge,
    Histogram,
    generate_latest,
)
from sqlalchemy import text

from .config import settings
from .db import SessionLocal, engine

log = logging.getLogger("gateway.observability")
access_log = logging.getLogger("gateway.access")

# Correlation id for the in-flight request; bound by the middleware, read by
# the formatters so every log line emitted during a request carries it.
request_id_var: ContextVar[str] = ContextVar("request_id", default="")

# Inbound X-Request-ID values we trust enough to echo into logs/headers.
_REQUEST_ID_RE = re.compile(r"[A-Za-z0-9._-]{1,128}")

# Probe/scrape endpoints: measured in metrics, excluded from the access log.
_QUIET_PATHS = {"/health", "/health/ready", "/metrics"}

# LogRecord's own attributes — everything else on a record came in via
# ``extra=`` and gets merged into the JSON document.
_STD_ATTRS = frozenset(
    vars(logging.LogRecord("", 0, "", 0, "", (), None)).keys()
) | {"message", "asctime", "taskName"}


# --- structured logging -------------------------------------------------------


class JsonFormatter(logging.Formatter):
    """One JSON object per line: ts/level/logger/msg + request_id + extras."""

    def format(self, record: logging.LogRecord) -> str:
        out: dict = {
            "ts": datetime.fromtimestamp(record.created, tz=timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        rid = request_id_var.get()
        if rid:
            out["request_id"] = rid
        for key, value in record.__dict__.items():
            if key not in _STD_ATTRS and not key.startswith("_") and key not in out:
                out[key] = value
        if record.exc_info:
            out["exc"] = self.formatException(record.exc_info)
        return json.dumps(out, default=str, ensure_ascii=False)


class ConsoleFormatter(logging.Formatter):
    """Human-friendly local format; still carries the request id."""

    def format(self, record: logging.LogRecord) -> str:
        base = super().format(record)
        rid = request_id_var.get()
        return f"{base} [rid={rid}]" if rid else base


def setup_logging(level: str = "info", fmt: str = "json") -> None:
    """Configure process-wide logging (root handler + uvicorn loggers).

    uvicorn/uvicorn.error propagate to the root handler so their lines come out
    in the same format; **uvicorn.access is silenced** — its request line
    includes query strings (subject PII on ``/search?q=``), and the gateway's
    own access log replaces it.
    """
    handler = logging.StreamHandler()
    if fmt == "console":
        handler.setFormatter(
            ConsoleFormatter("%(asctime)s %(levelname)-7s %(name)s: %(message)s")
        )
    else:
        handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.setLevel(level.upper())
    root.handlers = [handler]
    for name in ("uvicorn", "uvicorn.error"):
        lg = logging.getLogger(name)
        lg.handlers = []
        lg.propagate = True
    accesslg = logging.getLogger("uvicorn.access")
    accesslg.handlers = []
    accesslg.propagate = False


# --- metrics --------------------------------------------------------------------

HTTP_REQUESTS = Counter(
    "http_requests_total",
    "HTTP requests handled by the gateway",
    ["method", "route", "status"],
)
HTTP_DURATION = Histogram(
    "http_request_duration_seconds",
    "Gateway HTTP request latency",
    ["method", "route"],
)
YENTE_DURATION = Histogram(
    "yente_request_duration_seconds",
    "Latency of upstream yente match calls",
    ["outcome"],
)
SCREENINGS = Counter(
    "screenings_total",
    "Subject screenings performed (ad-hoc, feed and onboarding-gate)",
    ["outcome"],
)


def _pool_stat(attr: str) -> float:
    """Read a stat off the engine's pool; 0 where the pool doesn't track it
    (SQLite runs on NullPool)."""
    fn = getattr(engine.pool, attr, None)
    try:
        return float(fn()) if callable(fn) else 0.0
    except Exception:  # noqa: BLE001 — a broken stat must never break a scrape
        return 0.0


DB_POOL_SIZE = Gauge("db_pool_size", "SQLAlchemy connection-pool size")
DB_POOL_SIZE.set_function(lambda: _pool_stat("size"))
DB_POOL_CHECKED_OUT = Gauge(
    "db_pool_checked_out", "SQLAlchemy connections currently in use"
)
DB_POOL_CHECKED_OUT.set_function(lambda: _pool_stat("checkedout"))


def observe_screening(outcome: str, seconds: float) -> None:
    """Record one upstream screening call (called from the yente adapter)."""
    SCREENINGS.labels(outcome).inc()
    YENTE_DURATION.labels(outcome).observe(seconds)


def metrics_response(authorization: str | None) -> Response:
    """The /metrics body, gated by the static scrape token (ADR 0010).

    Empty ``METRICS_TOKEN`` disables the surface (404) — same pattern as the
    Keycloak admin secret. The token is compared constant-time.
    """
    if not settings.metrics_token:
        raise HTTPException(status_code=404, detail="metrics disabled (METRICS_TOKEN unset)")
    supplied = ""
    if authorization and authorization.lower().startswith("bearer "):
        supplied = authorization[7:].strip()
    if not hmac.compare_digest(supplied.encode(), settings.metrics_token.encode()):
        raise HTTPException(status_code=401, detail="invalid or missing scrape token")
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


# --- readiness ------------------------------------------------------------------


async def readiness(http: httpx.AsyncClient) -> tuple[bool, dict[str, str]]:
    """Check the two hard runtime dependencies: the database and yente.

    Bodies carry only ok/failed (no error detail leaves the process); the
    reason goes to the server log.
    """
    checks = {"db": "ok", "yente": "ok"}
    try:
        async with SessionLocal() as session:
            await session.execute(text("SELECT 1"))
    except Exception as e:  # noqa: BLE001
        checks["db"] = "failed"
        log.warning("readiness: db check failed (%s)", type(e).__name__)
    try:
        resp = await http.get(f"{settings.yente_base_url}/healthz", timeout=5.0)
        if resp.status_code != 200:
            checks["yente"] = "failed"
            log.warning("readiness: yente /healthz returned %s", resp.status_code)
    except Exception as e:  # noqa: BLE001
        checks["yente"] = "failed"
        log.warning("readiness: yente check failed (%s)", type(e).__name__)
    return all(v == "ok" for v in checks.values()), checks


# --- per-dependency health checks (issue #38, audit §5.2) ---------------------
# Building blocks for the admin system-health dashboard. Each returns a
# ``DependencyCheck`` = (status, detail, latency_ms); ``status`` is one of
# ``ok`` / ``degraded`` / ``down``. These are *deeper* than /health/ready (which
# stays the lightweight unauthenticated DB+yente probe): they additionally cover
# MinIO, Keycloak/JWKS, the assistant provider config, and the migration head,
# and they carry a human ``detail`` + latency for the admin board. None ever
# raises — a probe failure is itself the signal, mapped to a status.
#
# PII discipline (invariant 4): a ``detail`` carries only operational facts
# (counts, versions, exception *types*, status codes) — never a secret, token,
# or screened-subject attribute.

# Short per-check timeout so a single hung dependency can't stall the whole
# board. Each check is independent and run concurrently by the router.
_HEALTH_TIMEOUT = 4.0


class DependencyCheck:
    """Result of one dependency probe. ``latency_ms`` is None for checks that do
    no I/O (e.g. the assistant config look-up)."""

    __slots__ = ("status", "detail", "latency_ms")

    def __init__(self, status: str, detail: str, latency_ms: float | None = None) -> None:
        self.status = status
        self.detail = detail
        self.latency_ms = latency_ms


def _ms_since(start: float) -> float:
    return round((time.perf_counter() - start) * 1000, 1)


async def check_db() -> DependencyCheck:
    """Database: a ``SELECT 1`` round-trip. Down if it raises."""
    start = time.perf_counter()
    try:
        async with SessionLocal() as session:
            await session.execute(text("SELECT 1"))
    except Exception as e:  # noqa: BLE001
        log.warning("health: db check failed (%s)", type(e).__name__)
        return DependencyCheck("down", f"query failed: {type(e).__name__}", _ms_since(start))
    backend = settings.database_url.split("://", 1)[0]
    return DependencyCheck("ok", f"reachable ({backend})", _ms_since(start))


async def check_yente(http: httpx.AsyncClient) -> DependencyCheck:
    """yente screening API: GET /healthz. Non-200 → degraded, unreachable → down."""
    start = time.perf_counter()
    try:
        resp = await http.get(f"{settings.yente_base_url}/healthz", timeout=_HEALTH_TIMEOUT)
    except Exception as e:  # noqa: BLE001
        log.warning("health: yente check failed (%s)", type(e).__name__)
        return DependencyCheck("down", f"unreachable: {type(e).__name__}", _ms_since(start))
    latency = _ms_since(start)
    if resp.status_code == 200:
        return DependencyCheck("ok", "healthz 200", latency)
    return DependencyCheck("degraded", f"healthz returned {resp.status_code}", latency)


async def check_elasticsearch(http: httpx.AsyncClient) -> DependencyCheck:
    """Elasticsearch (yente's index store): inferred from yente's readiness body.

    The gateway never talks to ES directly (yente owns it); yente's /healthz
    reflects whether the index is usable, so we report ES health *via* yente. A
    yente that is up but reports ``"status": "error"`` means the index is the
    problem → degraded."""
    start = time.perf_counter()
    try:
        resp = await http.get(f"{settings.yente_base_url}/healthz", timeout=_HEALTH_TIMEOUT)
    except Exception as e:  # noqa: BLE001
        return DependencyCheck(
            "down", f"unknown — yente unreachable: {type(e).__name__}", _ms_since(start)
        )
    latency = _ms_since(start)
    if resp.status_code != 200:
        return DependencyCheck("degraded", f"yente healthz {resp.status_code}", latency)
    try:
        body = resp.json()
    except ValueError:
        body = {}
    status_field = str(body.get("status", "")).lower() if isinstance(body, dict) else ""
    if status_field and status_field not in ("ok", "ready", "healthy"):
        return DependencyCheck("degraded", f"index status: {status_field}", latency)
    return DependencyCheck("ok", "index reachable via yente", latency)


def check_storage(storage) -> DependencyCheck:
    """Object storage (MinIO): the lazy client connects on ``available``. Down
    cleanly if the SDK is missing or the endpoint can't be reached — bulk import
    degrades, the rest of the gateway is unaffected (audit: degrade cleanly)."""
    start = time.perf_counter()
    try:
        # A REAL reachability probe (bucket_exists), not just client construction:
        # a constructed client does no network I/O, so the board used to report
        # "ok" while MinIO was actually down (issue #360).
        reachable = storage.reachable()
    except Exception as e:  # noqa: BLE001 — reachable() shouldn't raise; defensive
        return DependencyCheck("down", f"probe error: {type(e).__name__}", _ms_since(start))
    latency = _ms_since(start)
    if reachable:
        return DependencyCheck("ok", f"reachable ({settings.minio_endpoint})", latency)
    return DependencyCheck(
        "down", "unavailable — bulk import + document storage disabled", latency
    )


async def check_keycloak(http: httpx.AsyncClient) -> DependencyCheck:
    """Keycloak / JWKS: fetch the realm signing keys. Only meaningful when
    ``AUTH_ENABLED`` — with auth off (dev/test) there is nothing to check, so it
    reports ``ok`` with a clear "auth disabled" detail rather than a false alarm."""
    if not settings.auth_enabled:
        return DependencyCheck("ok", "auth disabled (AUTH_ENABLED=false)")
    start = time.perf_counter()
    try:
        resp = await http.get(settings.resolved_jwks_url, timeout=_HEALTH_TIMEOUT)
    except Exception as e:  # noqa: BLE001
        log.warning("health: keycloak/jwks check failed (%s)", type(e).__name__)
        return DependencyCheck("down", f"JWKS unreachable: {type(e).__name__}", _ms_since(start))
    latency = _ms_since(start)
    if resp.status_code != 200:
        return DependencyCheck("down", f"JWKS endpoint returned {resp.status_code}", latency)
    try:
        keys = resp.json().get("keys") or []
    except ValueError:
        keys = []
    if not keys:
        return DependencyCheck("degraded", "JWKS reachable but exposes no signing keys", latency)
    return DependencyCheck("ok", f"JWKS reachable ({len(keys)} keys)", latency)


async def check_keycloak_admin(admin) -> DependencyCheck:
    """Keycloak **admin REST path** — the client-credentials service-account token
    that backs admin user management (``/admin/users``) and case assignment
    (``/cases/assignees``, ``/cases/{id}/assign``).

    Orthogonal to :func:`check_keycloak`: that probe fetches the realm JWKS (used
    to *verify* inbound request tokens), which can be perfectly healthy while the
    *admin-token-issuing* path is down — leaving those endpoints returning 502
    "cannot obtain keycloak admin token" behind a green board. JWKS health and
    admin-token health are independent, so this is a distinct dependency row.

    Independent of ``AUTH_ENABLED``: the admin path is gated by its own
    service-account secret, not the request-auth toggle. Unconfigured — the
    dev/test/auth-disabled default — is a normal optional state → ``degraded``
    (informational; admin user management + case assignment are unavailable, the
    rest of the gateway is fine), never a false ``down``. When configured, a
    failed token fetch → ``down``: those endpoints will 502.

    Best-effort: the probe never raises — a failure is itself the signal. The
    ``admin`` argument is the :class:`keycloak_admin.KeycloakAdmin` adapter
    (duck-typed: ``available`` + ``check_admin_token()``), kept as a parameter so
    this module stays free of an import on the adapter."""
    if not admin.available:
        return DependencyCheck(
            "degraded",
            "admin client not configured (KEYCLOAK_ADMIN_CLIENT_SECRET unset) — "
            "user management + case assignment unavailable",
        )
    start = time.perf_counter()
    try:
        await admin.check_admin_token()
    except Exception as e:  # noqa: BLE001 — a failed probe is itself the signal
        log.warning("health: keycloak admin-token check failed (%s)", type(e).__name__)
        return DependencyCheck(
            "down", f"admin token fetch failed: {type(e).__name__}", _ms_since(start)
        )
    return DependencyCheck("ok", "admin token endpoint reachable", _ms_since(start))


def check_assistant() -> DependencyCheck:
    """Assistant LLM provider: **config only** — never calls the model (that would
    cost a request and could hang). Reports whether the provider is configured and
    enabled. Not configured is a normal optional-feature state → ``degraded``
    (informational), not ``down`` (the assistant is not a hard dependency)."""
    if not settings.assistant_enabled:
        return DependencyCheck("degraded", "disabled (ASSISTANT_ENABLED=false)")
    if not settings.openrouter_api_key:
        return DependencyCheck(
            "degraded", "no API key configured (OPENROUTER_API_KEY unset) — chat unavailable"
        )
    # Report the endpoint host only — never the key.
    host = settings.openrouter_base_url.split("://", 1)[-1].split("/", 1)[0]
    return DependencyCheck("ok", f"configured (endpoint {host})")


async def check_migrations() -> DependencyCheck:
    """Schema migrations: the live DB's stamped revision vs the code's head
    (reuses the Alembic drift mechanism). Behind / unknown → degraded, matching
    head → ok. A pure config read + one tiny query; never reindexes or migrates."""
    # Imported here to avoid a circular import (db imports nothing from this
    # module, but keeping the dependency one-way is cleaner).
    from .db import current_revision, head_revision

    head = head_revision()
    if head is None:
        return DependencyCheck("degraded", "could not read migration head from scripts")
    try:
        current = await current_revision()
    except Exception as e:  # noqa: BLE001
        return DependencyCheck("down", f"could not read alembic_version: {type(e).__name__}")
    if current is None:
        return DependencyCheck("degraded", f"database un-stamped; code head is {head}")
    if current != head:
        return DependencyCheck(
            "degraded", f"database at {current}, code expects {head} (run migrations)"
        )
    return DependencyCheck("ok", f"at head ({head})")


# --- middleware -------------------------------------------------------------------


def instrument(app: FastAPI) -> None:
    """Attach the request-ID + access-log + HTTP-metrics middleware."""

    @app.middleware("http")
    async def _observe(request: Request, call_next):
        inbound = request.headers.get("x-request-id", "")
        rid = inbound if _REQUEST_ID_RE.fullmatch(inbound) else uuid.uuid4().hex
        token = request_id_var.set(rid)
        start = time.perf_counter()
        status = 500  # what the client sees if call_next raises
        try:
            response = await call_next(request)
            status = response.status_code
            response.headers["X-Request-ID"] = rid
            return response
        finally:
            duration = time.perf_counter() - start
            # Route *template* (e.g. /cases/{case_id}) keeps label cardinality
            # bounded and ids/PII out of metrics; 404s share one bucket.
            route = getattr(request.scope.get("route"), "path", None) or "unmatched"
            method = request.method
            HTTP_REQUESTS.labels(method, route, str(status)).inc()
            HTTP_DURATION.labels(method, route).observe(duration)
            if request.url.path not in _QUIET_PATHS:
                # Path only — never the query string (PII on /search?q=).
                access_log.info(
                    "%s %s -> %s",
                    method,
                    request.url.path,
                    status,
                    extra={
                        "method": method,
                        "path": request.url.path,
                        "route": route,
                        "status": status,
                        "duration_ms": round(duration * 1000, 2),
                    },
                )
            request_id_var.reset(token)
