"""Assistant config surface (ADR 0012): admin-gated runtime model config.

The model id + enabled flag live in the DB (admin-editable); the API key is
env-only and never crosses this surface. Config changes append an AdminEvent
(the ADR 0008 lifecycle-audit pattern).
"""

from __future__ import annotations

import httpx
import pytest

from app.config import settings
from app.main import app


def test_assistant_config_requires_auth(client):
    # No auth override, AUTH_ENABLED on: bare request → 401.
    assert client.get("/assistant/config").status_code == 401


def test_assistant_config_readable_by_any_business_role(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    res = client.get("/assistant/config")
    assert res.status_code == 200
    body = res.json()
    assert body["model"] == settings.assistant_default_model
    assert body["enabled"] is True
    # No key configured in tests → not available, regardless of `enabled`.
    assert body["available"] is False
    assert "apiKey" not in body and "api_key" not in body


def test_put_config_is_admin_only(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    res = client.put(
        "/admin/assistant/config", json={"model": "openai/gpt-4o-mini", "enabled": True}
    )
    assert res.status_code == 403

    auth_as("manager1", ("manager_l2",))
    res = client.put(
        "/admin/assistant/config", json={"model": "openai/gpt-4o-mini", "enabled": True}
    )
    assert res.status_code == 403


def test_admin_sets_model_and_change_is_audited(client, auth_as, monkeypatch):
    monkeypatch.setattr(settings, "openrouter_api_key", "test-key")
    auth_as("admin1", ("admin",))

    res = client.put(
        "/admin/assistant/config", json={"model": "openai/gpt-4o-mini", "enabled": True}
    )
    assert res.status_code == 200
    body = res.json()
    assert body["model"] == "openai/gpt-4o-mini"
    assert body["enabled"] is True
    assert body["available"] is True
    assert body["updatedBy"] == "admin1"

    # Visible to a non-admin reader too (the UI gates the panel off this).
    auth_as("analyst1", ("analyst_l1",))
    assert client.get("/assistant/config").json()["model"] == "openai/gpt-4o-mini"

    # The change appended an immutable AdminEvent.
    auth_as("admin1", ("admin",))
    events = client.get("/admin/events").json()
    assert events, "expected an admin event for the config change"
    assert events[0]["action"] == "assistant_config_set"
    assert events[0]["actor"] == "admin1"
    assert events[0]["detail"]["model"] == "openai/gpt-4o-mini"


def test_admin_can_disable_assistant(client, auth_as, monkeypatch):
    monkeypatch.setattr(settings, "openrouter_api_key", "test-key")
    auth_as("admin1", ("admin",))
    res = client.put(
        "/admin/assistant/config",
        json={"model": settings.assistant_default_model, "enabled": False},
    )
    assert res.status_code == 200
    assert res.json()["enabled"] is False
    assert res.json()["available"] is False


@pytest.mark.parametrize("bad", [{"model": "", "enabled": True}, {"enabled": True}])
def test_put_config_validates_model(client, auth_as, bad):
    auth_as("admin1", ("admin",))
    assert client.put("/admin/assistant/config", json=bad).status_code == 422


# --- "test model" diagnostic (#151) ----------------------------------------------


def test_assistant_test_is_admin_only(client, auth_as):
    auth_as("analyst1", ("analyst_l1",))
    res = client.post("/admin/assistant/test", json={"model": "openai/gpt-4o-mini"})
    assert res.status_code == 403


def test_assistant_test_reports_missing_key_without_calling(client, auth_as):
    # No key configured (conftest clears it) → ok:false with an actionable error
    # and no provider call attempted.
    auth_as("admin1", ("admin",))
    res = client.post("/admin/assistant/test", json={"model": "openai/gpt-4o-mini"})
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is False
    assert "OPENROUTER_API_KEY" in body["error"]
    assert body["model"] == "openai/gpt-4o-mini"


def test_assistant_test_pings_provider_ok(client, auth_as, monkeypatch):
    monkeypatch.setattr(settings, "openrouter_api_key", "test-key")

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/chat/completions")
        assert request.headers["authorization"] == "Bearer test-key"
        return httpx.Response(200, json={"choices": [{"message": {"content": "pong"}}]})

    monkeypatch.setattr(app.state, "http", httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    auth_as("admin1", ("admin",))
    res = client.post("/admin/assistant/test", json={"model": "openai/gpt-4o-mini"})
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["model"] == "openai/gpt-4o-mini"
    assert isinstance(body["latencyMs"], int)


def test_assistant_test_maps_provider_failure(client, auth_as, monkeypatch):
    monkeypatch.setattr(settings, "openrouter_api_key", "test-key")

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(404, json={"error": "no such model"})

    monkeypatch.setattr(app.state, "http", httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    auth_as("admin1", ("admin",))
    body = client.post("/admin/assistant/test", json={"model": "bogus/model"}).json()
    assert body["ok"] is False
    assert "not found" in body["error"]


def test_assistant_test_defaults_to_configured_model(client, auth_as, monkeypatch):
    monkeypatch.setattr(settings, "openrouter_api_key", "test-key")

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    monkeypatch.setattr(app.state, "http", httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    auth_as("admin1", ("admin",))
    # Omit the model → falls back to the configured (default) model id.
    body = client.post("/admin/assistant/test", json={}).json()
    assert body["ok"] is True
    assert body["model"] == settings.assistant_default_model
