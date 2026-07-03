"""LLM provider adapter (ADR 0012) — the ONLY place that talks to the model.

Speaks the OpenAI-compatible ``POST /chat/completions`` streaming contract
directly over httpx (no SDK — same adapter rule as ``yente_client.py``).
OpenRouter is the default endpoint; any compatible server (vLLM, Ollama,
LiteLLM, ...) is a config-only swap via ``OPENROUTER_BASE_URL``.

The stream is normalized into three event shapes the service loop consumes:

- ``{"type": "delta", "text": str}`` — a streamed text fragment;
- ``{"type": "tool_calls", "calls": [{id, name, arguments(str)}]}`` — the
  model's proposed calls, argument fragments already accumulated per index;
- ``{"type": "end"}`` — the turn finished.

Never log request/response bodies here: messages carry screened-subject PII.
"""

from __future__ import annotations

import json
import time
from collections.abc import AsyncIterator

import httpx


class AssistantProviderError(Exception):
    """Provider unreachable / non-200 / broken stream — surfaced as a chat error."""


def _probe_error(status: int) -> str:
    """Map a provider HTTP status to an actionable message (no body — it could
    echo the prompt). Tuned for the common misconfigurations (#151)."""
    return {
        400: "the provider rejected the request (often an unknown model id)",
        401: "the API key was rejected — check OPENROUTER_API_KEY on the gateway",
        402: "the provider account has no remaining credit",
        404: "the model id was not found at the provider",
        429: "the provider is rate-limiting requests — try again shortly",
    }.get(status, f"the provider returned HTTP {status}")


class OpenRouterProvider:
    """Streaming chat completions with tool calling over an OpenAI-compatible API."""

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        model: str,
        timeout: float,
        http: httpx.AsyncClient,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key
        self._model = model
        self._timeout = timeout
        self._http = http

    async def probe(self) -> dict:
        """A minimal non-streaming completion to verify the model id + key reach
        the provider, so a typo is caught here instead of when a user opens the
        chat (#151). Never raises and never returns a response body (it could echo
        the prompt). Returns ``{ok, latency_ms?, error?}``."""
        payload = {
            "model": self._model,
            "messages": [{"role": "user", "content": "ping"}],
            "max_tokens": 1,
            "stream": False,
        }
        headers = {"Authorization": f"Bearer {self._api_key}"}
        start = time.perf_counter()
        try:
            resp = await self._http.post(
                f"{self._base_url}/chat/completions",
                json=payload,
                headers=headers,
                timeout=self._timeout,
            )
        except httpx.HTTPError as e:
            # Class name only: an exception repr can embed the request URL.
            return {"ok": False, "error": f"cannot reach the LLM provider ({e.__class__.__name__})"}
        if resp.status_code == 200:
            return {"ok": True, "latency_ms": int((time.perf_counter() - start) * 1000)}
        return {"ok": False, "error": _probe_error(resp.status_code)}

    async def stream_chat(
        self, messages: list[dict], tools: list[dict]
    ) -> AsyncIterator[dict]:
        payload: dict = {"model": self._model, "messages": messages, "stream": True}
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"
        headers = {"Authorization": f"Bearer {self._api_key}"}

        try:
            async with self._http.stream(
                "POST",
                f"{self._base_url}/chat/completions",
                json=payload,
                headers=headers,
                timeout=self._timeout,
            ) as resp:
                if resp.status_code != 200:
                    await resp.aread()  # drain so the connection is reusable
                    raise AssistantProviderError(
                        f"LLM provider returned HTTP {resp.status_code}"
                    )

                # Accumulate tool-call fragments per index across chunks.
                calls: dict[int, dict] = {}
                async for raw_line in resp.aiter_lines():
                    line = raw_line.strip()
                    # SSE comments (OpenRouter keep-alives) and blanks.
                    if not line or line.startswith(":"):
                        continue
                    if not line.startswith("data:"):
                        continue
                    data = line[len("data:") :].strip()
                    if data == "[DONE]":
                        break
                    try:
                        chunk = json.loads(data)
                    except ValueError:
                        continue  # tolerate a malformed keep-alive chunk
                    choices = chunk.get("choices") or []
                    if not choices:
                        continue
                    delta = choices[0].get("delta") or {}
                    text = delta.get("content")
                    if text:
                        yield {"type": "delta", "text": text}
                    for tc in delta.get("tool_calls") or []:
                        slot = calls.setdefault(
                            int(tc.get("index") or 0),
                            {"id": "", "name": "", "arguments": ""},
                        )
                        if tc.get("id"):
                            slot["id"] = tc["id"]
                        fn = tc.get("function") or {}
                        if fn.get("name"):
                            slot["name"] = fn["name"]
                        if fn.get("arguments"):
                            slot["arguments"] += fn["arguments"]

                if calls:
                    yield {
                        "type": "tool_calls",
                        "calls": [calls[i] for i in sorted(calls)],
                    }
                yield {"type": "end"}
        except httpx.HTTPError as e:
            # Class name only: an exception repr can embed the request URL.
            raise AssistantProviderError(
                f"cannot reach the LLM provider ({e.__class__.__name__})"
            ) from e
