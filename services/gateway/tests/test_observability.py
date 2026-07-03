"""Observability contract (ADR 0010, issue #49).

Covers: structured JSON logging with request-ID correlation, the PII-safe access
log (never the query string — /search?q= is subject PII), the token-gated
Prometheus /metrics endpoint, and the /health/ready readiness probe.
yente is mocked via httpx.MockTransport — no network.
"""

import json
import logging
import re
import sys

import httpx
import pytest
from fastapi.testclient import TestClient

from app import observability as obs
from app.auth import require_user
from app.config import settings
from app.main import app

_STUB_USER = {"preferred_username": "tester", "realm_access": {"roles": ["analyst_l1"]}}
_SCRAPE_TOKEN = "test_scrape_token"


@pytest.fixture(autouse=True)
def _bypass_auth():
    app.dependency_overrides[require_user] = lambda: _STUB_USER
    yield
    app.dependency_overrides.pop(require_user, None)


@pytest.fixture
def metrics_token(monkeypatch):
    monkeypatch.setattr(settings, "metrics_token", _SCRAPE_TOKEN)


def _mock_yente(results=None, *, fail=False):
    """Point app.state.http at a fake yente (match results + /healthz)."""

    def handler(request: httpx.Request) -> httpx.Response:
        if fail:
            raise httpx.ConnectError("yente down")
        if request.url.path.endswith("/healthz"):
            return httpx.Response(200, json={"status": "ok"})
        return httpx.Response(
            200, json={"responses": {"q1": {"status": 200, "results": results or []}}}
        )

    app.state.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _scrape(client) -> str:
    r = client.get("/metrics", headers={"Authorization": f"Bearer {_SCRAPE_TOKEN}"})
    assert r.status_code == 200
    return r.text


def _series_value(body: str, name: str, labels: dict) -> float:
    """Read one sample value out of the Prometheus text exposition."""
    for line in body.splitlines():
        if not line.startswith(name + "{"):
            continue
        if all(f'{k}="{v}"' in line for k, v in labels.items()):
            return float(line.rsplit(" ", 1)[1])
    return 0.0


# --- structured JSON logging --------------------------------------------------


def test_json_formatter_emits_structured_record():
    rec = logging.LogRecord(
        "gateway.test", logging.INFO, __file__, 1, "hello %s", ("world",), None
    )
    out = json.loads(obs.JsonFormatter().format(rec))
    assert out["msg"] == "hello world"
    assert out["level"] == "INFO"
    assert out["logger"] == "gateway.test"
    assert "ts" in out


def test_json_formatter_binds_request_id_and_extra_fields():
    token = obs.request_id_var.set("req-abc123")
    try:
        rec = logging.LogRecord("gateway.test", logging.INFO, __file__, 1, "m", (), None)
        rec.event = "screen_persisted"  # what `extra={"event": ...}` produces
        out = json.loads(obs.JsonFormatter().format(rec))
    finally:
        obs.request_id_var.reset(token)
    assert out["request_id"] == "req-abc123"
    assert out["event"] == "screen_persisted"


def test_json_formatter_renders_exceptions():
    try:
        raise ValueError("boom")
    except ValueError:
        rec = logging.LogRecord(
            "gateway.test", logging.ERROR, __file__, 1, "failed", (), sys.exc_info()
        )
    out = json.loads(obs.JsonFormatter().format(rec))
    assert "ValueError: boom" in out["exc"]


def test_uvicorn_access_log_is_silenced():
    # uvicorn's own access line logs the full request line incl. query strings
    # (PII via /search?q=) — setup_logging must take it out of the pipeline.
    lg = logging.getLogger("uvicorn.access")
    assert lg.handlers == []
    assert lg.propagate is False


# --- request-ID middleware ----------------------------------------------------


def test_response_carries_generated_request_id(client):
    r = client.get("/health")
    rid = r.headers.get("x-request-id", "")
    assert re.fullmatch(r"[0-9a-f]{32}", rid)


def test_inbound_request_id_is_echoed(client):
    r = client.get("/health", headers={"X-Request-ID": "load-balancer.42_A"})
    assert r.headers["x-request-id"] == "load-balancer.42_A"


def test_hostile_inbound_request_id_is_replaced(client):
    # Disallowed characters / overlong values must not round-trip into logs.
    for bad in ("a b<script>", "x" * 300):
        r = client.get("/health", headers={"X-Request-ID": bad})
        assert re.fullmatch(r"[0-9a-f]{32}", r.headers["x-request-id"])


# --- access log (PII-safe) ----------------------------------------------------


def test_access_log_records_request_without_query_string(client, caplog):
    _mock_yente([])
    with caplog.at_level(logging.INFO, logger="gateway.access"):
        client.get("/search", params={"q": "Ahmad Saleh Al-Rashid"})
    records = [r for r in caplog.records if r.name == "gateway.access"]
    assert len(records) == 1
    rec = records[0]
    assert rec.path == "/search"
    assert rec.status == 200
    assert rec.method == "GET"
    assert rec.duration_ms >= 0
    # The whole record — message and fields — must never contain the query.
    blob = json.dumps(rec.__dict__, default=str)
    assert "Ahmad" not in blob
    assert "q=" not in blob


def test_probe_and_scrape_endpoints_are_not_access_logged(client, caplog, metrics_token):
    _mock_yente([])
    with caplog.at_level(logging.INFO, logger="gateway.access"):
        client.get("/health")
        client.get("/health/ready")
        client.get("/metrics", headers={"Authorization": f"Bearer {_SCRAPE_TOKEN}"})
    assert [r for r in caplog.records if r.name == "gateway.access"] == []


# --- /metrics -----------------------------------------------------------------


def test_metrics_disabled_when_token_unset(client, monkeypatch):
    monkeypatch.setattr(settings, "metrics_token", "")
    assert client.get("/metrics").status_code == 404


def test_metrics_requires_the_scrape_token(client, metrics_token):
    assert client.get("/metrics").status_code == 401
    r = client.get("/metrics", headers={"Authorization": "Bearer wrong"})
    assert r.status_code == 401


def test_metrics_exposes_http_request_series(client, metrics_token):
    client.get("/me")
    body = _scrape(client)
    assert _series_value(
        body, "http_requests_total", {"method": "GET", "route": "/me", "status": "200"}
    ) >= 1
    assert "http_request_duration_seconds_bucket" in body


def test_metrics_labels_use_route_template_not_raw_path(client, metrics_token):
    client.get("/cases/some-raw-case-id-123")  # 404s, but matches the route
    body = _scrape(client)
    assert 'route="/cases/{case_id}"' in body
    assert "some-raw-case-id-123" not in body


def test_metrics_buckets_unmatched_paths(client, metrics_token):
    client.get("/definitely/not/a/route/abc987")
    body = _scrape(client)
    assert 'route="unmatched"' in body
    assert "abc987" not in body


def test_screen_increments_screening_counter(client, metrics_token):
    _mock_yente([])
    before = _series_value(_scrape(client), "screenings_total", {"outcome": "ok"})
    r = client.post("/screen", json={"name": "Vladimir Putin"})
    assert r.status_code == 200
    after = _series_value(_scrape(client), "screenings_total", {"outcome": "ok"})
    assert after == before + 1
    assert "yente_request_duration_seconds" in _scrape(client)


def test_screen_upstream_failure_counts_network_error(client, metrics_token):
    _mock_yente(fail=True)
    before = _series_value(_scrape(client), "screenings_total", {"outcome": "network_error"})
    r = client.post("/screen", json={"name": "Vladimir Putin"})
    assert r.status_code == 502
    after = _series_value(_scrape(client), "screenings_total", {"outcome": "network_error"})
    assert after == before + 1


# --- /health/ready ------------------------------------------------------------


def test_ready_when_db_and_yente_are_up(client):
    _mock_yente([])
    r = client.get("/health/ready")
    assert r.status_code == 200
    assert r.json() == {"status": "ready", "checks": {"db": "ok", "yente": "ok"}}


def test_not_ready_when_yente_is_down(client):
    _mock_yente(fail=True)
    r = client.get("/health/ready")
    assert r.status_code == 503
    body = r.json()
    assert body["status"] == "not_ready"
    assert body["checks"]["yente"] == "failed"
    assert body["checks"]["db"] == "ok"  # db is fine; only yente gates


def test_root_lists_observability_routes():
    with TestClient(app) as client:
        routes = client.get("/").json()["routes"]
    assert "/health/ready" in routes
    assert "/metrics" in routes
