"""Unit tests for scripts/metabase_provision.py (ADR 0011, issue #120).

The provisioning sidecar is repo-level infra (it runs in a python:3.12-alpine
one-shot container, not in the gateway), but this suite is the only Python
test harness wired into the fast gate, so its tests live here. The script is
stdlib-only; these tests stub Metabase's REST contract (the v0.51 endpoints
the script uses: /api/health, /api/session/properties, /api/setup,
/api/session, /api/database) with an in-process HTTP server, so the real
urllib code paths are exercised.
"""

from __future__ import annotations

import importlib.util
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPT = REPO_ROOT / "scripts" / "metabase_provision.py"

spec = importlib.util.spec_from_file_location("metabase_provision", SCRIPT)
mp = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mp  # dataclasses resolves annotations via sys.modules
spec.loader.exec_module(mp)

ADMIN_EMAIL = "admin@vannor.local"
ADMIN_PASSWORD = "S3tup-secret-pw!"
DS_PASSWORD = "ds-s3cret-pw"
SETUP_TOKEN = "tok-fresh-123"


class FakeMetabase:
    """Minimal stateful stub of the Metabase endpoints the script touches."""

    def __init__(self, *, setup_done: bool = False, databases: list | None = None,
                 healthy: bool = True, cards: list | None = None,
                 dashboards: list | None = None):
        self.setup_done = setup_done
        self.databases = list(databases or [])
        self.healthy = healthy
        self.admin: dict | None = (
            {"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD} if setup_done else None
        )
        # Cards (native questions) and dashboards the BI step authors.
        self.cards = list(cards or [])
        self.dashboards = list(dashboards or [])
        self.calls = {"setup": 0, "session": 0, "database_post": 0,
                      "card_post": 0, "dashboard_post": 0, "dashboard_put": 0}

        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # keep pytest output clean
                pass

            def _send(self, code: int, payload: dict | list | None = None):
                body = json.dumps(payload or {}).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _body(self) -> dict:
                n = int(self.headers.get("Content-Length", 0))
                return json.loads(self.rfile.read(n) or b"{}")

            def _authed(self) -> bool:
                return bool(self.headers.get("X-Metabase-Session"))

            def do_GET(self):
                if self.path == "/api/health":
                    if fake.healthy:
                        self._send(200, {"status": "ok"})
                    else:
                        self._send(503, {"status": "initializing"})
                elif self.path == "/api/session/properties":
                    props = {"has-user-setup": fake.setup_done}
                    if not fake.setup_done:
                        props["setup-token"] = SETUP_TOKEN
                    self._send(200, props)
                elif self.path == "/api/database":
                    if not self._authed():
                        return self._send(401, {"message": "unauthenticated"})
                    self._send(200, {"data": fake.databases, "total": len(fake.databases)})
                elif self.path == "/api/card":
                    if not self._authed():
                        return self._send(401, {"message": "unauthenticated"})
                    self._send(200, fake.cards)
                elif self.path == "/api/dashboard":
                    if not self._authed():
                        return self._send(401, {"message": "unauthenticated"})
                    self._send(200, fake.dashboards)
                else:
                    self._send(404, {"message": f"no GET {self.path}"})

            def do_POST(self):
                if self.path == "/api/setup":
                    fake.calls["setup"] += 1
                    body = self._body()
                    if fake.setup_done or body.get("token") != SETUP_TOKEN:
                        return self._send(403, {"message": "bad setup token"})
                    user = body.get("user", {})
                    fake.admin = {"email": user.get("email"),
                                  "password": user.get("password")}
                    fake.setup_done = True
                    self._send(200, {"id": "sess-from-setup"})
                elif self.path == "/api/session":
                    fake.calls["session"] += 1
                    body = self._body()
                    ok = (fake.admin is not None
                          and body.get("username") == fake.admin["email"]
                          and body.get("password") == fake.admin["password"])
                    if ok:
                        self._send(200, {"id": "sess-from-login"})
                    else:
                        self._send(401, {"message": "bad credentials"})
                elif self.path == "/api/database":
                    fake.calls["database_post"] += 1
                    if not self._authed():
                        return self._send(401, {"message": "unauthenticated"})
                    body = self._body()
                    body["id"] = len(fake.databases) + 1
                    fake.databases.append(body)
                    self._send(200, body)
                elif self.path == "/api/card":
                    fake.calls["card_post"] += 1
                    if not self._authed():
                        return self._send(401, {"message": "unauthenticated"})
                    body = self._body()
                    body["id"] = len(fake.cards) + 1
                    fake.cards.append(body)
                    self._send(200, body)
                elif self.path == "/api/dashboard":
                    fake.calls["dashboard_post"] += 1
                    if not self._authed():
                        return self._send(401, {"message": "unauthenticated"})
                    body = self._body()
                    body["id"] = len(fake.dashboards) + 1
                    body.setdefault("dashcards", [])
                    fake.dashboards.append(body)
                    self._send(200, body)
                else:
                    self._send(404, {"message": f"no POST {self.path}"})

            def do_PUT(self):
                # v0.51 attaches cards to a dashboard via PUT /api/dashboard/{id}
                # with a `dashcards` array (the legacy POST .../cards is gone).
                if self.path.startswith("/api/dashboard/"):
                    fake.calls["dashboard_put"] += 1
                    if not self._authed():
                        return self._send(401, {"message": "unauthenticated"})
                    dash_id = int(self.path.rsplit("/", 1)[-1])
                    body = self._body()
                    for d in fake.dashboards:
                        if d.get("id") == dash_id:
                            d.update(body)
                            return self._send(200, d)
                    self._send(404, {"message": f"no dashboard {dash_id}"})
                else:
                    self._send(404, {"message": f"no PUT {self.path}"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        host, port = self.server.server_address
        return f"http://{host}:{port}"

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def fake_factory():
    fakes: list[FakeMetabase] = []

    def make(**kwargs) -> FakeMetabase:
        f = FakeMetabase(**kwargs)
        fakes.append(f)
        return f

    yield make
    for f in fakes:
        f.stop()


def settings_for(fake: FakeMetabase, **overrides) -> "mp.Settings":
    base = dict(
        metabase_url=fake.url,
        admin_email=ADMIN_EMAIL,
        admin_password=ADMIN_PASSWORD,
        ds_host="postgres",
        ds_port=5432,
        ds_db="aml",
        ds_user="aml",
        ds_password=DS_PASSWORD,
        wait_timeout_s=5.0,
        poll_interval_s=0.05,
    )
    base.update(overrides)
    return mp.Settings(**base)


EXISTING_DS = {
    "id": 7,
    "engine": "postgres",
    "name": "renamed by a human",
    "details": {"host": "postgres", "port": 5432, "dbname": "aml", "user": "aml"},
}


def seed_bi_artifacts(fake: FakeMetabase, *, ds_id: int) -> None:
    """Pre-populate the stub with every starter question + the dashboard, as if
    a previous provisioning run had already authored them (for idempotency)."""
    for i, q in enumerate(mp.STARTER_QUESTIONS, start=1):
        fake.cards.append({
            "id": i,
            "name": q["name"],
            "display": q["display"],
            "database_id": ds_id,
        })
    fake.dashboards.append({
        "id": 1,
        "name": mp.DASHBOARD_NAME,
        "description": mp.DASHBOARD_DESCRIPTION,
        "dashcards": [{"card_id": c["id"]} for c in fake.cards],
    })


def test_fresh_instance_sets_up_admin_and_datasource(fake_factory):
    fake = fake_factory(setup_done=False)
    result = mp.provision(settings_for(fake))

    assert fake.setup_done is True
    assert fake.admin == {"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD}
    assert len(fake.databases) == 1
    db = fake.databases[0]
    assert db["engine"] == "postgres"
    details = db["details"]
    assert details["host"] == "postgres"
    assert details["port"] == 5432
    assert details["dbname"] == "aml"
    assert details["user"] == "aml"
    assert details["password"] == DS_PASSWORD
    assert result["setup"] == "done"
    assert result["datasource"] == "created"
    # The BI step authors the starter questions + dashboard on a fresh instance.
    assert result["dashboards"] == "created"
    assert result["questions_created"] == len(mp.STARTER_QUESTIONS)


def test_rerun_is_a_noop(fake_factory):
    # Pre-seed the datasource, every starter question, and the dashboard so a
    # re-run finds everything already present and changes nothing.
    fake = fake_factory(setup_done=True, databases=[EXISTING_DS])
    seed_bi_artifacts(fake, ds_id=EXISTING_DS["id"])
    result = mp.provision(settings_for(fake))

    assert fake.calls["setup"] == 0
    assert fake.calls["database_post"] == 0
    assert fake.calls["session"] == 1  # logged in to inspect, changed nothing
    assert fake.calls["card_post"] == 0
    assert fake.calls["dashboard_post"] == 0
    assert fake.calls["dashboard_put"] == 0
    assert len(fake.databases) == 1
    assert len(fake.cards) == len(mp.STARTER_QUESTIONS)
    assert len(fake.dashboards) == 1
    assert result == {
        "setup": "skipped",
        "datasource": "exists",
        "dashboards": "exists",
        "questions_created": 0,
    }


def test_matching_ignores_datasource_display_name(fake_factory):
    """An operator renaming the datasource in the UI must not cause a duplicate:
    matching is on engine + host + dbname, never on the display name."""
    fake = fake_factory(setup_done=True, databases=[EXISTING_DS])
    mp.provision(settings_for(fake, ds_name="AML Operational (Postgres)"))
    assert fake.calls["database_post"] == 0


def test_setup_done_but_datasource_missing_adds_it(fake_factory):
    other = {"id": 1, "engine": "h2", "name": "Sample", "details": {"db": "sample"}}
    fake = fake_factory(setup_done=True, databases=[other])
    result = mp.provision(settings_for(fake))

    assert fake.calls["setup"] == 0
    assert fake.calls["database_post"] == 1
    assert len(fake.databases) == 2
    # Datasource added, then the BI starter pack authored over it.
    assert result["setup"] == "skipped"
    assert result["datasource"] == "created"
    assert result["dashboards"] == "created"
    assert result["questions_created"] == len(mp.STARTER_QUESTIONS)
    # The new datasource is the one the cards bind to (id 2, not the H2 id 1).
    new_ds_id = fake.databases[-1]["id"]
    for card in fake.cards:
        assert card["database_id"] == new_ds_id


def test_fresh_instance_authors_starter_questions_and_dashboard(fake_factory):
    """A fresh instance gets the full BI starter pack: one native question per
    STARTER_QUESTIONS entry over the registered Postgres datasource, plus one
    dashboard that references all of them."""
    fake = fake_factory(setup_done=False)
    mp.provision(settings_for(fake))

    assert fake.calls["card_post"] == len(mp.STARTER_QUESTIONS)
    assert len(fake.cards) == len(mp.STARTER_QUESTIONS)
    ds_id = fake.databases[0]["id"]
    for card in fake.cards:
        # Native SQL questions, bound to the just-registered operational DB.
        assert card["database_id"] == ds_id
        assert card["dataset_query"]["type"] == "native"
        assert card["dataset_query"]["database"] == ds_id
        assert card["dataset_query"]["native"]["query"].strip()
    names = {c["name"] for c in fake.cards}
    assert names == {q["name"] for q in mp.STARTER_QUESTIONS}

    # Exactly one dashboard, describing the pack and wired to every card.
    assert fake.calls["dashboard_post"] == 1
    assert len(fake.dashboards) == 1
    dash = fake.dashboards[0]
    assert dash["name"] == mp.DASHBOARD_NAME
    assert dash["description"] == mp.DASHBOARD_DESCRIPTION
    attached = {dc["card_id"] for dc in dash.get("dashcards", [])}
    assert attached == {c["id"] for c in fake.cards}
    assert fake.calls["dashboard_put"] == 1  # cards attached via PUT


def test_partial_questions_are_topped_up_not_duplicated(fake_factory):
    """If some starter questions already exist (matched by name), only the
    missing ones are created — no duplicates, and the dashboard is reused."""
    fake = fake_factory(setup_done=True, databases=[EXISTING_DS])
    # Seed the FIRST starter question + the dashboard only.
    first = mp.STARTER_QUESTIONS[0]
    fake.cards.append({"id": 1, "name": first["name"], "display": first["display"],
                       "database_id": EXISTING_DS["id"]})
    fake.dashboards.append({"id": 1, "name": mp.DASHBOARD_NAME,
                            "description": mp.DASHBOARD_DESCRIPTION,
                            "dashcards": [{"card_id": 1}]})

    result = mp.provision(settings_for(fake))

    # Only the questions that were missing get created.
    expected_new = len(mp.STARTER_QUESTIONS) - 1
    assert fake.calls["card_post"] == expected_new
    assert len(fake.cards) == len(mp.STARTER_QUESTIONS)
    # No second dashboard.
    assert fake.calls["dashboard_post"] == 0
    assert len(fake.dashboards) == 1
    assert result["dashboards"] == "exists"
    assert result["questions_created"] == expected_new


def test_dashboard_created_when_questions_exist_but_dashboard_missing(fake_factory):
    """Questions present, dashboard absent → the dashboard is created and wired
    to the existing cards (no question duplication)."""
    fake = fake_factory(setup_done=True, databases=[EXISTING_DS])
    for i, q in enumerate(mp.STARTER_QUESTIONS, start=1):
        fake.cards.append({"id": i, "name": q["name"], "display": q["display"],
                           "database_id": EXISTING_DS["id"]})

    result = mp.provision(settings_for(fake))

    assert fake.calls["card_post"] == 0
    assert fake.calls["dashboard_post"] == 1
    assert len(fake.dashboards) == 1
    dash = fake.dashboards[0]
    attached = {dc["card_id"] for dc in dash.get("dashcards", [])}
    assert attached == {c["id"] for c in fake.cards}
    assert result["dashboards"] == "created"
    assert result["questions_created"] == 0


def test_starter_questions_only_read_known_aml_tables(fake_factory):
    """Guard against typos / PII over-reach: every starter query must SELECT only
    from the documented operational tables and must not be a destructive stmt."""
    allowed_tables = {
        "screening_runs", "cases", "alerts", "customers", "transactions",
    }
    forbidden = ("insert ", "update ", "delete ", "drop ", "truncate ", "alter ")
    for q in mp.STARTER_QUESTIONS:
        sql = q["sql"].lower()
        assert any(t in sql for t in allowed_tables), q["name"]
        for bad in forbidden:
            assert bad not in sql, f"{q['name']} contains {bad!r}"


def test_health_never_ready_times_out(fake_factory):
    fake = fake_factory(healthy=False)
    with pytest.raises(TimeoutError):
        mp.provision(settings_for(fake, wait_timeout_s=0.3))
    assert fake.calls["setup"] == 0


def test_no_secrets_in_output(fake_factory, capsys):
    """Invariant 4 (AGENTS.md): no secrets in logs — provisioning output must
    never contain the admin or datasource passwords."""
    fake = fake_factory(setup_done=False)
    mp.provision(settings_for(fake))
    out = capsys.readouterr()
    combined = out.out + out.err
    assert ADMIN_PASSWORD not in combined
    assert DS_PASSWORD not in combined
    assert combined.strip(), "provisioning should narrate what it did"


def test_settings_from_env_reads_documented_vars(monkeypatch):
    env = {
        "METABASE_URL": "http://metabase:3000",
        "METABASE_ADMIN_EMAIL": "a@b.c",
        "METABASE_ADMIN_PASSWORD": "pw-admin",
        "DATASOURCE_HOST": "postgres",
        "DATASOURCE_PORT": "5432",
        "DATASOURCE_DB": "aml",
        "DATASOURCE_USER": "aml",
        "DATASOURCE_PASSWORD": "pw-ds",
    }
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    s = mp.settings_from_env()
    assert s.metabase_url == "http://metabase:3000"
    assert s.admin_email == "a@b.c"
    assert s.admin_password == "pw-admin"
    assert s.ds_host == "postgres"
    assert s.ds_port == 5432
    assert s.ds_db == "aml"
    assert s.ds_user == "aml"
    assert s.ds_password == "pw-ds"
