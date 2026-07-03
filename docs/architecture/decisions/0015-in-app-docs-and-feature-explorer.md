# 0015. In-app documentation viewer and feature explorer (build-time docs snapshot)

- Status: Accepted
- Date: 2026-06-18
- Deciders: AML platform pilot team

## Context

The repo's docs (`docs/**/*.md`) and the proposal-coverage map (`docs/FEATURE_CHECKLIST.md`) are
the source of truth for *what the platform does* and *why*, but they were only readable in the
source tree. Operators and reviewers running the deployed console had no way to see, from the UI,
what documentation exists or which features are actually built — exactly the "I can't keep track of
what we've shipped and what the docs say" problem this addresses.

Two constraints shaped the solution:

1. **The analyst-ui Docker build context is `apps/analyst_ui` only** (`docker-compose.yml`:
   `context: ./apps/analyst_ui`; `Dockerfile`: `COPY . .`). The image build **cannot read
   `../../docs`** — so a Vite `import.meta.glob("../../../docs/**/*.md")` or a copy step over `docs/`
   works on a dev workstation but produces an **empty docs viewer in the container**. Whatever we
   ship must be present *inside* the build context.
2. **Single source of truth.** The proposal contract (`AGENTS.md`) makes `FEATURE_CHECKLIST.md` the
   authority for feature coverage and forbids implementation-as-source-of-truth. A hand-maintained
   in-UI feature list would immediately drift.

## Decision

Surface the docs **inside the SPA** as two standalone pages reached from a floating help overlay,
fed by a **committed build-time snapshot** of `docs/`:

- **Build-time snapshot.** `apps/analyst_ui/scripts/gen-docs.mjs` walks `docs/**/*.md` but inlines
  **only the published allow-list** (`scripts/published-docs.mjs`) into the committed
  `src/content/docs.generated.ts` (slug / path / title / category / body). The bundle ships inside a
  public image, so the policy is **default-deny** (issue #332): the architecture/operator docs and
  every ADR are published; internal audit/tracking/QA notes are withheld, and a *new* doc under
  `docs/` stays out of the bundle until it is explicitly allow-listed. That file rides
  into the image via `COPY . .`, so the container has the docs even though it can't read `../../docs`.
  It is wired as `predev`/`prebuild` (refreshes locally), is **LF-normalised and deterministic**, and
  a **drift test** (`docs.generated.drift.test.ts`, mirroring the gateway's Alembic drift guard) fails
  the suite if the snapshot is stale. When `docs/` is absent (the Docker build/test context) the
  generator no-ops and the committed snapshot is authoritative.
- **Documentation page (`#/docs`).** A categorised index + reading column that renders any bundled
  doc through the existing dependency-free, XSS-safe Markdown renderer (`lib/markdown.tsx`).
  Inter-doc `.md` links are rewritten to in-app hash links (`lib/docs.ts`) so navigation stays inside
  the viewer.
- **Features page (`#/features`).** A structured, filterable reading of `FEATURE_CHECKLIST.md`,
  **parsed at runtime** from the same snapshot (`lib/features.ts`) — status-at-a-glance modules plus
  Implemented / Partial / Planned checklist items. It derives entirely from the doc, so it **cannot
  drift**.
- **Separate from the app shell.** Both render as standalone pages (their own chrome, no sidebar),
  but **inside the existing providers and behind the same Keycloak login** as the rest of the console
  — the docs describe security internals, so they inherit the app's auth rather than being public.
- **Floating help overlay.** A bottom-inline-start launcher (the assistant FAB owns bottom-inline-end)
  whose links to both pages reveal on hover/focus (CSS) with a click/touch fallback.
- **Lazy-loaded.** The ~300 KB snapshot lives in a lazy chunk (`React.lazy` in `App.tsx`), so users
  who never open the docs never download it.

## Consequences

- **Easy wins:** the deployed console now answers "what's built?" and "what do the docs say?" from
  the UI; one generation path feeds both pages; no gateway route, no auth change, no new dependency
  (reuses the assistant's Markdown renderer); works fully offline (on-prem mission).
- **What we owe:** the snapshot is a generated artifact committed to git — the drift test keeps it
  honest, but a `docs/` change now also touches `docs.generated.ts` in the same commit (run
  `npm run gen:docs`). New top-level doc folders need a friendly category label in i18n
  (`docsCategory*`), else they fall back to the raw folder name.
- **Trade-offs accepted:** docs are bundled into the SPA rather than served live, so they reflect the
  built image, not the running repo (acceptable — releases are immutable images). Behind-login by
  default; a future public/unauthenticated docs surface (restructuring the boot/auth flow) is a
  conscious follow-up, not a gap.
- **Alternatives rejected:** (a) changing the Docker build context to the repo root — invasive, slows
  every UI build, and pulls unrelated files into the image; (b) a gateway `/docs-content` route — its
  build context excludes `docs/` too, adds an auth surface, and collides with FastAPI's `/docs`;
  (c) Vite glob over `../../docs` — empty in the container.
