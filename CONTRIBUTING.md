# Contributing to AML Platform

Thanks for your interest in contributing! AML Platform is an on-premise, open-source
**Anti-Money-Laundering** reference implementation: a sanctions-screening and case-management
slice that runs with **zero paid licenses**. The backend is **Python/FastAPI everywhere**; the only
JavaScript/TypeScript is the React analyst console. The whole thing comes up in one
`docker compose` stack (Keycloak, Postgres, yente/OpenSanctions, MinIO, Elasticsearch, and a few
optional services).

This guide is self-contained — you don't need any prior context to get a dev environment running,
run the checks, and open a pull request.

## Project status: pilot / alpha

This is a **pilot / alpha reference implementation**, not a production-ready product. It exists to
show *how* an open-source AML screening + case-management workflow can be wired together end to end.
Treat APIs, schemas, and screens as **subject to change**. Contributions that improve correctness,
clarity, test coverage, accessibility, and developer experience are especially welcome.

Two things every contributor should know up front:

- **Data licensing.** Development uses **OpenSanctions free data, which is CC-BY-NC 4.0
  (non-commercial)**. Any production or commercial use requires a paid OpenSanctions license or a
  commercial feed. Some bundled infrastructure (Elasticsearch, ArangoDB, Metabase, Redis 7.4+) also
  carries licenses that matter for resale. See [docs/LICENSING.md](docs/LICENSING.md) before doing
  anything beyond local evaluation.
- **Code license.** The application code is **Apache-2.0**. By contributing, you agree your
  contributions are provided under that license.

## Where to start

- New here? Read [README.md](README.md) for the quickstart and a tour of what's built, then
  [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the data flow.
- Running the stack? [docs/RUNBOOK.md](docs/RUNBOOK.md) has ports, the first-index wait, and
  troubleshooting.
- Want background on a design choice? The Architecture Decision Records live under
  [docs/architecture/decisions/](docs/architecture/decisions/).

### Good first issues

Browse the [issue tracker](https://github.com/k-sandhu/vannor/issues) and filter for the
**`good first issue`** label — these are scoped to be approachable without deep knowledge of the
codebase. Documentation fixes, small UI polish, added test cases, and accessibility improvements are
all great first contributions. If nothing is labelled yet, a focused bug fix or a test that covers
an untested path is always a good place to begin. When in doubt, open an issue to discuss before
investing in a large change.

## Setting up a dev environment

You need **Docker** (Docker Desktop or equivalent). To run the gateway tests outside Docker you also
need **[uv](https://github.com/astral-sh/uv)** (it provisions Python 3.12+ itself); for the UI tests
you need **Node 22**.

First, create your local environment file from the template:

```bash
cp .env.example .env        # PowerShell: Copy-Item .env.example .env
```

Adjust ports or passwords in `.env` if any defaults are already taken on your machine. The compose
project is named `vannor`, so it won't collide with other stacks on the same Docker daemon.

> **Heads up — the first boot is slow.** On first start, yente downloads and indexes the
> OpenSanctions dataset into Elasticsearch. This takes roughly **15–20 minutes** and is *not* a hang
> — watch progress in the yente logs. Screening returns 0 hits until indexing completes. See
> [docs/RUNBOOK.md](docs/RUNBOOK.md) for details and ways to narrow the dataset for faster iteration.

### Windows / PowerShell

A task runner script wraps the common compose commands (no `make` needed):

```powershell
./scripts/dev.ps1 up full      # screening + identity (Keycloak) + apps (gateway + UI)
./scripts/dev.ps1 health       # poll until services are green
./scripts/dev.ps1 smoke        # 401 without token -> get token -> /me -> screened hits
./scripts/dev.ps1 logs yente   # tail one service
./scripts/dev.ps1 down         # stop (keeps volumes)
```

Then open the analyst UI at **http://localhost:5173** and sign in with a demo user
(`analyst1` / `demo1234`; see the README for the full list).

### Linux / macOS / WSL

Use the `Makefile` targets:

```bash
make up-all      # bring up the full stack
make health      # poll yente + gateway healthchecks
make smoke       # screening smoke test (global + local list)
make test        # gateway unit tests
make down        # stop
```

### Working on the UI

```bash
cd apps/analyst_ui
npm install
npm run dev       # http://localhost:5173, proxies /api -> gateway
```

To run the UI without Keycloak, set `VITE_AUTH_ENABLED=false` (and `AUTH_ENABLED=false` on the
gateway).

> **Windows + OneDrive note:** npm sometimes fails to install platform-native binaries
> (rollup / lightningcss / tailwind oxide). If `npm install` or the build fails with a
> `Cannot find module @rollup/...` style error, build and test the UI in Docker instead:
> `docker compose --profile screening --profile identity --profile apps up -d analyst_ui`. The
> [RUNBOOK troubleshooting table](docs/RUNBOOK.md) lists the exact recovery steps.

## Running the checks (the fast gate)

Before opening a PR, run the same **fast gate** that CI runs. It needs no running stack and finishes
in seconds-to-minutes. It has four stages:

1. **smoke** — structural repo invariants (`tests/smoke/smoke.ps1`), no stack required.
2. **gateway** — FastAPI gateway unit tests (`uv run pytest -q`).
3. **ui** — React analyst UI unit tests (`npm ci && npm test`, i.e. vitest).
4. **compose** — `docker compose config` validates the compose file.

### Run it all at once

**Windows / PowerShell:**

```powershell
./scripts/verify.ps1            # full fast gate
./scripts/verify.ps1 -SkipUi   # skip vitest (e.g. node_modules broken under OneDrive)
```

CI runs this exact chain, so "green locally" predicts "green in CI."

### Run individual stages

On any platform you can run the stages directly:

```bash
# gateway unit tests
cd services/gateway && uv run pytest -q

# UI unit tests
cd apps/analyst_ui && npm ci && npm test

# compose validates
cp .env.example .env && docker compose config --quiet
```

### About the slower "live" checks

There is a separate, slower suite that exercises the gateway over real HTTP against a running stack
(`services/gateway/tests/test_integration.py`). It needs the full compose stack (yente +
Elasticsearch + Keycloak) and is **not** part of the fast gate or CI. Run it locally only when your
change touches live request behavior; otherwise the fast gate is sufficient for review.

## Coding conventions

- **Python everywhere on the backend.** New backend and tooling code is Python (FastAPI gateway,
  scripts, tests). The **only** JavaScript/TypeScript is the React analyst UI in
  `apps/analyst_ui`. Please don't introduce a second backend language. (See
  [ADR 0002](docs/architecture/decisions/0002-python-everywhere-backend.md).)
- **Gateway (Python):** Python 3.12+, managed with `uv`. Keep functions small and tested; the
  gateway suite is the source of truth for behavior. If you change the database schema in
  `app/models.py`, generate and commit a matching Alembic migration — a drift check fails the gate
  otherwise (see the migrations section of [docs/RUNBOOK.md](docs/RUNBOOK.md)).
- **UI (TypeScript/React):** React + Vite + Tailwind, tested with vitest. The console is
  bilingual (en/ar with RTL) — keep new user-facing strings in the i18n files rather than hardcoding
  them.
- **Tests are required.** Add or update tests alongside behavior changes so the fast gate covers
  them.
- **Secrets stay out of the repo.** Use `.env` (gitignored) for local values; never commit real
  credentials. The defaults in `.env.example` and the demo realm are dev-only.
- **Match the surrounding style.** Follow the existing structure and naming in the file you're
  editing rather than introducing a new pattern.

### Commit messages — Conventional Commits

Use [Conventional Commits](https://www.conventionalcommits.org/). The prefix communicates intent at
a glance:

- `feat:` — a new capability
- `fix:` — a bug fix
- `docs:` — documentation only
- `chore:` — tooling, deps, refactors with no behavior change

Examples:

```
feat(screening): add birth-date tolerance to the local list matcher
fix(ui): keep the case drawer scroll position on tab switch
docs: clarify the first-index wait in the runbook
```

Keep the subject line short and imperative; add a body when the *why* isn't obvious from the diff.

## Pull request workflow

1. **Open or find an issue first.** For anything non-trivial, file an issue (or comment on an
   existing one) so the change can be discussed before you build it. Link that issue from your PR.
2. **Branch** off `master`. Use a short, descriptive branch name (e.g.
   `fix/case-drawer-scroll` or `feat/birthdate-tolerance`).
3. **Make focused changes.** One logical change per PR is much easier to review than a grab-bag.
4. **Run the fast gate locally** (`./scripts/verify.ps1`, or the individual stages above) and make
   sure it passes before pushing.
5. **Open the PR against `master`** with a clear description:
   - what the change does and why,
   - how you verified it (which checks you ran),
   - a `Closes #123` / `Fixes #123` reference to the issue it addresses,
   - screenshots or short clips for UI changes.
6. **CI runs the fast gate** (smoke, gateway pytest, UI vitest, compose config) on every PR. Keep
   it green; push fixups as needed.
7. **Respond to review.** A maintainer will review; please address comments and keep the branch up
   to date with `master`.

Small, well-described, test-backed PRs get merged fastest.

## Filing issues

File issues on the [GitHub issue tracker](https://github.com/k-sandhu/vannor/issues). A good
report includes:

- **Bugs:** what you did, what you expected, what actually happened, and how to reproduce it
  (the smaller the repro, the better). Include relevant logs (`./scripts/dev.ps1 logs <service>`),
  your OS, and whether you're on the Windows/PowerShell or Docker path.
- **Features / proposals:** the problem you're trying to solve and, ideally, a sketch of the
  approach. For larger designs, expect the discussion to reference an ADR under
  [docs/architecture/decisions/](docs/architecture/decisions/).

### Security issues

Please **do not** open a public issue for a suspected security vulnerability. Instead, report it
privately to the maintainer (open a GitHub
[security advisory](https://github.com/k-sandhu/vannor/security/advisories) on the repo) so it
can be triaged before disclosure.

## Code of conduct

Be respectful and constructive. Assume good faith, keep discussions focused on the work, and help
make this a welcoming project for contributors of all backgrounds.

---

Thanks again for contributing — every fix, test, and doc improvement makes the pilot better.
