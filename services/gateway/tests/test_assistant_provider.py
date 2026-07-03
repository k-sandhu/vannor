"""OpenRouter provider adapter tests (ADR 0012).

The adapter speaks the OpenAI-compatible `/chat/completions` SSE stream over
httpx — no SDK. These tests pin the stream parsing (text deltas, tool-call
argument accumulation across chunks, [DONE]) and the error translation.
All transport is httpx.MockTransport; nothing leaves the process.
"""

from __future__ import annotations

import json

import httpx
import pytest

from app.assistant.provider import AssistantProviderError, OpenRouterProvider


def _sse(*payloads: object) -> bytes:
    lines = []
    for p in payloads:
        if isinstance(p, str):
            lines.append(p)  # raw line (comments, [DONE])
        else:
            lines.append(f"data: {json.dumps(p)}")
        lines.append("")  # blank line terminates an SSE event
    return ("\n".join(lines) + "\n").encode()


def _provider(handler) -> OpenRouterProvider:
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return OpenRouterProvider(
        base_url="https://openrouter.test/api/v1",
        api_key="test-key",
        model="test/model",
        timeout=5.0,
        http=client,
    )


async def _collect(provider: OpenRouterProvider) -> list[dict]:
    return [e async for e in provider.stream_chat([{"role": "user", "content": "hi"}], tools=[])]


async def test_streams_text_deltas():
    body = _sse(
        ": OPENROUTER PROCESSING",  # comment keep-alives must be ignored
        {"choices": [{"delta": {"content": "Hel"}}]},
        {"choices": [{"delta": {"content": "lo"}}]},
        "data: [DONE]",
    )

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/chat/completions")
        assert request.headers["authorization"] == "Bearer test-key"
        assert json.loads(request.content)["stream"] is True
        return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})

    events = await _collect(_provider(handler))
    assert [e["text"] for e in events if e["type"] == "delta"] == ["Hel", "lo"]
    assert events[-1]["type"] == "end"


async def test_accumulates_tool_call_argument_chunks():
    body = _sse(
        {
            "choices": [
                {
                    "delta": {
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": "call_1",
                                "function": {"name": "list_cases", "arguments": '{"sta'},
                            }
                        ]
                    }
                }
            ]
        },
        {
            "choices": [
                {
                    "delta": {
                        "tool_calls": [
                            {"index": 0, "function": {"arguments": 'tus": "open"}'}}
                        ]
                    },
                    "finish_reason": "tool_calls",
                }
            ]
        },
        "data: [DONE]",
    )

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})

    events = await _collect(_provider(handler))
    tool_events = [e for e in events if e["type"] == "tool_calls"]
    assert len(tool_events) == 1
    calls = tool_events[0]["calls"]
    assert calls == [{"id": "call_1", "name": "list_cases", "arguments": '{"status": "open"}'}]


async def test_http_error_raises_provider_error():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(429, json={"error": "rate limited"})

    with pytest.raises(AssistantProviderError):
        await _collect(_provider(handler))


async def test_network_error_raises_provider_error():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route")

    with pytest.raises(AssistantProviderError):
        await _collect(_provider(handler))


# --- probe (admin "test model" diagnostic, #151) ---------------------------------


async def test_probe_ok_reports_latency():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/chat/completions")
        body = json.loads(request.content)
        assert body["stream"] is False and body["max_tokens"] == 1
        return httpx.Response(200, json={"choices": [{"message": {"content": "pong"}}]})

    res = await _provider(handler).probe()
    assert res["ok"] is True
    assert isinstance(res["latency_ms"], int)


async def test_probe_maps_404_to_model_not_found():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(404, json={"error": "no such model"})

    res = await _provider(handler).probe()
    assert res["ok"] is False
    assert "not found" in res["error"]


async def test_probe_maps_401_to_key_rejected():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": "bad key"})

    res = await _provider(handler).probe()
    assert res["ok"] is False
    assert "OPENROUTER_API_KEY" in res["error"]


async def test_probe_never_raises_on_network_error():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route")

    res = await _provider(handler).probe()
    assert res["ok"] is False
    assert "reach the LLM provider" in res["error"]
