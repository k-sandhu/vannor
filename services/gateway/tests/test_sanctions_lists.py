"""Sanctions list explorer + curated list-metadata dictionary (issue #307).

``GET /sanctions/lists`` joins the yente ``/catalog`` metadata (title, entity
count, last export, source url) with the curated ``app/list_metadata.py``
dictionary (category, description, meaning, authority). yente is mocked via
``httpx.MockTransport`` (no network). Covers:

* the joined shape — a known list (us_ofac_sdn) gets its curated category/meaning;
  an unknown list gets a category fallback (never a bare code);
* the role floor — analysts reach it (it is context, not admin-only); ``ingest``
  → 403; missing token → 401;
* yente unreachable → 503 (actionable);
* the single-list lookup + 404;
* **coverage is catalog-PROVEN, never synthesized (review P1):** the `all`/`default`
  composite membership is flattened and verified; a thin catalog returns the
  explicit `coverageVerified == False` degraded signal (not the curated wall); an
  absent `demo_local_blacklist` is never presented as covered;
* the curated dictionary is internally consistent (the pure module is unit-tested
  directly).
"""

from __future__ import annotations

import httpx

from app import list_metadata
from app.main import app

# A yente /catalog payload whose `default` composite lists its members, each a
# real list with its own metadata + topics. `eu_unknown_list` is deliberately
# NOT in the curated dictionary — it exercises the category fallback. `default`
# carries `topics` so an analyst-facing list inherits a sensible category even
# when not curated.
SAMPLE_CATALOG = {
    "yente_version": "5.3.0",
    "datasets": [
        {
            "name": "default",
            "title": "OpenSanctions Default",
            "entity_count": 4_900_000,
            "datasets": ["us_ofac_sdn", "eu_fsf", "interpol_red", "eu_unknown_list"],
        },
        {
            "name": "us_ofac_sdn",
            "title": "OFAC SDN List",
            "entity_count": 12_000,
            "last_export": "2026-06-18T03:00:00Z",
            "url": "https://sanctionssearch.ofac.treas.gov/",
            "topics": ["sanction"],
        },
        {
            "name": "eu_fsf",
            "title": "EU Financial Sanctions Files",
            "entity_count": 3_000,
            "last_export": "2026-06-17T03:00:00Z",
            "url": "https://www.sanctionsmap.eu/",
            "topics": ["sanction"],
        },
        {
            "name": "interpol_red",
            "title": "Interpol Red Notices",
            "entity_count": 6_000,
            "last_export": "2026-06-16T03:00:00Z",
            "topics": ["wanted"],
        },
        {
            "name": "eu_unknown_list",
            "title": "Some New EU PEP List",
            "entity_count": 500,
            "topics": ["role.pep"],
        },
        {
            "name": "demo_local_blacklist",
            "title": "Demo Local Blacklist (DEMO — fake entities)",
            "entity_count": 7,
        },
    ],
}


def _yente_handler(*, catalog=SAMPLE_CATALOG, catalog_status=200):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/catalog":
            if catalog_status != 200:
                return httpx.Response(catalog_status, json={"error": "boom"})
            return httpx.Response(200, json=catalog)
        if request.url.path == "/healthz":
            return httpx.Response(200, json={"status": "ok"})
        return httpx.Response(404)

    return handler


def _mock_yente(handler) -> None:
    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


# --- pure dictionary: internal consistency -----------------------------------


def test_dictionary_entries_are_complete_and_valid():
    """Every curated entry has all required fields + a valid category."""
    required = {"category", "title", "description", "meaning", "authority"}
    for name, meta in list_metadata.LIST_METADATA.items():
        assert required <= set(meta), f"{name} missing fields"
        for field in required:
            assert isinstance(meta[field], str) and meta[field].strip(), f"{name}.{field} empty"
        assert meta["category"] in list_metadata.LIST_CATEGORIES, name


def test_known_major_lists_are_curated():
    """The major lists the issue calls out are all hand-authored, not fallbacks."""
    for name in (
        "us_ofac_sdn",
        "us_ofac_cons",
        "un_sc_sanctions",
        "eu_fsf",
        "gb_hmt_sanctions",
        "interpol_red",
        "demo_local_blacklist",
    ):
        assert name in list_metadata.LIST_METADATA, name


def test_infer_category_from_topics_and_name():
    assert list_metadata.infer_category("anything", ["role.pep"]) == "pep"
    assert list_metadata.infer_category("anything", ["sanction"]) == "sanctions"
    assert list_metadata.infer_category("xx_ofac_special", None) == "sanctions"
    assert list_metadata.infer_category("zz_random_list", None) == "other"


def test_fallback_metadata_is_complete():
    meta = list_metadata.fallback_metadata("zz_brand_new", title="Brand New", topics=["role.pep"])
    assert meta["category"] == "pep"
    assert meta["title"] == "Brand New"
    assert meta["meaning"].strip()
    assert meta["authority"].strip()


def test_metadata_for_prefers_curated_then_falls_back():
    assert list_metadata.metadata_for("us_ofac_sdn")["title"].startswith("OFAC")
    fb = list_metadata.metadata_for("zz_unknown", title="ZZ", topics=["sanction"])
    assert fb["category"] == "sanctions"


# --- route: joined shape -----------------------------------------------------


def test_lists_returns_constituent_lists_joined(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    _mock_yente(_yente_handler())
    res = client.get("/sanctions/lists")
    assert res.status_code == 200
    body = res.json()
    names = {row["name"] for row in body["lists"]}
    # The default composite's members + the local list — not the composites.
    assert "us_ofac_sdn" in names
    assert "eu_fsf" in names
    assert "demo_local_blacklist" in names
    assert "default" not in names  # the composite itself is not a "list"
    assert "all" not in names
    assert body["total"] == len(body["lists"])
    # The catalog exposed `default`'s membership → coverage is catalog-proven.
    assert body["coverageVerified"] is True


def test_known_list_carries_curated_category_and_meaning(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    _mock_yente(_yente_handler())
    body = client.get("/sanctions/lists").json()
    ofac = next(r for r in body["lists"] if r["name"] == "us_ofac_sdn")
    assert ofac["category"] == "sanctions"
    assert "freeze" in ofac["meaning"].lower() or "blocked" in ofac["meaning"].lower()
    assert ofac["authority"]
    # Live half joined from yente.
    assert ofac["entityCount"] == 12_000
    assert ofac["lastExport"] == 1_781_751_600_000
    assert ofac["sourceUrl"].startswith("https://")


def test_unknown_list_gets_category_fallback(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    _mock_yente(_yente_handler())
    body = client.get("/sanctions/lists").json()
    unknown = next(r for r in body["lists"] if r["name"] == "eu_unknown_list")
    # Topic-inferred category, generic meaning — never a bare code with no context.
    assert unknown["category"] == "pep"
    assert unknown["meaning"].strip()
    assert unknown["description"].strip()
    assert unknown["category"] in list_metadata.LIST_CATEGORIES


def test_single_list_lookup_and_404(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    _mock_yente(_yente_handler())
    one = client.get("/sanctions/lists/us_ofac_sdn")
    assert one.status_code == 200
    assert one.json()["name"] == "us_ofac_sdn"
    assert one.json()["category"] == "sanctions"

    missing = client.get("/sanctions/lists/not_a_real_list")
    assert missing.status_code == 404


# --- route: role floor (analysts allowed; ingest 403; auth required) ---------


def test_lists_requires_auth(client):
    assert client.get("/sanctions/lists").status_code == 401


def test_lists_open_to_known_business_roles(client, auth_as):
    _mock_yente(_yente_handler())
    for username, roles in (
        ("analyst1", ("analyst_l1",)),
        ("manager1", ("manager_l2",)),
        ("auditor1", ("auditor",)),
        ("admin1", ("admin",)),
    ):
        auth_as(username, roles)
        assert client.get("/sanctions/lists").status_code == 200, username


def test_lists_rejects_ingest_service_account(client, auth_as):
    auth_as("feed", ("ingest",))
    _mock_yente(_yente_handler())
    assert client.get("/sanctions/lists").status_code == 403
    assert client.get("/sanctions/lists/us_ofac_sdn").status_code == 403


# --- route: yente unreachable → 503 ------------------------------------------


def test_lists_503_when_yente_unreachable(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    _mock_yente(handler)
    res = client.get("/sanctions/lists")
    assert res.status_code == 503
    assert "unreachable" in res.json()["detail"].lower()


def test_lists_503_when_catalog_http_errors(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    _mock_yente(_yente_handler(catalog_status=500))
    assert client.get("/sanctions/lists").status_code == 503


# --- route: coverage is catalog-PROVEN, never synthesized (review P1) ---------


def test_all_composite_membership_is_flattened_and_verified(client, auth_as):
    """When the catalog exposes the `all` composite (= default + local), the route
    flattens it: the `default` members AND the local blacklist are surfaced from
    the live composition (not the dictionary), and coverage is verified."""
    auth_as("analyst1", ("analyst_l1",))
    catalog = {
        "datasets": [
            {"name": "all", "title": "All", "datasets": ["default", "demo_local_blacklist"]},
            {"name": "default", "title": "Default", "datasets": ["us_ofac_sdn", "eu_fsf"]},
            {"name": "us_ofac_sdn", "title": "OFAC SDN", "topics": ["sanction"]},
            {"name": "eu_fsf", "title": "EU FSF", "topics": ["sanction"]},
            {"name": "demo_local_blacklist", "title": "Demo Local Blacklist"},
        ]
    }
    _mock_yente(_yente_handler(catalog=catalog))
    body = client.get("/sanctions/lists").json()
    names = {r["name"] for r in body["lists"]}
    assert names == {"us_ofac_sdn", "eu_fsf", "demo_local_blacklist"}
    assert "default" not in names and "all" not in names  # composites flattened out
    assert body["coverageVerified"] is True


def test_thin_catalog_returns_unverified_not_synthesized(client, auth_as):
    """If yente's `default` omits its members (version drift / thin catalog), the
    route MUST NOT synthesize coverage from the curated dictionary. It returns the
    explicit degraded signal (`coverageVerified == False`) and only the lists it
    can actually prove (here the local blacklist, present as a standalone catalog
    dataset) — never the full curated wall presented as if in scope."""
    auth_as("analyst1", ("analyst_l1",))
    skinny = {
        "datasets": [
            {"name": "default", "title": "OpenSanctions Default"},  # no `datasets` members
            {"name": "demo_local_blacklist", "title": "Demo Local Blacklist"},
        ]
    }
    _mock_yente(_yente_handler(catalog=skinny))
    body = client.get("/sanctions/lists").json()
    names = {r["name"] for r in body["lists"]}
    # Degraded: membership could not be proven from the composite.
    assert body["coverageVerified"] is False
    # The local list IS present in the catalog as a standalone dataset → proven.
    assert names == {"demo_local_blacklist"}
    # And it did NOT synthesize the curated dictionary (OFAC/UN/EU/UK/...).
    assert "us_ofac_sdn" not in names
    assert "eu_fsf" not in names
    assert "un_sc_sanctions" not in names


def test_absent_local_blacklist_is_not_presented_as_covered(client, auth_as):
    """NEGATIVE (the core AML risk): if `demo_local_blacklist` is absent from both
    the `default` membership AND the catalog, the API must NOT present it as part
    of the active corpus. `unknown != present` — a dropped local list surfaces as
    not-covered, never assumed."""
    auth_as("analyst1", ("analyst_l1",))
    catalog = {
        "datasets": [
            {"name": "default", "title": "Default", "datasets": ["us_ofac_sdn", "eu_fsf"]},
            {"name": "us_ofac_sdn", "title": "OFAC SDN", "topics": ["sanction"]},
            {"name": "eu_fsf", "title": "EU FSF", "topics": ["sanction"]},
            # NOTE: demo_local_blacklist is intentionally NOT in the catalog.
        ]
    }
    _mock_yente(_yente_handler(catalog=catalog))
    body = client.get("/sanctions/lists").json()
    names = {r["name"] for r in body["lists"]}
    assert "demo_local_blacklist" not in names  # never synthesized into scope
    assert names == {"us_ofac_sdn", "eu_fsf"}
    # The composite WAS exposed, so the proven set is verified — the local list is
    # simply (truthfully) absent, not unverifiable.
    assert body["coverageVerified"] is True


def test_empty_catalog_returns_unverified_and_empty(client, auth_as):
    """When nothing can be proven (no composite membership, no standalone local
    list), the route returns an empty, explicitly-unverified set — it never
    back-fills the curated dictionary to look populated."""
    auth_as("analyst1", ("analyst_l1",))
    _mock_yente(_yente_handler(catalog={"datasets": []}))
    body = client.get("/sanctions/lists").json()
    assert body["coverageVerified"] is False
    assert body["lists"] == []
    assert body["total"] == 0
