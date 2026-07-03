"""One-shot Metabase provisioner (ADR 0011, issue #120).

Runs as the `metabase-init` compose sidecar (profiles `bi`/`all`) after the
`metabase` and `postgres` healthchecks pass. Idempotently:

  1. waits for GET /api/health to answer 200;
  2. completes first-boot setup (POST /api/setup) with the METABASE_ADMIN_*
     admin user if the instance is untouched, else logs in (POST /api/session);
  3. registers the operational Postgres as a data source (POST /api/database)
     unless one with the same engine/host/dbname is already present;
  4. authors the STARTER_QUESTIONS native SQL questions (POST /api/card) and an
     executive dashboard (POST /api/dashboard + PUT to attach the cards) over
     that datasource — looked up by name first so re-running never duplicates
     (issue #34, ADR 0013).

Stdlib only — this runs in a bare python:3.12-alpine container. Metabase OSS
has no license-clean config-file provisioning (that is a paid feature), so the
documented REST API is the automation surface. Tested against a stub of that
contract in services/gateway/tests/test_metabase_provision.py.

Invariant 4 (AGENTS.md): nothing printed here may contain a password.
"""

from __future__ import annotations

import dataclasses
import json
import os
import sys
import time
import urllib.error
import urllib.request

DATASOURCE_NAME = "AML Operational (Postgres)"
SITE_NAME = "Vannor"

DASHBOARD_NAME = "AML Executive Overview"
DASHBOARD_DESCRIPTION = (
    "Starter executive view over the operational store: screening volume, "
    "open cases, alert typologies and customer risk. Authored by metabase-init "
    "(ADR 0013); edit or add questions freely in Metabase."
)

# Starter native (SQL) questions authored over the operational Postgres.
#
# Timestamps in the operational schema are epoch MILLISECONDS (BigInteger
# ``now_ms``), so dates come from ``to_timestamp(ts / 1000.0)``. Queries are
# read-only SELECTs over the documented tables only (no PII columns like raw
# name + DoB + nationality combined are surfaced; aggregates only). Each entry:
#   name    — the Metabase question title (idempotency key, matched on re-run)
#   display — the Metabase visualization type
#   sql     — the native query (Postgres dialect)
STARTER_QUESTIONS: list[dict] = [
    {
        "name": "Screening volume (last 30 days)",
        "display": "line",
        "sql": (
            "SELECT date_trunc('day', to_timestamp(ts / 1000.0)) AS day, "
            "COUNT(*) AS screenings "
            "FROM screening_runs "
            "WHERE ts >= (extract(epoch FROM now()) - 30 * 86400) * 1000 "
            "GROUP BY 1 ORDER BY 1"
        ),
    },
    {
        "name": "Open cases by status",
        "display": "bar",
        "sql": (
            "SELECT status, COUNT(*) AS cases "
            "FROM cases "
            "WHERE status NOT IN ('cleared', 'confirmed') "
            "GROUP BY status ORDER BY cases DESC"
        ),
    },
    {
        "name": "Alerts by typology and severity",
        "display": "bar",
        "sql": (
            "SELECT typology, severity, COUNT(*) AS alerts "
            "FROM alerts "
            "GROUP BY typology, severity "
            "ORDER BY alerts DESC"
        ),
    },
    {
        "name": "Customer risk distribution",
        "display": "row",
        "sql": (
            "SELECT risk, COUNT(*) AS customers "
            "FROM customers "
            "GROUP BY risk ORDER BY customers DESC"
        ),
    },
]


@dataclasses.dataclass
class Settings:
    metabase_url: str
    admin_email: str
    admin_password: str
    ds_host: str
    ds_port: int
    ds_db: str
    ds_user: str
    ds_password: str
    ds_name: str = DATASOURCE_NAME
    site_name: str = SITE_NAME
    wait_timeout_s: float = 300.0
    poll_interval_s: float = 2.0


def settings_from_env() -> Settings:
    env = os.environ
    return Settings(
        metabase_url=env.get("METABASE_URL", "http://metabase:3000").rstrip("/"),
        admin_email=env.get("METABASE_ADMIN_EMAIL", "admin@vannor.local"),
        admin_password=env["METABASE_ADMIN_PASSWORD"],
        ds_host=env.get("DATASOURCE_HOST", "postgres"),
        ds_port=int(env.get("DATASOURCE_PORT", "5432")),
        ds_db=env.get("DATASOURCE_DB", "aml"),
        ds_user=env.get("DATASOURCE_USER", "aml"),
        ds_password=env["DATASOURCE_PASSWORD"],
        wait_timeout_s=float(env.get("METABASE_WAIT_TIMEOUT_S", "300")),
    )


def log(msg: str) -> None:
    print(f"[metabase-init] {msg}", flush=True)


def _request(method: str, url: str, payload: dict | None = None,
             session: str | None = None) -> dict | list:
    headers = {"Content-Type": "application/json"}
    if session:
        headers["X-Metabase-Session"] = session
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=10) as resp:
        body = resp.read()
    return json.loads(body) if body else {}


def _wait_healthy(s: Settings) -> None:
    deadline = time.monotonic() + s.wait_timeout_s
    while True:
        try:
            _request("GET", f"{s.metabase_url}/api/health")
            log("metabase is healthy")
            return
        except (urllib.error.URLError, OSError):
            if time.monotonic() >= deadline:
                raise TimeoutError(
                    f"metabase at {s.metabase_url} not healthy after "
                    f"{s.wait_timeout_s:.0f}s"
                ) from None
            time.sleep(s.poll_interval_s)


def _ensure_admin(s: Settings) -> tuple[str, str]:
    """Return (session_id, "done"|"skipped") — completing first-boot setup if needed."""
    props = _request("GET", f"{s.metabase_url}/api/session/properties")
    if not props.get("has-user-setup"):
        token = props["setup-token"]
        resp = _request("POST", f"{s.metabase_url}/api/setup", payload={
            "token": token,
            "user": {
                "email": s.admin_email,
                "password": s.admin_password,
                "first_name": "Vannor",
                "last_name": "Admin",
                "site_name": s.site_name,
            },
            "prefs": {"site_name": s.site_name, "allow_tracking": False},
        })
        log(f"first-boot setup complete; admin user is {s.admin_email}")
        return resp["id"], "done"
    session = _request("POST", f"{s.metabase_url}/api/session", payload={
        "username": s.admin_email,
        "password": s.admin_password,
    })
    log("already set up; logged in as the admin user")
    return session["id"], "skipped"


def _find_datasource(databases: list, s: Settings) -> dict | None:
    # Match on connection identity (engine + host + dbname), not the display
    # name — operators may rename the entry in the UI.
    for db in databases:
        details = db.get("details") or {}
        if (db.get("engine") == "postgres"
                and details.get("host") == s.ds_host
                and details.get("dbname") == s.ds_db):
            return db
    return None


def _ensure_datasource(s: Settings, session: str) -> tuple[str, int | None]:
    """Return (status, db_id) — registering the Postgres datasource if absent.

    ``db_id`` is the Metabase database id the starter questions bind to.
    """
    listing = _request("GET", f"{s.metabase_url}/api/database", session=session)
    databases = listing if isinstance(listing, list) else listing.get("data", [])
    existing = _find_datasource(databases, s)
    if existing:
        log(f"datasource already registered (id={existing.get('id')}); leaving it alone")
        return "exists", existing.get("id")
    created = _request("POST", f"{s.metabase_url}/api/database", session=session, payload={
        "engine": "postgres",
        "name": s.ds_name,
        "details": {
            "host": s.ds_host,
            "port": s.ds_port,
            "dbname": s.ds_db,
            "user": s.ds_user,
            "password": s.ds_password,
            "ssl": False,
        },
    })
    log(f"registered datasource '{s.ds_name}' (id={created.get('id')}); "
        "metabase will sync the schema in the background")
    return "created", created.get("id")


def _ensure_questions(s: Settings, session: str, db_id: int) -> tuple[list[dict], int]:
    """Author the STARTER_QUESTIONS as native SQL cards over ``db_id``.

    Idempotent: a card whose name already exists is reused (Metabase has no
    unique-name constraint, so we look up by name first — re-running must not
    duplicate). Returns (all_cards_by_name, created_count).
    """
    listing = _request("GET", f"{s.metabase_url}/api/card", session=session)
    existing = listing if isinstance(listing, list) else listing.get("data", [])
    by_name = {c.get("name"): c for c in existing}
    created = 0
    for q in STARTER_QUESTIONS:
        if q["name"] in by_name:
            continue
        card = _request("POST", f"{s.metabase_url}/api/card", session=session, payload={
            "name": q["name"],
            "display": q["display"],
            "database_id": db_id,
            "dataset_query": {
                "type": "native",
                "database": db_id,
                "native": {"query": q["sql"]},
            },
            "visualization_settings": {},
        })
        by_name[q["name"]] = card
        created += 1
        log(f"authored question '{q['name']}' (id={card.get('id')})")
    return [by_name[q["name"]] for q in STARTER_QUESTIONS], created


def _ensure_dashboard(s: Settings, session: str, cards: list[dict]) -> str:
    """Create the starter dashboard and attach every starter card to it.

    Idempotent: matched by name; if it already exists we leave it alone (an
    operator may have rearranged it). Returns "created" | "exists".
    """
    listing = _request("GET", f"{s.metabase_url}/api/dashboard", session=session)
    existing = listing if isinstance(listing, list) else listing.get("data", [])
    for d in existing:
        if d.get("name") == DASHBOARD_NAME:
            log(f"dashboard '{DASHBOARD_NAME}' already present (id={d.get('id')}); leaving it alone")
            return "exists"
    dash = _request("POST", f"{s.metabase_url}/api/dashboard", session=session, payload={
        "name": DASHBOARD_NAME,
        "description": DASHBOARD_DESCRIPTION,
    })
    dash_id = dash.get("id")
    # Lay the cards out two per row (4 columns wide, 4 rows tall each).
    dashcards = []
    for i, card in enumerate(cards):
        dashcards.append({
            "id": -(i + 1),  # negative ids mark new (not-yet-persisted) dashcards
            "card_id": card.get("id"),
            "row": (i // 2) * 4,
            "col": (i % 2) * 6,
            "size_x": 6,
            "size_y": 4,
        })
    _request("PUT", f"{s.metabase_url}/api/dashboard/{dash_id}", session=session,
             payload={"dashcards": dashcards})
    log(f"created dashboard '{DASHBOARD_NAME}' (id={dash_id}) with {len(dashcards)} cards")
    return "created"


def provision(s: Settings) -> dict:
    _wait_healthy(s)
    session, setup = _ensure_admin(s)
    datasource, db_id = _ensure_datasource(s, session)
    cards, created = _ensure_questions(s, session, db_id)
    dashboards = _ensure_dashboard(s, session, cards)
    return {
        "setup": setup,
        "datasource": datasource,
        "dashboards": dashboards,
        "questions_created": created,
    }


def main() -> int:
    try:
        result = provision(settings_from_env())
    except KeyError as e:
        log(f"missing required environment variable: {e.args[0]}")
        return 1
    except (TimeoutError, urllib.error.URLError, OSError) as e:
        # URLError stringifies without request bodies, so no secrets here.
        log(f"provisioning failed: {e}")
        return 1
    log(
        f"done: setup={result['setup']} datasource={result['datasource']} "
        f"dashboards={result['dashboards']} "
        f"questions_created={result['questions_created']}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
