# Security Policy

Thank you for helping keep **AML Platform** and its users safe.

## Project maturity — read this first

AML Platform is **alpha / pilot software**: a reference implementation meant for
evaluation, demos, and local development. **It is not hardened for production and is
not safe to deploy to the public internet as-is.** The default `docker compose` stack
ships with development conveniences (open ports, dev-only credentials, no TLS, single
node) that are deliberately insecure for the sake of a one-command local run.

**Deployers are responsible for hardening the platform before any real use.** See
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the hardening checklist (secrets
management, TLS, network isolation, rotating the dev-only credentials, datastore
security, backups/DR, and resource limits). Findings that simply restate the documented
dev-only defaults are **not** treated as vulnerabilities — see
[Out of scope](#out-of-scope) below.

## Supported versions

This is a single pre-1.0 line. Only the current alpha release line receives security
fixes; there are no long-term-support or back-ported branches.

| Version          | Supported          |
| ---------------- | ------------------ |
| `0.x` (alpha)    | :white_check_mark: |
| Older / unreleased | :x:              |

Security fixes land on the latest `0.x` line; please upgrade to the most recent commit
on the default branch before reporting.

## Reporting a vulnerability

**Please do not open a public GitHub issue, pull request, or discussion for a suspected
vulnerability.** Public disclosure before a fix is available puts other users at risk.

Report privately through one of these channels, in order of preference:

1. **GitHub private vulnerability reporting** (the primary channel). On this repository's
   [**Security** tab](https://github.com/k-sandhu/vannor/security/advisories), choose
   **Report a vulnerability**. This opens a private security advisory visible only to you and
   the maintainers.
   > **Maintainer setup:** enable *Private vulnerability reporting* (Settings → Code security &
   > analysis) before the repository is made public, so this channel is always available to reporters.
2. **Email** — a dedicated, monitored security contact address will be published here before the
   first public release. Until it is listed, please use GitHub private vulnerability reporting
   above; do not disclose a suspected vulnerability in a public issue or pull request.

To help us triage quickly, please include where you can:

- A description of the issue and the impact you believe it has.
- The component affected (gateway, analyst UI, a bundled service, a dependency, etc.)
  and the version / commit you tested.
- Steps to reproduce, a proof-of-concept, or a minimal test case.
- Any suggested remediation, if you have one.

## What to expect

- **Acknowledgement** within **3 business days** of your report.
- An initial assessment and a planned remediation path as soon as we have triaged the
  issue, with status updates as work progresses.
- **Coordinated disclosure:** we ask that you give us a reasonable opportunity to
  investigate and ship a fix before any public disclosure. We will work with you on
  disclosure timing and are happy to credit you in the advisory and release notes
  (or keep you anonymous if you prefer).

Because this is a volunteer-maintained pilot project, response and fix times are
best-effort and may be slower than for a commercial product. We appreciate your patience
and your discretion.

## Out of scope

The following are **known, documented characteristics of the development setup** — not
vulnerabilities — and reports limited to them will be closed with a pointer to
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md):

- **The shipped demo credentials are not secrets.** The dev users (`analyst1`,
  `manager1`, `auditor1`, `admin1`, all with password `demo1234`) and the default
  service/admin passwords for bundled infrastructure (Keycloak realm secrets, MinIO,
  Metabase, Grafana, Prometheus/metrics token, Postgres) exist purely to make the local
  stack runnable out of the box. **They must be rotated** — and the relevant surfaces
  locked down — **before any deployment**, as described in
  [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
- The default stack running over plain HTTP, binding to `localhost`, disabling
  datastore security (for example Elasticsearch `xpack.security`), or running Keycloak
  in `start-dev` mode. Configuring TLS, authentication, and network isolation is the
  deployer's responsibility.
- Vulnerabilities in third-party dependencies or bundled services
  (Keycloak, Postgres, Elasticsearch, yente/OpenSanctions, MinIO, Metabase, and the
  optional ArangoDB / Grafana / Loki / Redis components) that have no
  AML-Platform-specific exploit path. Please report those upstream; you are welcome to
  let us know so we can bump the affected version.

If you are unsure whether something is in scope, report it privately anyway and we will
help you figure it out.

## Disclosure of fixed issues

Once a fix is released, we will publish a GitHub Security Advisory describing the issue,
affected versions, and remediation, and credit the reporter where appropriate.
