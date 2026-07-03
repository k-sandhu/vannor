# 0012. Conversational assistant: WebSocket chat, OpenRouter-compatible provider adapter, admin-configured model

- Status: Accepted
- Date: 2026-06-11
- Deciders: Pilot team (transport/provider/admin-config decisions by the owner)

## Context

Epic [#76](https://github.com/k-sandhu/vannor/issues/76) adds a natural-language copilot to
the analyst console: the user types a request, the platform carries it out by calling the **existing
gateway operations on the caller's behalf** — another authenticated client of the gateway, never a
bypass. The epic lands in three phases; this ADR covers the architecture and the Phase 1 slice
(read-only tools, issue #119). Three decisions were made by the owner up front:

1. **Streaming ships in Phase 1** (the epic's sketch had it; the phasing had deferred polish).
2. The chat transport is a **WebSocket**, not SSE.
3. The LLM provider is **OpenRouter**, and the **model must be admin-configurable** at runtime.

Constraints that shape everything here (AGENTS.md): on-premise mandate, zero paid dependencies in
dev, no provider SDKs unless the HTTP boundary genuinely can't do the job, RBAC/maker-checker/audit
invariants, no secrets or subject PII in logs, Alembic owns the schema, routes stay thin.

The tension to resolve explicitly: OpenRouter is a **cloud, usage-billed** service, while the
mission says self-hosted and zero-paid-in-dev. The epic itself allows "any LLM — cloud or
self-hosted — behind a small pluggable provider adapter", and an LLM is the one component of this
feature that has no good free local stand-in on the pilot's 16 GB host.

## Decision

### 1. Provider: OpenRouter's OpenAI-compatible API, spoken directly over httpx — no SDK

`app/assistant/provider.py` is the **only** place that talks to the LLM (the same adapter rule as
`yente_client.py` / `keycloak_admin.py`). It POSTs `{base_url}/chat/completions` with
`stream: true` and parses the SSE stream with ~30 lines of code: text deltas, tool-call argument
deltas (accumulated per index), finish reason. No `openai`/`anthropic` SDK — the wire format is
plain JSON over HTTP and the boundary rule says adapter, not SDK.

Why this squares with the mission:

- **The wire format is the de-facto open standard.** vLLM, Ollama, llama.cpp-server and LiteLLM all
  expose the same `/chat/completions` contract. `OPENROUTER_BASE_URL` is config, so a production
  deployment points the same adapter at an on-prem endpoint — the on-premise mandate stays
  satisfiable with **zero code change**, which is exactly what "provider-specific code stays behind
  an adapter" is for.
- **Zero paid dependency in dev stands.** The API key is env-only (`OPENROUTER_API_KEY`), empty by
  default; with no key the assistant degrades to a clean "disabled" state and the entire test suite
  runs with the provider mocked. Like the OpenSanctions commercial token (ADR 0003), the key is a
  deploy-time secret that exists only as a placeholder in `.env.example`.
- Sending screened-subject data to a cloud LLM is therefore an **explicit operator opt-in**
  (configuring a key), never a default. The production recommendation is an on-prem endpoint.

### 2. Transport: one WebSocket (`/assistant/ws`) with first-frame JWT auth

SSE would have covered Phase 1's server→client streaming, but Phase 2's safety model
(confirm-before-mutate) is a **dialog**: propose action → user confirms → execute → continue, all
mid-conversation. A WebSocket gives one bidirectional channel for the whole session — send while
streaming, cancel, confirmation round-trips — instead of POST-per-message plus an event stream.
`uvicorn[standard]` already bundles `websockets`, so the dependency cost is zero.

Costs accepted, and how they're handled:

- **Browsers cannot set `Authorization` on a WebSocket.** The client's first frame must be
  `{"type": "auth", "token": "<jwt>"}` within a short deadline; the gateway validates it with the
  same JWKS verification as REST (`auth.verify_token`) and applies the ADR 0008 role floor —
  a business role is required, the `ingest` service-account role is **rejected** (close `4403`).
  Invalid/missing token → close `4401`. The token never appears in a URL (query-string tokens leak
  into proxy/access logs — the same PII discipline as ADR 0010).
- **Proxies must pass the Upgrade.** The UI's nginx (`/api/` → gateway) and the Vite dev proxy need
  WebSocket upgrade enabled for `/api/assistant/ws`.

Frame protocol (camelCase JSON, mirrors the REST casing): client sends `auth`, then `chat`
(`{content, conversationId?}`); server sends `auth_ok` → `conversation` → streamed `delta` frames,
`tool_call`/`tool_result` around each tool execution, `message_end`, or `error`.

### 3. Tools are a typed registry over existing repo functions — RBAC inherited, never escalated

`app/assistant/tools.py` defines each tool as: name, model-facing description, **Pydantic args model
(`extra="forbid"`)**, allowed roles, and a handler that calls the **same repo-layer function the
REST route calls** (`repo.analytics_summary`, `search_repo.search`, `yente_client.screen` +
`repo.record_run`, …). Because tools bypass the HTTP layer, the registry re-applies the route's
role gate itself: the actor and roles come from the **verified JWT claims, never from chat text**.

Execution order is fixed: known tool? → caller holds a permitted role? → args validate? → run →
**audit**. Unknown tools, forbidden roles and invalid args are *refused* (audited as `refused`, fed
back to the model as a tool error so it can recover) — never executed. The tool definitions sent to
the model are pre-filtered to the caller's roles, so the model isn't even shown what the caller
cannot do. Phase 1 registers **read-only tools exclusively**; there is no mutation path for the
model to find. The screening tool records history with `source="assistant"` (screening
completeness + audit invariants both hold; the `all` dataset default is untouched).

### 4. Persistence + audit: four new tables, Alembic revision `0006_assistant`

- `assistant_conversations` / `assistant_messages` — the conversation log (per-user; replayed to
  the provider on each turn, capped). Messages store role, content, and tool-call JSON.
- `assistant_actions` — **append-only** audit of every tool invocation: ts, actor (from JWT),
  conversation id, tool, validated args, `ok|refused|error`, compact result summary, and a
  `source` column defaulting to `"assistant"` (the epic's tag; integer PK for total order, like
  `admin_events`). No update/delete code path.
- `assistant_config` — single row: `model`, `enabled`, `updated_by`, `updated_ts`. **The API key is
  deliberately not a column** — secrets stay in env, the DB stores references/thresholds only
  (AGENTS.md invariant 4).

Admin surface: `GET /assistant/config` (any business role — the UI uses it to show/hide the panel)
and `PUT /admin/assistant/config` (admin-only), which appends an `AdminEvent`
(`action="assistant_config_set"`) — the same lifecycle-audit pattern as ADR 0008. Effective
availability = env switch AND db `enabled` AND key present.

### 5. Prompt-injection posture (Phase 1)

Subject names, notes and search results are **data**: they enter the model only inside tool-result
messages, and nothing the model emits can execute without passing the registry's role/validation
gates. The system prompt instructs the model to treat record content as untrusted and to refuse
role-escalation requests, but the **enforcement** is structural (registry + JWT roles), not
prompt-based. Message content and tool args are never logged (PII discipline, ADR 0010); they are
persisted in the DB like other subject-bearing rows.

### 6. Per-record deep-links from tool results (issue #197)

`tool_result` frames carry a `links` array — `{type, id, ref, label}` per record the tool returned —
derived **server-side** by `tools._links_for(name, content)` from each read tool's own output, capped
(~8). The model never supplies an id, so the UI can only ever jump to a record the assistant actually
looked up. `type` reuses the unified-search vocabulary (`customer | case | alert | watchlist |
transaction | screening`); `screen_subject` hits are external OpenSanctions entities → no link, and
analytics returns none. This complements the client-side single-record chip heuristic (#137), which
reads only `args`/`summary` and so cannot enumerate the rows a *list* tool returned (its audit summary
is a bare count). Links are computed per call and streamed live, and are **also persisted** on the
tool message (`assistant_messages.links`, alongside `tool_status`/`tool_detail`; migration `0008`) so
a **resumed thread rebuilds the same activity chips + per-record cards** rather than re-linking only
within the live session: the `…/{id}/messages` projection replays each tool turn (status/summary/links
joined with the proposing call's `args`) and the UI reconstructs it through the same inference the live
frames use, re-enabling prose ref-linking on resume. The UI renders one "Open →" chip per link,
de-duped against the chip's own inferred link.

## Consequences

- Phase 2 (guarded mutations) extends the same registry with mutation tools carrying a
  `requires_confirmation` flag and a proposal/confirm frame pair over the already-bidirectional
  socket — no transport rework. Maker-checker stays with the existing route-level rules (a manager
  role on the JWT, not in the prompt).
- A second LLM provider (or on-prem endpoint) is an env change; a non-OpenAI-compatible provider
  is a new adapter class behind the same `stream_chat` interface.
- The WS endpoint is the gateway's first non-request/response route: load-balancing it later means
  sticky connections (noted for the scalability epic, issues #45–#51).
- Conversations add a second place subject PII rests (besides screening history); retention/purge
  policy is deferred to the audit-store work (#36) and noted there.
- Dev with no key: the panel shows a clear "assistant disabled" state; everything else is
  unaffected.
- **Phase-3 UX (issue #195), additive — no schema, transport or backend change.** Three frontend
  extensions land on top of Phase 1:
  - *Conversation-history recall.* A "Recent chats" view over the existing
    `GET /assistant/conversations[/{id}/messages]` endpoints lists the caller's past threads and
    resumes one (the WS already continues a thread when handed its `conversationId`). The active id
    is persisted in `localStorage` so a reload returns to the thread. No new tables — drift guard
    untouched.
  - *In-chat deep-links.* Building on the tool-chip record links (#137 / BF-10 — a `ToolLink`
    inferred client-side from each frame's own args/summary; the model never supplies a route), the
    record refs the assistant repeats in prose are linkified against those resolved records
    (`lib/assistantLinks.ts` `linkifyRefs`), so a cited `CASE-1` is clickable too.
  - *Discoverability.* A labeled topbar launcher + `Ctrl/⌘ + /` shortcut + a floating button, all
    opening the same panel. Issue #213 adds a left-nav `#/assistant-workspace` route that reuses the
    same component/socket/tool-linking path in a full-screen workspace, with conversation history
    visible as a side rail instead of behind the drawer's "Recent chats" view.
