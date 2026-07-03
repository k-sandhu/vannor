"""Seed entries for the managed local watchlist.

Mirrors ``infra/yente/local_blacklist.json`` (the static dataset yente indexes)
so a fresh gateway DB starts with the managed list aligned to what screening
sees. M2 will unify these into a single gateway-served feed; until then the two
are kept in sync by hand (see ADR 0005).

Each item is the normalized shape used by the repository's create path (NOT the
raw FtM JSON). Topics/aliases are plain lists.
"""

from __future__ import annotations

WATCHLIST_SEED: list[dict] = [
    {
        "id": "demo-bl-001",
        "schema": "Person",
        "name": "Demo Watchlist Person",
        "aliases": ["Demo Watchlist Alias"],
        "birth_date": "1975-04-12",
        "nationality": "us",
        "topics": ["sanction"],
        "notes": "FAKE DEMO ENTITY — locally added to demo blacklist for testing.",
    },
    {
        "id": "demo-bl-002",
        "schema": "Person",
        "name": "Demo Watchlist Person Two",
        "aliases": [],
        "birth_date": "1982",
        "nationality": "us",
        "topics": ["sanction"],
        "notes": "FAKE DEMO ENTITY — locally added to demo blacklist for testing.",
    },
    {
        "id": "demo-bl-003",
        "schema": "Person",
        "name": "Demo Watchlist Person Three",
        "aliases": ["Demo Watchlist Alias Three"],
        "birth_date": "1968-09-30",
        "nationality": "us",
        "topics": ["sanction"],
        "notes": "FAKE DEMO ENTITY — locally added to demo blacklist for testing.",
    },
]
