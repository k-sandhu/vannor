# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The project is pre-1.0
(`0.x`): the API, schema, and feature surface may change between releases.

## [Unreleased]

The first tagged public release will be **`v0.1.0-alpha`**. It comprises the initial open-source
pilot — a vertical slice of an on-premise anti-money-laundering platform:

### Added
- Sanctions **screening** via yente + OpenSanctions free (non-commercial) data, plus a manageable
  **custom local watchlist** (CRUD + bulk CSV upload, immutable change log).
- **Case management** (state machine + maker-checker + immutable audit), **customer master** with an
  onboarding screening gate, **transaction monitoring** (structuring / velocity / high-risk-country
  typologies → **alerts**), **history**, and **analytics**.
- A **FastAPI gateway** with Keycloak JWT auth and a business-role floor, and a **React/TypeScript
  analyst console** (en/ar, RTL).
- A read-only conversational **assistant** (OpenAI-compatible provider adapter), graph/network link
  analysis, configurable monitoring rules with dry-run simulation, SAR/CTR reporting, and document
  uploads.
- One-command **Docker Compose** stack, Alembic migrations, and architecture decision records (ADRs).
- Open-source project files: `LICENSE` (Apache-2.0), `NOTICE`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`,
  `SECURITY.md`, and the `docs/KNOWN_LIMITATIONS.md` / `docs/DEPLOYMENT.md` guides.

> **Pilot / alpha** — a reference implementation, **not production-ready**. See
> [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) and [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

[Unreleased]: https://github.com/k-sandhu/vannor/commits/master
