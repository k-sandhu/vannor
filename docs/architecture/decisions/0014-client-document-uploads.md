# 0014. Client/KYC document uploads (customer + case)

- Status: Accepted
- Date: 2026-06-18
- Deciders: platform team

## Context

Analysts need to attach and review KYC / evidence documents — passport, national ID,
proof-of-address scans (PDF / JPEG / PNG) — when judging a customer's suitability and when
investigating a case. Before this change the platform had **no per-record document store**: the only
file-upload path was the watchlist bulk-CSV import (MinIO provenance, [ADR 0005](0005-minio-object-storage-and-managed-watchlist.md)).
Transaction ingest is JSON. So an analyst could not look at a customer's actual documents.

Forces:

- The same upload/list/view behaviour is wanted on **two** owners (customer + case). Duplicating a
  table, repo, endpoints and a UI per owner roughly doubles the surface for no behavioural gain.
- Object storage already exists (MinIO via `ObjectStorage`) and the immutable per-record audit
  pattern already exists (`CustomerEvent` / `CaseEvent`).
- The UI authenticates every call with a Keycloak bearer token through the gateway. Any download
  path must stay behind the gateway's role floor; MinIO runs on the internal compose network and is
  not browser-reachable.
- KYC documents are sensitive: declared content-types are spoofable, and destroying evidence breaks
  the audit invariant.

## Decision

1. **One polymorphic `documents` table** (migration `0007_documents`) with `owner_type`
   (`customer` | `case`) + `owner_id`, indexed — not two FK tables. A shared `document_repo` and a
   single reusable `DocumentsPanel` React component serve both attach points; the endpoints are thin
   per-owner wrappers (`/customers/{id}/documents*`, `/cases/{id}/documents*`). Trade-off: no FK
   `ondelete` cascade — accepted because customers and cases are **never hard-deleted** here, so the
   audit trail can never cascade away.

2. **Reuse `CustomerEvent` / `CaseEvent` for audit** (new `type="document"`), not a new audit table —
   the owner already has a rendered timeline, so the upload shows up inline with onboarding /
   screening / decision (customer) or the decision log (case).

3. **Stream bytes through the gateway, not presigned URLs.** Download fetches the object behind
   `require_user_role` and returns it with `Content-Disposition: inline` so the UI can preview PDFs
   (`<iframe>`) and images (`<img>`) via a bearer-fetched blob URL. A presigned MinIO URL would
   bypass RBAC, leak into history/referer/logs for its TTL, and point at an unreachable internal
   host. The 10 MB cap keeps a single buffered response safe. The download response hardens the
   serving of attacker-controlled bytes: the (user-supplied) filename is emitted via **RFC 6266**
   (ASCII `filename=` fallback + percent-encoded `filename*=UTF-8''…`, so a quote can't break the
   header and a non-ASCII/Arabic name doesn't 500), plus `X-Content-Type-Options: nosniff` and a
   restrictive `Content-Security-Policy` on the document response.

4. **Validate by magic-byte sniff**, not the client's declared `Content-Type`. Accept only PDF /
   JPEG / PNG; reject content that isn't an allowed type or whose declared type contradicts the
   sniffed bytes; persist the validated type. `doc_type` ∈ {passport, id, proof_of_address, other}.

5. **Append-only: no delete endpoint.** Any analyst role (`analyst_l1`/`manager_l2`/`auditor`/
   `admin`) may upload and view; `ingest` (machine feed role) is rejected. Every upload writes an
   audit event and a `sha256`.

## Consequences

- **Easy:** one place to evolve document behaviour for both owners; documents inherit the existing
  storage, audit and auth machinery; the UI tab/section drops into both the customer profile hub and
  the case brief.
- **Hard / owed:** no FK referential integrity on the owner link (guarded in code via an owner-exists
  check + a tenancy check on download). Buffered downloads assume small files — above ~10 MB this
  should move to a streaming `get_object` generator with HTTP range support.
- **Out of scope (pilot):** **antivirus / malware scanning** — a production deployment must route
  uploads through an AV/sandbox before persisting. No hard-delete or manager "archive" (a soft
  `status` flag was considered and deferred). No thumbnailing, OCR, or document classification.
