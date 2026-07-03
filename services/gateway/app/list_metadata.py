"""Curated list-metadata dictionary for sanctions/PEP/adverse-media datasets (issue #307).

The yente ``/catalog`` gives operational metadata (title, entity count, last
export, source url) but says nothing an analyst can act on: it does not tell you
what a list *is*, who maintains it, what **category** it belongs to (sanctions vs
PEP vs adverse-media vs wanted vs regulatory), or — the part that matters for AML
diligence — what a subject **being on it** actually implies. A bare machine name
like ``us_ofac_sdn`` or ``eu_fsf`` is opaque to the people who have to act on a hit.

This module is the curated, human-authored half of that picture: a static
dictionary keyed by yente dataset name → curated metadata, joined at the route
with the live yente catalog. It is a **pure module** — no DB, no IO, no network —
so it can be unit-tested directly and imported anywhere.

Categories (``LIST_CATEGORIES``):

* ``sanctions``     — asset-freeze / transaction-prohibition lists (OFAC, UN, EU, UK).
* ``pep``           — politically-exposed-person lists (enhanced due diligence).
* ``adverse_media`` — negative-news / open-source-intelligence flags.
* ``wanted``        — law-enforcement wanted notices (Interpol, FBI).
* ``regulatory``    — debarment / regulatory-enforcement / disqualification lists.
* ``other``         — anything that does not fit the above.

For an unknown dataset (OpenSanctions has hundreds, and the set drifts), the
route falls back to :func:`fallback_metadata`, which infers a category from the
yente ``topics`` and the dataset name and returns a generic, honest meaning for
that category — so an analyst always sees *something* actionable, never a bare
code.
"""

from __future__ import annotations

from typing import Literal, TypedDict

Category = Literal["sanctions", "pep", "adverse_media", "wanted", "regulatory", "other"]

# The closed set of categories. The UI tones key off these exact strings.
LIST_CATEGORIES: tuple[Category, ...] = (
    "sanctions",
    "pep",
    "adverse_media",
    "wanted",
    "regulatory",
    "other",
)


class ListMeta(TypedDict):
    """Curated metadata for one screening list.

    ``meaning`` is the load-bearing field: what a subject **being on this list**
    implies for AML diligence (escalate / EDD / reputational review), not what
    the list contains. Every entry — curated or fallback — carries all five keys.
    """

    category: Category
    title: str
    description: str
    meaning: str
    authority: str


# --- generic, category-level meanings (used by both curated entries & fallback) ---
# What inclusion on a list of each category implies for AML diligence. Curated
# entries usually refine these, but the fallback returns them verbatim so an
# unknown list still says something honest and actionable.
_CATEGORY_MEANING: dict[Category, str] = {
    "sanctions": (
        "A match indicates the subject may be a sanctioned party. Sanctions "
        "carry an asset freeze and a prohibition on dealing — funds and "
        "transactions must be held, the match adjudicated, and a true positive "
        "escalated and reported to the competent authority. Do not proceed on a "
        "potential sanctions hit without disposition."
    ),
    "pep": (
        "A match indicates the subject may be a politically exposed person (PEP) "
        "or a close associate. PEP status is not itself adverse, but it mandates "
        "enhanced due diligence: senior-management approval, establishing source "
        "of wealth and funds, and ongoing enhanced monitoring of the relationship."
    ),
    "adverse_media": (
        "A match indicates negative news or open-source intelligence linking the "
        "subject to financial crime, corruption, or other risk. Treat it as a "
        "reputational and risk-rating input requiring review and corroboration — "
        "it is an investigative lead, not a confirmed sanction."
    ),
    "wanted": (
        "A match indicates the subject may be the target of a law-enforcement "
        "wanted notice or arrest request. Review the notice, corroborate the "
        "identity, and escalate — a confirmed match is a serious financial-crime "
        "and reputational concern."
    ),
    "regulatory": (
        "A match indicates the subject may appear on a regulatory enforcement, "
        "debarment, or disqualification list. Factor it into the risk rating and "
        "the decision to onboard or continue the relationship; review the "
        "underlying regulatory action."
    ),
    "other": (
        "A match indicates the subject appears on a screened reference list. "
        "Review the list's source and the nature of the entry to determine the "
        "AML relevance before proceeding."
    ),
}


def category_meaning(category: Category) -> str:
    """The generic AML-diligence meaning for a category (fallback default)."""
    return _CATEGORY_MEANING.get(category, _CATEGORY_MEANING["other"])


# --- curated dictionary: major lists -----------------------------------------
# Keyed by the yente/OpenSanctions dataset name. Content is concise and accurate
# for the lists an analyst at this pilot will actually encounter. The ``meaning``
# is what being ON the list implies for AML — the question a hit must answer.
LIST_METADATA: dict[str, ListMeta] = {
    # --- OFAC (US Treasury) ---------------------------------------------------
    "us_ofac_sdn": {
        "category": "sanctions",
        "title": "OFAC Specially Designated Nationals (SDN) List",
        "description": (
            "The US Treasury Office of Foreign Assets Control list of Specially "
            "Designated Nationals and Blocked Persons — individuals, entities, "
            "vessels and aircraft owned, controlled by, or acting for sanctioned "
            "targets and regimes."
        ),
        "meaning": (
            "A true match is a blocked person: all property and interests within "
            "US jurisdiction are frozen and US persons are generally prohibited "
            "from dealing with them. Hold the transaction, adjudicate the match, "
            "and escalate/report a confirmed hit — the 50% Rule extends the block "
            "to entities they own."
        ),
        "authority": "US Department of the Treasury — Office of Foreign Assets Control (OFAC)",
    },
    "us_ofac_cons": {
        "category": "sanctions",
        "title": "OFAC Consolidated (Non-SDN) Sanctions List",
        "description": (
            "OFAC's consolidated non-SDN lists (e.g. Sectoral Sanctions "
            "Identifications, Foreign Sanctions Evaders, Non-SDN Menu-Based "
            "Sanctions). Targets face narrower, programme-specific restrictions "
            "rather than a full asset block."
        ),
        "meaning": (
            "A match means programme-specific prohibitions apply (e.g. certain "
            "debt/equity dealings) rather than a full block. Identify which "
            "non-SDN programme applies, confirm the permitted scope, and escalate "
            "before transacting."
        ),
        "authority": "US Department of the Treasury — Office of Foreign Assets Control (OFAC)",
    },
    # --- United Nations -------------------------------------------------------
    "un_sc_sanctions": {
        "category": "sanctions",
        "title": "UN Security Council Consolidated Sanctions List",
        "description": (
            "The consolidated list of individuals and entities subject to "
            "measures imposed by the UN Security Council and its sanctions "
            "committees — binding on all UN member states."
        ),
        "meaning": (
            "A true match obliges an asset freeze and dealing prohibition under "
            "the relevant Security Council resolution, implemented in local law. "
            "Freeze, adjudicate, and report — UN listings are the global baseline "
            "every member state must enforce."
        ),
        "authority": "United Nations Security Council",
    },
    # --- European Union -------------------------------------------------------
    "eu_fsf": {
        "category": "sanctions",
        "title": "EU Financial Sanctions Files (Consolidated List)",
        "description": (
            "The EU consolidated list of persons, groups and entities subject to "
            "EU financial sanctions (the Financial Sanctions Files), covering "
            "asset freezes adopted under the Common Foreign and Security Policy."
        ),
        "meaning": (
            "A true match means EU asset-freeze and no-funds-made-available "
            "measures apply. Hold the funds, adjudicate the match, and escalate — "
            "the prohibition extends to entities owned or controlled by a listed "
            "party."
        ),
        "authority": "European Union (Council of the EU / European Commission)",
    },
    "eu_sanctions_map": {
        "category": "sanctions",
        "title": "EU Sanctions Map Listings",
        "description": (
            "Designations drawn from the EU Sanctions Map, the official overview "
            "of EU restrictive measures by sanctions regime."
        ),
        "meaning": (
            "A match indicates an EU restrictive measure may apply. Identify the "
            "regime, confirm the specific restriction (freeze, sectoral, travel), "
            "and escalate before dealing."
        ),
        "authority": "European Union (European External Action Service)",
    },
    # --- United Kingdom -------------------------------------------------------
    "gb_hmt_sanctions": {
        "category": "sanctions",
        "title": "UK HMT / OFSI Consolidated Sanctions List",
        "description": (
            "The UK consolidated list of financial sanctions targets maintained "
            "by HM Treasury's Office of Financial Sanctions Implementation "
            "(OFSI) under the Sanctions and Anti-Money Laundering Act."
        ),
        "meaning": (
            "A true match means UK asset-freeze measures apply: freeze funds and "
            "economic resources, make none available to or for the listed person, "
            "and report to OFSI. Adjudicate and escalate a confirmed hit."
        ),
        "authority": "UK HM Treasury — Office of Financial Sanctions Implementation (OFSI)",
    },
    "gb_fcdo_sanctions": {
        "category": "sanctions",
        "title": "UK FCDO Sanctions Designations",
        "description": (
            "Sanctions designations published by the UK Foreign, Commonwealth & "
            "Development Office under the UK autonomous sanctions regimes."
        ),
        "meaning": (
            "A match indicates a UK sanctions designation. Cross-check against the "
            "OFSI consolidated list, freeze where a financial measure applies, and "
            "escalate."
        ),
        "authority": "UK Foreign, Commonwealth & Development Office (FCDO)",
    },
    # --- Interpol / law enforcement ------------------------------------------
    "interpol_red": {
        "category": "wanted",
        "title": "Interpol Red Notices",
        "description": (
            "Interpol Red Notices — international requests to locate and "
            "provisionally arrest a person pending extradition, published at the "
            "request of a member country's authorities."
        ),
        "meaning": (
            "A match means the subject may be wanted by a national authority via "
            "Interpol. A Red Notice is not a conviction, but a corroborated match "
            "is a serious financial-crime and reputational risk — review the "
            "notice, verify identity, and escalate for a relationship decision."
        ),
        "authority": "Interpol (on behalf of a requesting member country)",
    },
    # --- Politically exposed persons -----------------------------------------
    "everypolitician": {
        "category": "pep",
        "title": "EveryPolitician PEP Data",
        "description": (
            "Politically exposed persons compiled from the EveryPolitician "
            "project — legislators and office-holders across many countries."
        ),
        "meaning": category_meaning("pep"),
        "authority": "OpenSanctions (aggregated from EveryPolitician)",
    },
    "wd_peps": {
        "category": "pep",
        "title": "Wikidata Politically Exposed Persons",
        "description": (
            "Politically exposed persons derived from Wikidata — holders of "
            "public office, senior officials, and their known associates and "
            "family, assembled by OpenSanctions."
        ),
        "meaning": category_meaning("pep"),
        "authority": "OpenSanctions (derived from Wikidata)",
    },
    "ru_rupep": {
        "category": "pep",
        "title": "RuPEP Politically Exposed Persons (RU/BY)",
        "description": (
            "Politically exposed persons and their associates from Russia and "
            "Belarus, compiled by the RuPEP project."
        ),
        "meaning": category_meaning("pep"),
        "authority": "RuPEP",
    },
    # --- Adverse media / open-source ------------------------------------------
    "ext_cypress_accounts": {
        "category": "adverse_media",
        "title": "Adverse Media — Open-Source Intelligence",
        "description": (
            "Subjects flagged through adverse-media and open-source-intelligence "
            "screening for links to financial crime, corruption, or sanctions "
            "evasion."
        ),
        "meaning": category_meaning("adverse_media"),
        "authority": "OpenSanctions (open-source intelligence aggregation)",
    },
    "opensanctions_poi": {
        "category": "adverse_media",
        "title": "OpenSanctions Persons of Interest",
        "description": (
            "Persons and entities of interest aggregated by OpenSanctions from "
            "open sources for elevated financial-crime risk, short of a formal "
            "sanctions designation."
        ),
        "meaning": category_meaning("adverse_media"),
        "authority": "OpenSanctions",
    },
    # --- Regulatory / debarment ----------------------------------------------
    "us_sam_exclusions": {
        "category": "regulatory",
        "title": "US SAM Excluded Parties (Debarment)",
        "description": (
            "Parties excluded from US federal procurement and non-procurement "
            "programmes, from the System for Award Management (SAM) exclusions "
            "record."
        ),
        "meaning": (
            "A match indicates the subject is barred from US federal contracting "
            "or assistance. It is a regulatory-integrity and reputational signal "
            "— factor it into the risk rating and review the underlying "
            "exclusion."
        ),
        "authority": "US General Services Administration (SAM.gov)",
    },
    "worldbank_debarment": {
        "category": "regulatory",
        "title": "World Bank Listing of Ineligible Firms & Individuals",
        "description": (
            "Firms and individuals debarred or otherwise sanctioned by the World "
            "Bank Group for fraud or corruption in Bank-financed projects."
        ),
        "meaning": (
            "A match indicates a World Bank debarment for integrity violations "
            "(fraud, corruption, collusion). Treat it as a strong adverse "
            "integrity signal in the risk rating and onboarding decision."
        ),
        "authority": "World Bank Group",
    },
    # --- Local demo list (always in scope, AGENTS.md invariant #1) ------------
    "demo_local_blacklist": {
        "category": "sanctions",
        "title": "Demo Local Blacklist (DEMO — fake entities)",
        "description": (
            "The platform's locally-managed custom watchlist (Module B). In this "
            "pilot it holds fake demo entities; in production it carries the "
            "institution's own internally-designated parties. Always in screening "
            "scope alongside the OpenSanctions data."
        ),
        "meaning": (
            "A match means the subject is on the institution's own watchlist — an "
            "internal designation that must be treated like a sanctions hit: hold, "
            "adjudicate, and escalate per the reason the entry was added. This "
            "local list is never silently dropped from screening."
        ),
        "authority": "This institution (locally managed watchlist)",
    },
}


# --- name-based category inference for fallback -------------------------------
# Substrings that strongly imply a category in a dataset name. Checked in order;
# the first hit wins. Used only when the curated dict and the yente topics do not
# resolve a category.
_NAME_CATEGORY_HINTS: tuple[tuple[tuple[str, ...], Category], ...] = (
    (("ofac", "sdn", "sanction", "fsf", "ofsi", "hmt", "fcdo", "seco", "dfat"), "sanctions"),
    (("pep", "politician", "rupep", "interest_persons"), "pep"),
    (("interpol", "wanted", "fbi", "most_wanted", "red_notice"), "wanted"),
    (("debar", "exclusion", "sam_", "ineligible", "disqualif", "enforce", "regulat"), "regulatory"),
    (("adverse", "media", "poi", "crime", "leak"), "adverse_media"),
)

# yente FtM ``topics`` that map onto a category (the most reliable signal yente
# itself provides). Checked before the name hints.
_TOPIC_CATEGORY: dict[str, Category] = {
    "sanction": "sanctions",
    "sanction.linked": "sanctions",
    "role.pep": "pep",
    "role.rca": "pep",  # relatives & close associates of PEPs
    "poi": "adverse_media",
    "crime": "adverse_media",
    "crime.fraud": "adverse_media",
    "crime.financial": "adverse_media",
    "wanted": "wanted",
    "debarment": "regulatory",
    "reg.action": "regulatory",
    "reg.warn": "regulatory",
}


def infer_category(name: str, topics: list[str] | None = None) -> Category:
    """Infer a category for an unknown dataset from its yente topics, then name.

    Topics are the most reliable signal yente provides per dataset; the dataset
    name is the fallback. Resolves to ``"other"`` when nothing matches — never
    raises, so a brand-new OpenSanctions list still gets a sensible bucket.
    """
    for topic in topics or []:
        mapped = _TOPIC_CATEGORY.get(str(topic).strip().lower())
        if mapped:
            return mapped
    lowered = (name or "").lower()
    for needles, category in _NAME_CATEGORY_HINTS:
        if any(n in lowered for n in needles):
            return category
    return "other"


def fallback_metadata(
    name: str,
    *,
    title: str | None = None,
    topics: list[str] | None = None,
) -> ListMeta:
    """Build generic metadata for a dataset not in the curated dictionary.

    Infers a category (from topics, then the name), and returns a generic but
    honest description + the category's standard AML-diligence meaning. The
    ``title`` from the yente catalog is used when available, else the raw name —
    so the result is always a complete :class:`ListMeta`.
    """
    category = infer_category(name, topics)
    display_title = (title or "").strip() or name
    description = (
        f"{display_title} — a screening reference list categorised as "
        f"{category.replace('_', ' ')}. Detailed curated guidance is not yet "
        "authored for this list; review the source for specifics."
    )
    return {
        "category": category,
        "title": display_title,
        "description": description,
        "meaning": category_meaning(category),
        "authority": "OpenSanctions (aggregated source)",
    }


def metadata_for(
    name: str,
    *,
    title: str | None = None,
    topics: list[str] | None = None,
) -> ListMeta:
    """Curated metadata for ``name`` if known, else a category-based fallback.

    The single entry point the route uses: a known list returns its hand-authored
    entry; an unknown one gets :func:`fallback_metadata`. Always returns a complete
    :class:`ListMeta` with a valid category — never ``None``, never raises.
    """
    curated = LIST_METADATA.get(name)
    if curated is not None:
        return curated
    return fallback_metadata(name, title=title, topics=topics)
