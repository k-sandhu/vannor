# LICENSING — read before wiring any production data

> **Bottom line:** everything in this repo runs in **development** with **zero paid licenses**.
> Moving to **production at a bank is commercial use** and changes the picture for several
> components — both the *data* (OpenSanctions / Dow Jones) and a few of the *engines*. Get the
> items in [§5 Human action items](#5-human-action-items) priced and confirmed before go-live.

---

## 1. The data is the main gate

### OpenSanctions data — FREE for non-commercial use ONLY
- The **yente engine code is MIT** — free to use, modify, redistribute.
- The **OpenSanctions dataset** that yente indexes is licensed **CC-BY-NC 4.0: non-commercial
  use only.** Development, evaluation, and demos are fine. **A bank operating it in production is
  commercial use and is NOT covered by the free license.**
- **Production options:**
  1. **OpenSanctions commercial license** — provides a delivery token + a *commercial* manifest.
     In `.env`, `OPENSANCTIONS_DELIVERY_TOKEN` stays **empty in dev** and is only set against the
     commercial manifest. `# BLOCKED ON CONTRACT`.
  2. An **alternative commercial feed** (Dow Jones, Refinitiv/LSEG World-Check) — separate contract.
- **Coverage caveat for compliance:** OpenSanctions PEP data is substantially **Wikidata-derived**.
  Compliance must confirm PEP + sanctions coverage is adequate for **the local supervisory authority**
  obligations before relying on it.

### Dow Jones — commercial contract + credentials required. DO NOT WIRE.
- Needs a signed contract and SFTP credentials. **Not wired in this repo.**
- The intended delta-ingestion interface and `DOWJONES_SFTP_*` placeholders are marked
  `# BLOCKED ON CONTRACT` in `.env.example`. Implement only after a contract is in hand.

---

## 2. Engine / infrastructure licenses (the part teams usually miss)

The strategic pitch for this build is "open-source → no lock-in → potentially **re-license** to
other banks." That resale angle makes the *component* licenses matter, not just the data. Summary:

| Component | License | Dev use | Production self-host | Redistribute / resell as product |
|---|---|---|---|---|
| **yente** | MIT | ✅ | ✅ | ✅ |
| **FastAPI / httpx / Pydantic / ARQ / uvicorn** | MIT/BSD | ✅ | ✅ | ✅ |
| **Keycloak** | Apache-2.0 | ✅ | ✅ | ✅ |
| **PostgreSQL** | PostgreSQL (BSD-like) | ✅ | ✅ | ✅ |
| **Elasticsearch** | **SSPL / Elastic License v2** (not Apache since 7.11) | ✅ | ✅ (free Basic tier) | ⚠️ cannot offer ES *as a managed service*; bundling in an on-prem product is generally OK — review ELv2 |
| **ArangoDB 3.12 CE** | **BUSL-1.1** (not classic OSS) | ✅ | ✅ internal | ⚠️ BUSL restricts offering it as a competing managed service; converts to Apache-2.0 after the change date. Review before reselling. |
| **ClickHouse** | Apache-2.0 | ✅ | ✅ | ✅ |
| **Redis 7** | BSD (≤7.2) / **RSALv2+SSPL** (7.4+) | ✅ | ✅ | ⚠️ if on 7.4+, dual SSPL/RSAL applies — or use **Valkey** (BSD fork) for a clean OSS path |
| **Metabase** (OSS edition) | **AGPL-3.0** | ✅ | ✅ | ⚠️ AGPL network-copyleft: distributing a modified hosted version triggers source-disclosure. Unmodified self-host is fine. |
| **MinIO** (object storage) | **AGPL-3.0** | ✅ | ✅ | ⚠️ AGPL network-copyleft (same shape as Metabase): unmodified self-host is fine; offering a modified MinIO-backed service triggers source-disclosure. Alternatives if that's a concern: an Apache-2.0 S3 gateway (e.g. SeaweedFS) or a managed S3. Used here only for watchlist CSV upload provenance. |
| **Prometheus / Grafana Alloy / prometheus-client** | Apache-2.0 | ✅ | ✅ | ✅ |
| **Grafana OSS / Loki** (observability, ADR 0010) | **AGPL-3.0** | ✅ | ✅ | ⚠️ AGPL network-copyleft (same shape as Metabase/MinIO): unmodified self-host is fine. Side-car observability only — the product does not embed or modify them; swappable for any Prometheus/Loki-compatible UI if resale terms require. |

**Takeaways**
- **Clean to redistribute:** yente, the Python stack, Keycloak, PostgreSQL, ClickHouse.
- **Review before any resale / managed-service offering:** Elasticsearch (SSPL/ELv2),
  ArangoDB (BUSL), Redis 7.4+ (consider Valkey), Metabase (AGPL), **MinIO (AGPL)**,
  **Grafana OSS + Loki (AGPL — side-car observability, unmodified self-host)**.
- None of these block **internal on-prem production** for the pilot institution itself; they constrain the
  "re-license to other banks as a product" ambition. Flag to legal early.

---

## 3. What is safe to do in dev (this repo)
- Run yente on the **free OpenSanctions default data**. No token.
- Add a **local custom watchlist** (`infra/yente/local_blacklist.json`) of **fake** entities.
- Build, demo, and evaluate the full screening flow.

## 4. What is explicitly NOT done here
- ❌ No OpenSanctions **commercial** manifest/token wiring.
- ❌ No Dow Jones / Refinitiv wiring.
- ❌ No real customer data. Local watchlist entities are fabricated and labelled `FAKE DEMO`.

## 5. Human action items
- [ ] Get a quote for an **OpenSanctions commercial license** (delivery token + commercial manifest).
- [ ] Get a quote for **Dow Jones** (and/or Refinitiv World-Check) as an alternative/parallel feed.
- [ ] Compliance: confirm **PEP + sanctions coverage adequacy for the regulator** (note Wikidata-derived PEPs).
- [ ] Legal: review **Elasticsearch (SSPL/ELv2), ArangoDB (BUSL), Redis (7.4+), Metabase (AGPL),
      MinIO (AGPL)** against the intended **resale / multi-bank** distribution model. Decide
      Redis-vs-Valkey and whether MinIO's AGPL is acceptable or should be swapped for an Apache-2.0
      object store.

> License notes here are an engineering summary for planning, **not legal advice**. Verify current
> license terms with each vendor/project and with counsel before any procurement or distribution.
