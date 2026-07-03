"""Thin async client mapping gateway ScreenRequests onto yente's /match API.

yente request shape (POST /match/{dataset}):
    {"queries": {"q1": {"schema": "Person",
                        "properties": {"name": [...], "birthDate": [...]}}}}
yente response shape:
    {"responses": {"q1": {"results": [{"id","caption","schema","score","match",
                                      "datasets","properties": {"topics": [...]}}]}}}
"""

from __future__ import annotations

import time
from datetime import datetime, timezone

import httpx

from . import observability
from .config import settings
from .schemas import ScreenHit, ScreenRequest, ScreenResponse


class YenteUnavailable(RuntimeError):
    """yente could not be reached or returned an error for a metadata call.

    Carries an HTTP status the route can map to a client response (yente
    network failure → 503; an upstream HTTP error → 502)."""

    def __init__(self, message: str, status_code: int = 502) -> None:
        super().__init__(message)
        self.status_code = status_code


def build_match_payload(req: ScreenRequest) -> dict:
    """Translate a ScreenRequest into a yente /match query body."""
    properties: dict[str, list[str]] = {"name": [req.name]}
    if req.birth_date:
        properties["birthDate"] = [req.birth_date]
    if req.nationality:
        properties["nationality"] = [req.nationality]
    # Bank-grade identifiers — FtM property names match the camelCase forms.
    if req.id_number:
        properties["idNumber"] = [req.id_number]
    if req.passport_number:
        properties["passportNumber"] = [req.passport_number]
    if req.registration_number:
        properties["registrationNumber"] = [req.registration_number]
    if req.country:
        properties["country"] = [req.country]
    if req.address:
        properties["address"] = [req.address]
    return {"queries": {"q1": {"schema": req.entity_schema, "properties": properties}}}


def _string_properties(props: dict) -> dict[str, list[str]]:
    """Keep only scalar (string) FtM property values; drop nested-entity props.

    yente properties are dicts of lists; some values are nested entities (dicts)
    for relationships. The UI only renders scalar attributes, so coerce to
    ``dict[str, list[str]]`` and skip anything that isn't a plain string.
    """
    out: dict[str, list[str]] = {}
    for key, values in (props or {}).items():
        if not isinstance(values, list):
            continue
        strings = [v for v in values if isinstance(v, str)]
        if strings:
            out[key] = strings
    return out


def parse_results(payload: dict) -> list[ScreenHit]:
    """Extract scored hits from a yente /match response payload."""
    query_result = payload.get("responses", {}).get("q1", {})
    hits: list[ScreenHit] = []
    for r in query_result.get("results", []) or []:
        properties = _string_properties(r.get("properties") or {})
        topics = properties.get("topics") or []
        hits.append(
            ScreenHit(
                id=r.get("id", ""),
                caption=r.get("caption"),
                schema=r.get("schema"),
                score=float(r.get("score") or 0.0),
                match=bool(r.get("match", False)),
                datasets=r.get("datasets") or [],
                topics=topics,
                properties=properties,
            )
        )
    return hits


async def screen(req: ScreenRequest, client: httpx.AsyncClient) -> ScreenResponse:
    """Proxy a screening request to yente and return ranked hits.

    Every call is measured (latency + outcome) into the screening metrics —
    this is the one place all screening paths (ad-hoc, feed, onboarding gate)
    converge (ADR 0010).

    Dataset floor (issue #149 / G1, AGENTS.md invariant #1 — screening
    completeness): normal screening always runs against the *configured*
    ``settings.yente_dataset`` (= ``all`` = OpenSanctions default + the local
    blacklist). A caller-supplied ``req.dataset`` is **ignored** here — honouring
    a narrower value (e.g. ``"default"``) would silently drop the local blacklist
    and produce a sanctions false-negative by construction. The ``dataset`` field
    survives on ``ScreenRequest`` only as forward room; any genuinely-narrower or
    diagnostic screen must be a separate, explicit, admin-only path — never this
    shared one.
    """
    dataset = settings.yente_dataset
    url = f"{settings.yente_base_url}/match/{dataset}"
    start = time.perf_counter()
    outcome = "ok"
    try:
        resp = await client.post(url, json=build_match_payload(req), params={"limit": req.limit})
        resp.raise_for_status()
        # Parse inside the try so a 200 with a non-JSON body (a misconfigured proxy,
        # captive gateway, or LB error page) is treated as a yente transport failure
        # — re-raised as an httpx error every caller already maps to 502 / the
        # interdiction fail-closed path — instead of escaping as a raw ValueError
        # that becomes a 500 (issue #359, F4). Mirrors get_catalog's defensiveness.
        payload = resp.json()
    except httpx.HTTPStatusError:
        outcome = "http_error"
        raise
    except httpx.RequestError:
        outcome = "network_error"
        raise
    except ValueError as e:  # json.JSONDecodeError is a ValueError subclass
        outcome = "bad_response"
        raise httpx.RequestError(
            "yente returned a non-JSON response body", request=resp.request
        ) from e
    finally:
        observability.observe_screening(outcome, time.perf_counter() - start)
    hits = parse_results(payload)
    return ScreenResponse(dataset=dataset, query=req, total=len(hits), hits=hits)


# --- catalog / dataset metadata (issue #270) ---------------------------------
# yente exposes dataset metadata at GET /catalog; the response shape drifts
# between versions, so every field is read defensively (missing → None).

# Count and date keys vary across yente / OpenSanctions catalog versions; try
# each in order and fall back to None. (5.3.0 reports `entity_count`; older
# builds use `thing_count` / `things`.)
_COUNT_KEYS = ("entity_count", "thing_count", "things", "target_count")
_EXPORT_KEYS = ("last_export", "updated_at", "version")


def _coerce_count(value: object) -> int | None:
    """Read an entity count that may be an int, a numeric string, or a dict of
    schema→count (older `things` breakdown)."""
    if isinstance(value, bool):  # bool is an int subclass — reject it explicitly
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value)
    if isinstance(value, dict):
        total = 0
        seen = False
        for v in value.values():
            if isinstance(v, int) and not isinstance(v, bool):
                total += v
                seen = True
        return total if seen else None
    return None


def _dataset_count(ds: dict) -> int | None:
    for key in _COUNT_KEYS:
        if key in ds:
            count = _coerce_count(ds.get(key))
            if count is not None:
                return count
    return None


def _to_epoch_ms(value: object) -> int | None:
    """Parse a yente date (ISO-8601 string, ``YYYYMMDD`` version, or epoch
    seconds/ms) into epoch milliseconds. Unrecognized → None."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        # Heuristic: treat large values as already-ms, smaller as seconds.
        ms = int(value)
        return ms if ms > 10**12 else ms * 1000
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    # ISO-8601 (optionally with a trailing Z).
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except ValueError:
        pass
    # Compact yente dataset version, e.g. "20240612" or "20240612-abc".
    digits = text[:8]
    if len(digits) == 8 and digits.isdigit():
        try:
            dt = datetime(
                int(digits[:4]), int(digits[4:6]), int(digits[6:8]), tzinfo=timezone.utc
            )
            return int(dt.timestamp() * 1000)
        except ValueError:
            return None
    return None


def _dataset_last_export(ds: dict) -> int | None:
    for key in _EXPORT_KEYS:
        if key in ds:
            ms = _to_epoch_ms(ds.get(key))
            if ms is not None:
                return ms
    return None


def _composed_of(ds: dict) -> list[str]:
    """Member dataset names of a composite collection (e.g. `all`)."""
    members = ds.get("datasets") or ds.get("children") or []
    return [str(m) for m in members if isinstance(m, (str, int))]


def _topics(ds: dict) -> list[str]:
    """FtM topic codes a dataset carries (e.g. ``sanction``, ``role.pep``).

    Used to infer a list's category when no curated metadata exists (issue #307).
    Defensive: yente may omit it or report it under ``topics``/``categories``."""
    topics = ds.get("topics") or ds.get("categories") or []
    if not isinstance(topics, list):
        return []
    return [str(t) for t in topics if isinstance(t, (str, int))]


def parse_catalog(payload: dict) -> dict[str, dict]:
    """Index a /catalog payload by dataset name → normalized metadata.

    Returns a mapping ``{name: {name, title, summary, entity_count, last_export,
    source_url, composed_of, topics}}`` so callers can pluck the datasets they
    care about. Tolerant of yente version drift (defensive reads, missing →
    None)."""
    out: dict[str, dict] = {}
    for ds in payload.get("datasets") or []:
        if not isinstance(ds, dict):
            continue
        name = ds.get("name")
        if not name:
            continue
        summary = ds.get("summary")
        out[str(name)] = {
            "name": str(name),
            "title": ds.get("title") or str(name),
            "summary": summary if isinstance(summary, str) and summary.strip() else None,
            "entity_count": _dataset_count(ds),
            "last_export": _dataset_last_export(ds),
            "source_url": ds.get("url") or None,
            "composed_of": _composed_of(ds),
            "topics": _topics(ds),
        }
    return out


async def get_catalog(client: httpx.AsyncClient) -> dict:
    """Fetch yente's data catalog (GET /catalog).

    Returns the raw JSON payload (the route normalizes it via ``parse_catalog``).
    Network failure → ``YenteUnavailable(503)``; an upstream HTTP error or a
    non-JSON body → ``YenteUnavailable(502)`` — mirrors ``screen()``'s contract
    of never letting a raw yente failure surface as a 500."""
    url = f"{settings.yente_base_url}/catalog"
    try:
        resp = await client.get(url, timeout=10.0)
        resp.raise_for_status()
    except httpx.HTTPStatusError as e:
        raise YenteUnavailable(
            f"yente returned {e.response.status_code} for /catalog", status_code=502
        ) from e
    except httpx.RequestError as e:
        raise YenteUnavailable(
            f"cannot reach yente at {settings.yente_base_url}: {e}", status_code=503
        ) from e
    try:
        return resp.json()
    except ValueError as e:
        raise YenteUnavailable("yente /catalog returned a non-JSON body", status_code=502) from e


async def get_index_status(client: httpx.AsyncClient) -> str:
    """Probe yente readiness via GET /healthz. Returns 'ok' | 'degraded' |
    'unavailable' (never raises — the status endpoint degrades gracefully)."""
    try:
        resp = await client.get(f"{settings.yente_base_url}/healthz", timeout=10.0)
    except httpx.RequestError:
        return "unavailable"
    return "ok" if resp.status_code == 200 else "degraded"
