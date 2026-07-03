from fastapi.testclient import TestClient

from app.main import app


def test_health_ok():
    with TestClient(app) as client:
        r = client.get("/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "service": "gateway"}


def test_root_lists_routes():
    with TestClient(app) as client:
        r = client.get("/")
    assert r.status_code == 200
    assert "/screen" in r.json()["routes"]
