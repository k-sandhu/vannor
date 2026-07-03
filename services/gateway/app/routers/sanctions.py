"""Sanctions list explorer (issue #307).

A read-only, analyst-facing view of the **constituent** screening lists — the
OpenSanctions ``default`` collection's members plus the local
``demo_local_blacklist`` — each joining the live yente ``/catalog`` metadata
(title, entity count, last export → recency, source url) with the curated
``app/list_metadata.py`` dictionary (category, description, what-being-on-it-means
for AML, authority). It turns a wall of opaque machine codes (``us_ofac_sdn``,
``eu_fsf``, …) into something an analyst can read and act on.

**Role floor, not admin-only (ADR 0008):** analysts need this for context when a
screening hit cites a list — it is informational, carrying no managed data and no
mutation — so it sits at the ``require_user_role`` floor. The ``ingest``
service account is rejected (it only reaches the feed POSTs). yente unreachable
→ 503 (actionable), never a 500.

Distinct from the admin ``/admin/sanctions/*`` surface (issue #270/#271/#291),
which is the operational sync/refresh/publish console. This is the read-only
explorer of *what the lists are*.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request

from .. import list_metadata, yente_client
from ..auth import require_user_role
from ..schemas import ListInfoOut, ListsResponse

router = APIRouter(prefix="/sanctions", tags=["sanctions"])

# The local managed list is part of the ``all`` screening corpus (AGENTS.md
# invariant #1) but is not a member of the OpenSanctions ``default`` collection —
# so it is surfaced separately. CRITICAL (review P1): it is shown **only** when the
# live catalog proves it is present (a composite member or a standalone catalog
# dataset) — never assumed. The OpenSanctions composites are not themselves "lists"
# an analyst screens *against* individually.
_LOCAL_LIST = "demo_local_blacklist"
_COMPOSITES = ("default", "all")


def _list_info(name: str, catalog: dict[str, dict]) -> ListInfoOut:
    """Join one catalog entry with its curated (or fallback) metadata."""
    cat_meta = catalog.get(name) or {}
    curated = list_metadata.metadata_for(
        name,
        title=cat_meta.get("title"),
        topics=cat_meta.get("topics") or [],
    )
    return ListInfoOut(
        name=name,
        # Prefer the curated title (human-authored) but fall back to the catalog's.
        title=curated["title"] or cat_meta.get("title") or name,
        category=curated["category"],
        entity_count=cat_meta.get("entity_count"),
        last_export=cat_meta.get("last_export"),
        source_url=cat_meta.get("source_url"),
        description=curated["description"],
        meaning=curated["meaning"],
        authority=curated["authority"],
    )


def _expand_members(catalog: dict[str, dict], composite: str, _seen: set[str]) -> list[str]:
    """Recursively flatten a composite collection into its **leaf** member lists.

    Follows ``composed_of`` from the named composite, expanding any nested
    composite (e.g. ``all`` → ``default`` → its members) but dropping the
    composite nodes themselves. Cycle-safe via ``_seen``. Returns only names the
    live catalog actually exposes as members — nothing is invented."""
    if composite in _seen:
        return []
    _seen.add(composite)
    members = list((catalog.get(composite) or {}).get("composed_of") or [])
    out: list[str] = []
    for m in members:
        if m in _COMPOSITES or (catalog.get(m) or {}).get("composed_of"):
            # A nested composite — descend into its members rather than listing it.
            out.extend(_expand_members(catalog, m, _seen))
        else:
            out.append(m)
    return out


def _constituent_names(catalog: dict[str, dict]) -> tuple[list[str], bool]:
    """The catalog-**proven** constituent list names + a coverage-verified flag.

    AML honesty (review P1 / AGENTS.md invariant #1): a list is surfaced **only**
    when the live yente catalog proves it is in the active screening corpus —
    derived from the ``all``/``default`` composite's real ``composed_of`` members
    (recursively flattened) — never synthesized from the curated dictionary. The
    local ``demo_local_blacklist`` is included **only if** the catalog actually
    contains it (as a composite member or a standalone catalog dataset), because
    *unknown is not the same as present*: if the manifest/index drops the local
    list, the explorer must show it as not-covered, not assume it.

    Returns ``(names, coverage_verified)``. ``coverage_verified`` is ``True`` when
    the catalog exposed composite membership (so the set is catalog-proven);
    ``False`` when the catalog was too thin to prove membership (no ``composed_of``
    exposed) — in that degraded state only the lists that *could* be proven
    (e.g. the local blacklist if it stands alone in the catalog) are returned, and
    the caller surfaces an explicit unverified signal rather than a synthesized
    full list."""
    # The active corpus is the `all` composite (= default + local). Prefer it;
    # fall back to `default` if `all` is not exposed. Flatten nested composites.
    members: list[str] = []
    for composite in ("all", "default"):
        if (catalog.get(composite) or {}).get("composed_of"):
            members = _expand_members(catalog, composite, set())
            break

    coverage_verified = bool(members)

    names: list[str] = [m for m in members if m not in _COMPOSITES]

    # The local managed list rides in scope only when the catalog actually proves
    # it: a member of the flattened composite, OR a standalone catalog dataset.
    local_present = _LOCAL_LIST in names or _LOCAL_LIST in catalog

    # De-dupe the proven non-local members preserving order, then append the local
    # list last iff it is catalog-proven. We do NOT inject any curated-only name.
    seen: set[str] = set()
    out: list[str] = []
    for n in names:
        if n != _LOCAL_LIST and n not in seen:
            seen.add(n)
            out.append(n)
    if local_present and _LOCAL_LIST not in seen:
        out.append(_LOCAL_LIST)
    return out, coverage_verified


async def _load_catalog(request: Request) -> dict[str, dict]:
    """Fetch + parse the yente catalog, mapping unreachability to a 503."""
    http = request.app.state.http
    try:
        payload = await yente_client.get_catalog(http)
    except yente_client.YenteUnavailable as e:
        raise HTTPException(
            status_code=503,
            detail=(
                f"sanctions data source (yente) is unreachable — {e}. "
                "Check the yente service / Elasticsearch index and retry."
            ),
        ) from e
    return yente_client.parse_catalog(payload)


@router.get("/lists", response_model=ListsResponse)
async def list_sanctions_lists(
    request: Request,
    user: dict = Depends(require_user_role),
) -> ListsResponse:
    """The constituent screening lists, each joined with curated metadata.

    Only lists the **live catalog proves** are in the active screening corpus are
    returned; ``coverageVerified`` is ``False`` when the catalog was too thin to
    prove membership (review P1). Role floor (analysts/managers/auditors/admins —
    ``ingest`` → 403). yente unreachable → 503."""
    catalog = await _load_catalog(request)
    names, coverage_verified = _constituent_names(catalog)
    lists = [_list_info(name, catalog) for name in names]
    return ListsResponse(lists=lists, total=len(lists), coverage_verified=coverage_verified)


@router.get("/lists/{name}", response_model=ListInfoOut)
async def get_sanctions_list(
    name: str,
    request: Request,
    user: dict = Depends(require_user_role),
) -> ListInfoOut:
    """One list by name (404 when it is neither a catalog-proven constituent,
    a curated list, nor present in the live catalog).

    Detail lookup may describe a *known* list from the curated dictionary even
    when the catalog does not currently prove its active coverage — that is
    informational, not a coverage assertion (only the ``/lists`` collection
    asserts what is in scope, gated by ``coverageVerified``)."""
    catalog = await _load_catalog(request)
    proven, _ = _constituent_names(catalog)
    known = set(proven) | set(list_metadata.LIST_METADATA) | set(catalog)
    # The composites are not individually-screenable "lists".
    if name in _COMPOSITES or name not in known:
        raise HTTPException(status_code=404, detail=f"unknown sanctions list: {name}")
    return _list_info(name, catalog)
