"""Screening-run persistence (history) + server-computed analytics."""

import json

import httpx

from app.main import app


def _yente_mock():
    """A yente transport that returns a high-score hit unless the subject name
    contains 'clean' (then no hits)."""

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        name = body["queries"]["q1"]["properties"]["name"][0]
        if "clean" in name.lower():
            results = []
        else:
            results = [
                {
                    "id": "Q1",
                    "caption": name,
                    "schema": "Person",
                    "score": 0.95,
                    "match": True,
                    "datasets": ["default"],
                    "properties": {"topics": ["sanction"]},
                }
            ]
        return httpx.Response(200, json={"responses": {"q1": {"results": results}}})

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_screen_persists_history_and_analytics(client, auth_as):
    app.state.http = _yente_mock()

    assert client.post("/screen", json={"name": "Vladimir Putin"}).status_code == 200
    assert (
        client.post("/screen", json={"name": "Clean Person", "source": "batch"}).status_code == 200
    )

    # History: newest first, with server-derived risk band + source.
    hist = client.get("/history").json()
    assert len(hist) == 2
    assert hist[0]["query"]["name"] == "Clean Person"
    assert hist[0]["source"] == "batch"
    assert hist[0]["topRisk"] == "low"  # 0 hits → score 0
    assert hist[1]["query"]["name"] == "Vladimir Putin"
    assert hist[1]["topRisk"] == "high"  # 0.95
    assert hist[1]["hits"][0]["caption"] == "Vladimir Putin"

    # Analytics keeps screen volume/candidates, but excludes zero-hit runs from risk mix.
    summary = client.get("/analytics/summary").json()
    assert summary["screens"] == 2
    assert summary["totalCandidates"] == 1  # one run had a hit, the other none
    assert summary["highRisk"] == 1
    assert summary["riskDistribution"] == {"high": 1, "medium": 0, "low": 0}
    assert summary["openCases"] == 0
    # All activity falls on today; the buckets sum to the number of screens.
    assert sum(p["count"] for p in summary["activity"]) == 2


def test_history_filters_by_subject_query_before_limit(client, auth_as):
    app.state.http = _yente_mock()

    assert client.post("/screen", json={"name": "Vladimir Putin"}).status_code == 200
    assert client.post("/screen", json={"name": "Clean Person"}).status_code == 200

    hits = client.get("/history?q=clean").json()
    assert [h["query"]["name"] for h in hits] == ["Clean Person"]
    assert client.get("/history?q=missing").json() == []


def test_analytics_counts_open_cases(client, auth_as):
    app.state.http = _yente_mock()
    client.post(
        "/cases",
        json={
            "entityId": "Q1",
            "entityCaption": "Vladimir Putin",
            "entitySchema": "Person",
            "score": 0.95,
            "datasets": ["default"],
            "topics": ["sanction"],
            "subjectQuery": {"name": "Vladimir Putin"},
        },
    )
    summary = client.get("/analytics/summary").json()
    assert summary["openCases"] == 1
    assert summary["casesByStatus"]["open"] == 1
