# 0016. Graph / network link analysis over a shared-counterparty graph (pure Python, not ArangoDB)

- Status: Accepted
- Date: 2026-06-24
- Deciders: AML platform team (issue #315)

## Context

The technical proposal's Monitoring Engine ("The Brain", Module C) promises a
**graph database to surface hidden links between accounts** — the commercial
"graph intelligence" / entity-network capability (the proposal names ArangoDB for
graph relationships and Quantexa/SymphonyAI as the bought equivalent). It is the
last unbuilt piece of Module C: the typology rules (structuring / velocity /
high-risk cross-border) and payment-party interdiction landed earlier (ADR 0007,
issue #295), but "graph analysis of hidden entity relationships" stayed ⬜
*planned*, with ArangoDB defined in `docker-compose.yml` as a **stub only**.

Two forces shape how to build it for the pilot:

1. **The data we actually have.** The proposal's evocative example is "shared
   devices / IPs", but this slice has no device/IP fields. What it *does* have is
   the customer master and the ingested transactions, each carrying a
   **counterparty**. That is a real relationship graph: two customers paying (or
   paid by) the **same counterparty** are linked even when they never transact
   with each other — a funnel / mule fan-out, the canonical hidden link an AML
   analyst wants surfaced.
2. **The mission.** AGENTS.md mandates *boring, observable, locally-runnable,
   license-clean*, and the repo has consistently realised the polyglot-stack
   modules in **pure Python over Postgres** at pilot scale rather than standing up
   each specialist datastore (monitoring is pure rules, not a rules engine; the
   cross-entity query is one SQL join, not a graph DB; analytics is server-computed,
   not ClickHouse). Standing up ArangoDB — a second stateful datastore to operate,
   back up, secure, and keep a dual-write in sync with — is a large, hard-to-reverse
   cost that the pilot's data volume does not justify.

## Decision

Implement graph / network link analysis as a **pure-Python, in-process graph over
the existing Postgres rows** — the *shared-counterparty graph* — not on ArangoDB.

- **Pure engine** (`app/graph.py`, no DB/IO, like `app/monitoring.py` /
  `app/risk_rating.py`): builds an undirected graph whose nodes are **customers**
  (internal accounts) and **counterparties** (external parties named on
  transactions), with a customer⇄counterparty edge per distinct pair aggregating
  the payments. Algorithms: connected components, BFS ego network, BFS shortest
  path, degree, **funnel detection** (a counterparty shared by ≥ N customers), and
  a transparent, banded **network risk score** (no opaque number — high on a
  funnel / sanctioned party / high-risk member / flagged link; medium on a
  shared-but-clean pair; the reasons are returned).
- **Orchestration** (`app/graph_repo.py`): loads customers + transactions +
  monitoring-alert context (flagged refs, sanctioned counterparty keys), builds
  the graph, and projects it to the API. **Migration-free** — every response is
  computed from existing rows; no schema change.
- **Read API** (`app/routers/network.py`, role-floored ADR 0008):
  `GET /network/overview` (counts + ranked networks), `GET /network/customers/{id}`
  (a customer's ego network + whole-network summary), `GET /network/path`
  (shortest connection between two entities), `GET /network/{id}` (a network by
  its stable, membership-derived id).
- **Active signal at ingest:** after the typology + interdiction + CTR work,
  `graph_repo.detect_and_alert_funnels` raises (or grows, de-duplicated per
  counterparty in-window) a **`shared_counterparty_network`** monitoring alert
  when a counterparty crosses the funnel threshold *and the batch contributed to
  it*. The alert is network-level (`customer_id` null; member refs in `detail`)
  and the count rides back on `IngestResult.networkAlerts`.
- **Analyst UI:** a **Network analysis** screen (Investigation group) — overview
  stats, a ranked networks list, a hand-rolled **SVG link-analysis graph**
  (deterministic radial layout, no chart-library dependency, tokens via `style`
  so both themes work), customer ego drill-in with a depth control, a connection
  **path finder**, and deep-links from customer nodes/rows to their profile.

Thresholds are config (`NETWORK_FUNNEL_MIN_CUSTOMERS` default 3, ego depth/cap,
load cap) — no magic numbers.

## Consequences

**Makes easy**
- The proposal's "graph" promise is realised and demonstrable on day one with
  `docker compose` + the seed data, with **zero new infrastructure** to operate
  and zero paid licenses.
- Link analysis is both **investigative** (the read API + UI) and **active** (the
  ingest funnel alert flows into the existing first-class Alert inbox / escalation
  / case machinery — no new disposition surface).
- The engine is pure and fully unit-tested in isolation (`tests/test_graph.py`),
  the orchestration + ingest behaviour through the HTTP surface
  (`tests/test_network.py`), and the UI via vitest — same test shape as every
  other module.

**Makes hard / what we now owe (follow-ups)**
- **Scale.** The whole linked book is built in process per request (and per
  ingest), bounded by `NETWORK_LOAD_LIMIT`. This is acceptable at pilot volumes;
  beyond them the build must move to a **windowed/incremental** computation, a
  cache, or a real graph store. The funnel detection at ingest rebuilds the graph
  each batch (noted like the interdiction #295 and CTR #302 per-ingest costs); the
  ARQ worker seam (`app/queue.py`) is where that work would move.
- **ArangoDB** remains the documented home if/when the graph outgrows Postgres or
  needs richer traversals (weighted paths, motifs, temporal graphs) — this ADR is
  *not* a decision never to use it; it is a decision not to pay its operational
  cost for the pilot. A future ADR would supersede this if the graph store lands.
- **Edge vocabulary.** Today the only relationship is the shared counterparty.
  Device/IP/address edges (the proposal's other examples) are additive once those
  fields exist on transactions/customers — the engine takes arbitrary edges.
- **Community detection** is just connected components today; modularity/louvain
  style clustering is a follow-up. Entity resolution (merging counterparty name
  variants beyond case/whitespace folding) is out of scope — it is Senzing's
  problem in the proposal's hybrid sourcing.
