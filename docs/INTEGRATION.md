# INTEGRATION — getting data into the platform

Last reviewed: 2026-06-18

The integrator guide for the gateway's data feeds ([ADR 0008](architecture/decisions/0008-admin-user-lifecycle-and-service-account-ingest.md)).
Everything goes through the **gateway REST API** — there is no direct database access and
(deliberately) **no streaming intake yet**: no webhooks, no Kafka, no message bus. Feeds are
batch JSON/CSV over HTTP. Production-grade connector health checks, Core-Banking / ISO 20022
feed adapters, and async ingest workers remain backlog items.

An admin-facing summary of this guide lives **in the console** under
**Administration → Data integration** (admin role required), including a manual
transaction-ingest fallback for demos and QA. Production feeds should still use
the `core-ingest` service-account flow below.

In the examples below, `$GATEWAY` is the gateway base URL (dev stack default:
`http://localhost:8080`, this repo's remapped dev `.env` uses `:8090`) and `$KEYCLOAK` the
Keycloak base URL (default `http://localhost:8081`).

## Authentication

Every data route requires a Keycloak JWT (`/health` is the only open route). Two ways to get one:

**People (console / scripts acting as a person)** sign in through the analyst UI (OIDC + PKCE).
For scripting, the dev realm also allows the password grant on `analyst-ui` (dev only; disable it
before any real deployment):

```bash
TOKEN=$(curl -s -X POST $KEYCLOAK/realms/aml-demo/protocol/openid-connect/token \
  -d grant_type=password -d client_id=analyst-ui \
  -d username=analyst1 -d password=demo1234 | jq -r .access_token)
```

**Systems (core banking, nightly jobs)** use the `core-ingest` **service account**
(client-credentials grant). Its token carries the realm role `ingest`, which is accepted on the
three feed endpoints below **and nothing else** — least privilege, enforced server-side with
negative tests. The dev secret is `core_ingest_dev_secret` (realm import, `# DEV ONLY` tier —
rotate for any real deployment):

```bash
TOKEN=$(curl -s -X POST $KEYCLOAK/realms/aml-demo/protocol/openid-connect/token \
  -d grant_type=client_credentials -d client_id=core-ingest \
  -d client_secret=$CORE_INGEST_CLIENT_SECRET | jq -r .access_token)
```

Error semantics across all feeds: `401` missing/invalid token · `403` role not allowed on this
route · `422` payload validation failed · `413` batch/file too large · `502` the screening engine
(yente) is unreachable · `503` a backing store (e.g. MinIO) is down.

## Feed 1 — Customers (onboarding gate)

`POST /customers` — one call per customer. The subject is **screened before the record is
created**: a screening failure blocks onboarding (502 — no customer without a decision), a clean
subject auto-activates, and a flagged subject stays `pending` (+ an alert) until a manager
activates/rejects it (`POST /customers/{id}/decision`, manager-only). Idempotent per name —
re-posting an existing name returns the existing customer.

```bash
curl -s -X POST $GATEWAY/customers \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"Sample Customer","schema":"Person","nationality":"gb","branch":"Capital Central","birthDate":"1981-03-02"}'
```

Response: the customer record (camelCase) incl. `status` (`active`|`pending`), `risk`,
`riskScore` and `screeningRunId`. There is no bulk customer endpoint — loop and POST
until a dedicated feed adapter is added.

## Feed 2 — Transactions (monitoring feed)

`POST /transactions` — a JSON **array**, max **10,000 rows** per call
(`TRANSACTION_INGEST_MAX_ROWS`). Rows are **idempotent per `ref`** (your source-system id), so
re-sending a batch after a timeout is safe — duplicates are counted, not re-stored. Monitoring
typologies (structuring / velocity / high-risk cross-border) run on ingest and raise alerts.

```bash
curl -s -X POST $GATEWAY/transactions \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '[{"ref":"CBS-2026-000123","customerId":"CUST-0007","ts":1765290000000,
        "amount":9500,"currency":"USD","direction":"credit","channel":"cash",
        "counterpartyName":"Sample Exchange","counterpartyCountry":"AE"}]'
```

Response: `{batchId, received, stored, duplicates, unmatched, alertsCreated, alerts[]}`.
`customerId` accepts a customer `ref` (e.g. `CUST-0007`) or internal id; unmatched ids are stored
unlinked and counted in `unmatched`.

The analyst console's **Transaction monitoring** screen is read-only: it lists and filters stored
transactions but does not expose ingest controls. Manual JSON ingest for test/demo batches is under
**Administration → Data integration** and validates a pasted or uploaded JSON array before posting
the same `POST /transactions` payload.

`GET /transactions` returns the monitoring ledger. It supports:

- `customerId` (internal id, resolved by the UI from customer ref/name)
- `date_from` / `date_to` (epoch-ms transaction timestamp range)
- `direction` (`credit` / `debit`)
- `channel` (`cash` / `wire` / `transfer` / `atm` / `card`)
- `min_amount`
- `country` (counterparty country code, case-insensitive)

Each transaction row includes `alertIds[]`, populated from monitoring alerts whose
`detail.txnRefs` names that transaction `ref`; the UI uses this to flag linked rows and jump to the
source alert/case context.

## Feed 3 — Watchlist (bulk CSV)

`POST /watchlist/import?commit=false|true` — multipart upload, max **5 MB / 5,000 rows**.
**Manager-gated** (`manager_l2`/`admin` — not available to `ingest`). Always run the dry-run
first; it returns a per-row preview (valid / rejected / duplicate) without writing. Every upload
(dry-run or commit) is archived to MinIO for provenance; commits write one append-only
`WatchlistChange` audit row per change. Headers are mapped case-insensitively
(`name, schema, birthDate, nationality, aliases, topics, notes, id`); a template is downloadable
on the console's Watchlist screen.

```bash
curl -s -X POST "$GATEWAY/watchlist/import?commit=false" \
  -H "Authorization: Bearer $TOKEN" -F "file=@local_watchlist.csv"
```

Note: until the dynamic-feed work lands, managed-watchlist edits do **not** yet change what yente
screens against (the live index reads the static
`infra/yente/local_blacklist.json`).

## Feed 4 — Ad-hoc screening

`POST /screen` — screen a single subject against the combined dataset
(`all` = OpenSanctions `default` + `demo_local_blacklist`). Every run is recorded to History
(best-effort — persistence never fails the screen).

```bash
curl -s -X POST $GATEWAY/screen \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"Demo Watchlist Person","entity_schema":"Person","limit":10,"source":"batch"}'
```

## Client/KYC documents (customer + case)

Attach KYC / evidence files to a **customer** or a **case** so an analyst can review them
(ADR 0014). Same shape for both owners — swap `customers` for `cases`:

- `POST /{customers|cases}/{id}/documents` — multipart upload: `file` + `doc_type`
  (`passport|id|proof_of_address|other`). Accepts **PDF / JPEG / PNG only**, **≤10 MB**; the declared
  content-type is verified against the file's magic bytes (a mismatch or unsupported type is rejected
  `415`; oversize `413`; bad `doc_type` `422`). Any analyst role may upload (`ingest` is rejected);
  uploads are **append-only** (no delete) and audited on the owner.
- `GET /{customers|cases}/{id}/documents` — list metadata (newest first; the storage key is never
  returned).
- `GET /{customers|cases}/{id}/documents/{docId}` — stream the bytes (`Content-Disposition: inline`)
  behind the auth role floor — **not** a presigned URL.

```bash
curl -s -X POST "$GATEWAY/customers/$CUST_ID/documents" \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@passport.pdf" -F "doc_type=passport"
```

**Gap (pilot):** uploads are **not** virus/malware-scanned — a production deployment must route them
through an AV/sandbox before persisting.

## API reference

- OpenAPI schema: `GET $GATEWAY/openapi.json` (also reachable through the UI proxy at
  `/api/openapi.json`).
- Interactive docs (Swagger UI): `$GATEWAY/docs` · ReDoc: `$GATEWAY/redoc`.

## Who can call what (role matrix, feeds only)

| Route | analyst_l1 / auditor | manager_l2 / admin | ingest (service account) |
|---|---|---|---|
| `POST /screen` | ✅ | ✅ | ✅ |
| `POST /customers` | ✅ | ✅ | ✅ |
| `POST /transactions` | ✅ | ✅ | ✅ |
| `POST /watchlist/import` | ❌ 403 | ✅ | ❌ 403 |
| everything else (cases, alerts, reads…) | ✅ (mutations vary) | ✅ | ❌ 403 |

A token with none of the known roles is rejected (403) on every data route — authentication alone
is not enough (ADR 0008).
