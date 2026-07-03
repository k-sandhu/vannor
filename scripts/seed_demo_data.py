"""Seed the running stack with demo data over the gateway REST API.

Populates every aspect the analyst console shows so the full UI can be
exercised: screening history (listed + clean subjects, ad-hoc + batch),
customers across the onboarding gate (auto-active, pending, rejected),
transactions that trip each monitoring typology (structuring / velocity /
high-risk country) plus benign ones, the alert inbox (open / escalated /
dismissed), cases across the whole state machine (open / in_review /
escalated / confirmed / cleared, with notes), and managed watchlist entries.

Run it with the stack up (gateway + Keycloak + yente):

    uv run --project services/gateway python scripts/seed_demo_data.py

Re-runnable: transaction refs and watchlist ids are stable (duplicates are
skipped server-side), customers are skipped if a same-name record exists, and
case opening is idempotent per matched entity. Screening runs DO accumulate —
each run appends to history (that is what history is for).

All subjects, customers and transactions below are ENTIRELY FICTIONAL, generated
solely to exercise the console. Any resemblance to real persons or entities is
coincidental — nothing here is a real sanctions/AML determination.

Override the gateway URL with GATEWAY_URL (or GATEWAY_PORT); the default matches
the shipped .env.example (GATEWAY_PORT=8080).
"""

from __future__ import annotations

import os
import sys
import time

import httpx

# Default to the shipped .env.example port (8080). GATEWAY_URL wins if set; else
# compose the localhost URL from GATEWAY_PORT so a fresh clone works out of the box.
GATEWAY = os.environ.get(
    "GATEWAY_URL", f"http://localhost:{os.environ.get('GATEWAY_PORT', '8080')}"
)
KEYCLOAK = os.environ.get("KEYCLOAK_URL", "http://localhost:8081")
REALM = os.environ.get("KEYCLOAK_REALM", "aml-demo")
CLIENT_ID = os.environ.get("KEYCLOAK_CLIENT", "analyst-ui")
PASSWORD = os.environ.get("DEMO_PASSWORD", "demo1234")

NOW_MS = int(time.time() * 1000)
HOUR_MS = 3600 * 1000

# Subjects expected to hit the lists (OpenSanctions default + the local
# blacklist) and subjects expected to come back clear.
LISTED_SUBJECTS = [
    {"name": "Vladimir Putin", "birth_date": "1952-10-07", "nationality": "ru"},
    {"name": "Demo Watchlist Person", "birth_date": "1975", "nationality": "us"},  # local list
    {"name": "Kim Jong Un", "nationality": "kp"},
    {"name": "Bashar al-Assad", "nationality": "sy"},
    {"name": "Sergei Lavrov", "nationality": "ru"},
    {"name": "Aleksandr Lukashenko", "nationality": "by"},
    {"name": "Min Aung Hlaing", "nationality": "mm"},
    {"name": "Ali Khamenei", "nationality": "ir"},
]
CLEAN_SUBJECTS = [
    {"name": "Maria Garcia", "nationality": "es"},
    {"name": "John Smith", "nationality": "us"},
    {"name": "Demo Customer Two", "nationality": "us"},
    {"name": "Chen Wei", "nationality": "cn"},
    {"name": "Aisha Mohammed Noor", "nationality": "ae"},
    {"name": "David Miller", "nationality": "gb"},
    {"name": "Yusuf Karim Haddad", "nationality": "jo"},
    {"name": "Elena Petrova", "nationality": "bg"},
]
# Arabic-script query — exercises same-script matching through yente.
ARABIC_SUBJECTS = [
    {"name": "فلاديمير بوتين"},  # Vladimir Putin
]


def log(msg: str) -> None:
    print(msg, flush=True)


def get_token(client: httpx.Client, username: str) -> str:
    r = client.post(
        f"{KEYCLOAK}/realms/{REALM}/protocol/openid-connect/token",
        data={
            "grant_type": "password",
            "client_id": CLIENT_ID,
            "username": username,
            "password": PASSWORD,
            "scope": "openid",
        },
    )
    r.raise_for_status()
    return r.json()["access_token"]


class Api:
    def __init__(self, client: httpx.Client, token: str):
        self.client = client
        self.headers = {"Authorization": f"Bearer {token}"}

    def call(self, method: str, path: str, json=None, ok=(200, 201), tolerate=()):
        r = self.client.request(method, f"{GATEWAY}{path}", json=json, headers=self.headers)
        if r.status_code in tolerate:
            return None
        if r.status_code not in ok:
            raise RuntimeError(f"{method} {path} -> {r.status_code}: {r.text[:300]}")
        return r.json() if r.content else None

    def get(self, path: str):
        return self.call("GET", path)

    def post(self, path: str, json=None, **kw):
        return self.call("POST", path, json=json, **kw)

    def patch(self, path: str, json=None, **kw):
        return self.call("PATCH", path, json=json, **kw)


def seed_screens(analyst: Api) -> dict[str, list[dict]]:
    """Run ad-hoc + batch screens; return hits per listed subject for cases."""
    hits_by_name: dict[str, list[dict]] = {}
    for subj in LISTED_SUBJECTS + CLEAN_SUBJECTS + ARABIC_SUBJECTS:
        body = {**subj, "limit": 5, "source": "adhoc"}
        res = analyst.post("/screen", json=body)
        hits_by_name[subj["name"]] = res["hits"]
        log(f"  screened {subj['name']!r}: {res['total']} hit(s)")
    # A small "batch" run so the History source filter has both values.
    for subj in [LISTED_SUBJECTS[4], CLEAN_SUBJECTS[1], CLEAN_SUBJECTS[5]]:
        analyst.post("/screen", json={**subj, "limit": 5, "source": "batch"})
    log("  + 3 batch-source screens")
    return hits_by_name


def seed_watchlist(manager: Api) -> None:
    entries = [
        {
            "id": "demo-wl-001",
            "schema": "Person",
            "name": "Hamid Reza Qasemi",
            "aliases": ["Hamid Qasemi", "H. R. Ghasemi"],
            "birthDate": "1968-03-12",
            "nationality": "ir",
            "topics": ["sanction"],
            "notes": "Demo entry - procurement network facilitator.",
        },
        {
            "id": "demo-wl-002",
            "schema": "Company",
            "name": "Al-Noor Trading FZE",
            "aliases": ["Example General Trading"],
            "nationality": "ae",
            "topics": ["sanction"],
            "notes": "Demo entry - front company, dual-use goods.",
        },
        {
            "id": "demo-wl-003",
            "schema": "Person",
            "name": "Walid Nasser Abu Khalil",
            "aliases": ["Walid N. Khalil"],
            "birthDate": "1980",
            "nationality": "sy",
            "topics": ["crime"],
            "notes": "Demo entry - hawala operator, court order 2025/441.",
        },
        {
            "id": "demo-wl-004",
            "schema": "Person",
            "name": "Tatiana Volkova",
            "aliases": [],
            "birthDate": "1979-07-30",
            "nationality": "ru",
            "topics": ["sanction", "pep"],
            "notes": "Demo entry - PEP relative, asset-freeze annex.",
        },
        {
            "id": "demo-wl-005",
            "schema": "Company",
            "name": "Eastern Route Logistics LLC",
            "aliases": ["ERL"],
            "nationality": "ae",
            "topics": ["sanction"],
            "notes": "Demo entry - to be deactivated (kept for the audit trail).",
        },
    ]
    created = 0
    for e in entries:
        if manager.post("/watchlist", json=e, tolerate=(409,)) is not None:
            created += 1
    # Exercise edit + deactivate so the change audit has entries.
    manager.patch(
        "/watchlist/demo-wl-001",
        json={"notes": "Demo entry - procurement network facilitator (reviewed 2026-06)."},
        tolerate=(404,),
    )
    manager.post("/watchlist/demo-wl-005/deactivate", json={}, tolerate=(404, 409))
    log(f"  watchlist: {created} new entr(ies), 1 edited, 1 deactivated")


def seed_customers(analyst: Api, manager: Api) -> dict[str, dict]:
    """Onboard a mix of clean and listed customers; manager decides some."""
    spec = [
        # (payload, decision) — decision None leaves the gate outcome as-is.
        ({"name": "Maria Garcia", "schema": "Person", "nationality": "es", "branch": "Capital Central", "birthDate": "1988-04-02"}, None),
        ({"name": "Sample Customer One", "schema": "Person", "nationality": "us", "branch": "Harbor Branch", "birthDate": "1990-11-19"}, None),
        ({"name": "Omar Khalil al-Sayyid", "schema": "Person", "nationality": "jo", "branch": "Amman Gateway", "birthDate": "1983-06-25"}, None),
        ({"name": "Chen Wei", "schema": "Person", "nationality": "cn", "branch": "Capital Central", "birthDate": "1979-01-14"}, None),
        ({"name": "Sample Foods LLC", "schema": "Company", "nationality": "us", "branch": "Capital Central"}, None),
        ({"name": "Sample Logistics", "schema": "Company", "nationality": "us", "branch": "Harbor Branch"}, None),
        # Listed subjects — the gate should park these as pending.
        ({"name": "Vladimir Putin", "schema": "Person", "nationality": "ru", "branch": "Capital Central", "birthDate": "1952-10-07"}, ("reject", "Confirmed sanctions match - onboarding declined.")),
        ({"name": "Viktor Yanukovych", "schema": "Person", "nationality": "ua", "branch": "Amman Gateway", "birthDate": "1950-07-09"}, ("activate", "Documented false positive - customer is a different individual (ID verified in branch).")),
        ({"name": "Demo Watchlist Person", "schema": "Person", "nationality": "us", "branch": "Capital Central", "birthDate": "1975"}, None),  # stays pending
        ({"name": "Rosoboronexport", "schema": "Company", "nationality": "ru", "branch": "Capital Central"}, None),  # stays pending
    ]
    existing = {c["name"]: c for c in analyst.get("/customers")}
    by_name: dict[str, dict] = {}
    for payload, decision in spec:
        cust = existing.get(payload["name"])
        if cust is None:
            cust = analyst.post("/customers", json=payload)
            log(f"  onboarded {cust['name']!r} -> {cust['status']} (risk {cust['risk']})")
        if decision and cust["status"] == "pending":
            action, note = decision
            cust = manager.post(f"/customers/{cust['id']}/decision", json={"decision": action, "note": note})
            log(f"    manager {action}d {cust['name']!r}")
        by_name[cust["name"]] = cust

    seed_kyc(analyst, by_name)
    return by_name


# KYC / EDD review state per customer (issue #269): gives the Workbench
# suitability header (W3) real readiness variety — a review-overdue customer,
# a source-of-wealth-missing customer, and a fully-verified one.
DAY_MS = 24 * HOUR_MS
KYC_SPEC = {
    # Fully verified, review fresh and the next one comfortably in the future.
    "Maria Garcia": {
        "kycReviewTs": NOW_MS - 30 * DAY_MS,
        "nextReviewTs": NOW_MS + 335 * DAY_MS,
        "sofStatus": "verified",
        "sowStatus": "verified",
        "occupation": "Architect",
        "businessActivity": "Architecture practice",
        "expectedMonthlyTurnover": 18000,
        "expectedCurrencies": ["USD", "EUR"],
        "note": "Annual KYC review completed; SoF/SoW verified.",
    },
    # Review is OVERDUE — next_review_ts in the past → "review overdue" in W3.
    "Chen Wei": {
        "kycReviewTs": NOW_MS - 400 * DAY_MS,
        "nextReviewTs": NOW_MS - 35 * DAY_MS,
        "sofStatus": "provided",
        "sowStatus": "provided",
        "occupation": "Import/export trader",
        "businessActivity": "Cross-border trade",
        "expectedMonthlyTurnover": 42000,
        "expectedCurrencies": ["USD", "CNY"],
        "note": "Periodic review now overdue; flag for re-verification.",
    },
    # EDD incomplete — source-of-wealth MISSING → "SoW missing" blocker in W3.
    "Omar Khalil al-Sayyid": {
        "kycReviewTs": NOW_MS - 90 * DAY_MS,
        "nextReviewTs": NOW_MS + 90 * DAY_MS,
        "sofStatus": "provided",
        "sowStatus": "missing",
        "occupation": "Property developer",
        "businessActivity": "Real estate development",
        "expectedMonthlyTurnover": 75000,
        "expectedCurrencies": ["USD", "JOD"],
        "note": "EDD in progress; awaiting source-of-wealth evidence.",
    },
}


def seed_kyc(analyst: Api, customers: dict[str, dict]) -> None:
    """Stamp KYC/EDD fields on a few customers via PATCH /customers/{id}/kyc."""
    for name, fields in KYC_SPEC.items():
        cust = customers.get(name)
        if cust is None:
            continue
        updated = analyst.patch(f"/customers/{cust['id']}/kyc", json=fields)
        if updated is not None:
            customers[name] = updated
            log(f"    KYC set on {name!r} (SoW {fields['sowStatus']})")


def seed_transactions(analyst: Api, customers: dict[str, dict]) -> None:
    def ref_of(name: str) -> str | None:
        c = customers.get(name)
        return c["ref"] if c else None

    txns: list[dict] = []

    # Structuring: 4 cash credits just under the 10k reporting threshold, 24h window.
    maria = ref_of("Maria Garcia")
    for i, (amount, hours_ago) in enumerate([(9500, 9), (9700, 7), (9300, 4), (9800, 1)]):
        txns.append({
            "ref": f"DEMO-STRUCT-{i+1}",
            "customerId": maria,
            "ts": NOW_MS - hours_ago * HOUR_MS,
            "amount": amount,
            "currency": "USD",
            "direction": "credit",
            "channel": "cash",
            "counterpartyName": "Cash deposit",
            "description": "Branch cash deposit",
        })

    # Velocity: 6 transfers summing well over 50k inside the window.
    sample_customer = ref_of("Sample Customer One")
    for i, hours_ago in enumerate([11, 9, 7, 5, 3, 1]):
        txns.append({
            "ref": f"DEMO-VELOC-{i+1}",
            "customerId": sample_customer,
            "ts": NOW_MS - hours_ago * HOUR_MS,
            "amount": 9800 + i * 350,
            "currency": "USD",
            "direction": "credit",
            "channel": "transfer",
            "counterpartyName": f"Gulf Remit {i+1}",
            "counterpartyCountry": "AE",
            "description": "Inbound remittance",
        })

    # High-risk cross-border: wires touching flagged jurisdictions.
    omar = ref_of("Omar Khalil al-Sayyid")
    txns.append({
        "ref": "DEMO-HRC-1",
        "customerId": omar,
        "ts": NOW_MS - 2 * HOUR_MS,
        "amount": 25000,
        "currency": "USD",
        "direction": "credit",
        "channel": "wire",
        "counterpartyName": "Pars Exchange",
        "counterpartyCountry": "IR",
        "description": "Trade settlement",
    })
    txns.append({
        "ref": "DEMO-HRC-2",
        "customerId": omar,
        "ts": NOW_MS - 1 * HOUR_MS,
        "amount": 12000,
        "currency": "USD",
        "direction": "debit",
        "channel": "wire",
        "counterpartyName": "Example Trading House",
        "counterpartyCountry": "SY",
        "description": "Supplier payment",
    })

    # Shared-counterparty network (issue #315, ADR 0016): three customers funnel
    # money through one shell counterparty — accounts that never transact with
    # each other but are LINKED through the shared party. Trips a
    # `shared_counterparty_network` alert and shows as a high-risk network on the
    # Network analysis screen (the proposal's "surface hidden links").
    for i, name in enumerate(["Chen Wei", "Sample Foods LLC", "Sample Logistics"]):
        txns.append({
            "ref": f"DEMO-NET-{i+1}",
            "customerId": ref_of(name),
            "ts": NOW_MS - (i + 1) * HOUR_MS,
            "amount": 4800 + i * 175,
            "currency": "USD",
            "direction": "debit",
            "channel": "transfer",
            "counterpartyName": "Nexus Holdings Ltd",
            "counterpartyCountry": "AE",
            "description": "Consultancy fee",
        })

    # Benign activity so the per-customer ledgers look real (no alerts).
    benign = [
        ("Chen Wei", "card", 84.5, "GB", "Grocery purchase"),
        ("Chen Wei", "atm", 200, None, "ATM withdrawal"),
        ("Sample Foods LLC", "transfer", 4300, "TR", "Produce import invoice 2291"),
        ("Sample Foods LLC", "transfer", 5150, "JO", "Packaging supplier"),
        ("Sample Logistics", "wire", 7800, "AE", "Freight settlement"),
        ("Sample Logistics", "card", 96, None, "Fuel card"),
        ("Viktor Yanukovych", "transfer", 1500, "DE", "Pension transfer"),
    ]
    for i, (name, channel, amount, country, desc) in enumerate(benign):
        txns.append({
            "ref": f"DEMO-OK-{i+1}",
            "customerId": ref_of(name),
            "ts": NOW_MS - (i + 2) * HOUR_MS,
            "amount": amount,
            "currency": "USD",
            "direction": "debit" if channel in ("card", "atm") else "credit",
            "channel": channel,
            "counterpartyName": desc,
            "counterpartyCountry": country,
            "description": desc,
        })

    res = analyst.post("/transactions", json=[t for t in txns if t["customerId"]])
    log(
        f"  transactions: {res['stored']} stored, {res['duplicates']} duplicate(s), "
        f"{res['alertsCreated']} monitoring alert(s) raised "
        f"({res.get('networkAlerts', 0)} shared-counterparty network)"
    )


def seed_alert_dispositions(analyst: Api, manager: Api) -> None:
    alerts = analyst.get("/alerts") or []
    open_monitoring = [a for a in alerts if a["status"] == "new" and a["source"] == "monitoring"]
    structuring = next((a for a in open_monitoring if a["typology"] == "structuring"), None)
    velocity = next((a for a in open_monitoring if a["typology"] == "velocity"), None)
    if structuring:
        case = analyst.post(f"/alerts/{structuring['id']}/escalate")
        analyst.post(f"/cases/{case['id']}/notes", json={"text": "Cash deposits structured under the 10k threshold across one day. Requesting source-of-funds documents."})
        log(f"  escalated structuring alert {structuring['ref']} -> case {case['ref']}")
    if velocity:
        manager.post(f"/alerts/{velocity['id']}/dismiss", json={"reason": "Salary remittance pattern documented by employer letter on file - velocity explained."})
        log(f"  dismissed velocity alert {velocity['ref']} (manager)")


def seed_cases(analyst: Api, manager: Api, hits_by_name: dict[str, list[dict]]) -> None:
    def open_case(subject: dict) -> dict | None:
        hits = hits_by_name.get(subject["name"]) or []
        if not hits:
            log(f"  no hits for {subject['name']!r}; skipping its case")
            return None
        hit = hits[0]
        return analyst.post("/cases", json={
            "entityId": hit["id"],
            "entityCaption": hit.get("caption") or hit["id"],
            "entitySchema": hit.get("schema"),
            "score": hit["score"],
            "datasets": hit.get("datasets") or [],
            "topics": hit.get("topics") or [],
            "subjectQuery": {**subject, "limit": 5, "source": "adhoc"},
        })

    def transition(case: dict, statuses: list[str], api_for_last: Api) -> None:
        for i, status in enumerate(statuses):
            api = api_for_last if i == len(statuses) - 1 else analyst
            api.post(f"/cases/{case['id']}/status", json={"status": status}, tolerate=(409,))

    # open -> in_review (+ note)
    kim = open_case(LISTED_SUBJECTS[2])
    if kim:
        transition(kim, ["in_review"], analyst)
        analyst.post(f"/cases/{kim['id']}/notes", json={"text": "Reviewing DPRK leadership list entry against onboarding attempt."})
    # open -> in_review -> escalated
    listed_case = open_case(LISTED_SUBJECTS[3])
    if listed_case:
        transition(listed_case, ["in_review", "escalated"], analyst)
        analyst.post(f"/cases/{listed_case['id']}/notes", json={"text": "Multiple list entries - escalating to L2."})
    # open -> in_review -> confirmed (manager)
    ahmad = open_case(LISTED_SUBJECTS[1])
    if ahmad:
        transition(ahmad, ["in_review", "confirmed"], manager)
        manager.post(f"/cases/{ahmad['id']}/notes", json={"text": "Local blacklist entry verified against national ID - confirmed match."})
    # open -> in_review -> cleared (manager)
    lavrov = open_case(LISTED_SUBJECTS[4])
    if lavrov:
        transition(lavrov, ["in_review", "cleared"], manager)
        manager.post(f"/cases/{lavrov['id']}/notes", json={"text": "Subject is a namesake born 1991, DOB mismatch - false positive."})
    # left open, untouched
    open_case(LISTED_SUBJECTS[6])
    log("  cases: opened 5 from screening hits across the full state machine")


def summary(analyst: Api) -> None:
    analytics = analyst.get("/analytics/summary")
    counts = {
        "history": len(analyst.get("/history")),
        "cases": len(analyst.get("/cases")),
        "alerts": len(analyst.get("/alerts")),
        "customers": len(analyst.get("/customers")),
        "transactions": len(analyst.get("/transactions")),
        "watchlist": len(analyst.get("/watchlist")),
    }
    log("\n== seeded system state ==")
    for k, v in counts.items():
        log(f"  {k:12} {v}")
    log(f"  analytics    screens={analytics['screens']} openCases={analytics['openCases']} highRisk={analytics['highRisk']}")


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    with httpx.Client(timeout=60.0) as client:
        analyst = Api(client, get_token(client, "analyst1"))
        manager = Api(client, get_token(client, "manager1"))

        log("1/6 screening runs (ad-hoc + batch, listed + clean + Arabic-script)")
        hits = seed_screens(analyst)
        log("2/6 watchlist entries (manager)")
        seed_watchlist(manager)
        log("3/6 customers through the onboarding gate")
        customers = seed_customers(analyst, manager)
        log("4/6 transactions (structuring / velocity / high-risk / benign)")
        seed_transactions(analyst, customers)
        log("5/6 alert dispositions (escalate + manager dismiss)")
        seed_alert_dispositions(analyst, manager)
        log("6/6 cases across the state machine")
        seed_cases(analyst, manager, hits)
        summary(analyst)
    return 0


if __name__ == "__main__":
    sys.exit(main())
