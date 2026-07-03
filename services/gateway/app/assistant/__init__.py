"""Conversational AML assistant (ADR 0012, epic #76).

Another authenticated client of the gateway, never a bypass: an LLM behind a
provider adapter proposes tool calls; a typed registry enforces RBAC (from the
caller's verified JWT), validates args, executes the same repo functions the
REST routes use, and audits every attempt append-only (``source=assistant``).

- ``provider.py`` — the only module that talks to the LLM (OpenAI-compatible
  streaming chat completions over httpx; OpenRouter by default, any compatible
  endpoint via config).
- ``tools.py`` — the read-only tool registry (Phase 1) and its security gate.
- ``conversation_repo.py`` — conversations/messages/audit/config persistence.
- ``service.py`` — the per-turn orchestration loop (stream, execute, repeat).
- ``ws.py`` — the ``/assistant/ws`` WebSocket: first-frame JWT auth + frames.
"""
