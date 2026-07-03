"""ORM models for screening history, cases and the immutable audit trail.

Timestamps are epoch-milliseconds (``BigInteger``) to match the analyst UI's
time model and to stay portable across SQLite (dev/test) and Postgres (compose).
JSON columns use SQLAlchemy's generic ``JSON`` type (json on Postgres, text on
SQLite).
"""

from __future__ import annotations

import time
import uuid

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base


def new_id() -> str:
    return uuid.uuid4().hex


def now_ms() -> int:
    return int(time.time() * 1000)


class ScreeningRun(Base):
    """One screening request + its ranked result summary (Module A history)."""

    __tablename__ = "screening_runs"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    source: Mapped[str] = mapped_column(String(16), default="adhoc")  # adhoc | batch
    user: Mapped[str] = mapped_column(String(128), default="")

    subject_name: Mapped[str] = mapped_column(String(512))
    entity_schema: Mapped[str] = mapped_column(String(64), default="Person")
    dataset: Mapped[str] = mapped_column(String(64), default="all")
    birth_date: Mapped[str | None] = mapped_column(String(64), nullable=True)
    nationality: Mapped[str | None] = mapped_column(String(64), nullable=True)

    total: Mapped[int] = mapped_column(Integer, default=0)
    top_score: Mapped[float] = mapped_column(Float, default=0.0)
    top_risk: Mapped[str] = mapped_column(String(8), default="low")  # high|medium|low
    # Captured hits for later review (capped on write).
    hits: Mapped[list] = mapped_column(JSON, default=list)


class Case(Base):
    """An alert/case opened from a screening hit (Module D)."""

    __tablename__ = "cases"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    seq: Mapped[int] = mapped_column(Integer, unique=True)
    ref: Mapped[str] = mapped_column(String(32), unique=True, index=True)
    created_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    updated_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms)

    subject_name: Mapped[str] = mapped_column(String(512))
    subject_query: Mapped[dict] = mapped_column(JSON, default=dict)
    screening_run_id: Mapped[str | None] = mapped_column(String(32), nullable=True, index=True)

    entity_id: Mapped[str] = mapped_column(String(256), index=True)
    entity_caption: Mapped[str] = mapped_column(String(512))
    entity_schema: Mapped[str | None] = mapped_column(String(64), nullable=True)
    score: Mapped[float] = mapped_column(Float, default=0.0)
    risk: Mapped[str] = mapped_column(String(8), default="low")
    datasets: Mapped[list] = mapped_column(JSON, default=list)
    topics: Mapped[list] = mapped_column(JSON, default=list)

    status: Mapped[str] = mapped_column(String(16), default="open", index=True)
    assignee: Mapped[str] = mapped_column(String(128), default="")
    opened_by: Mapped[str] = mapped_column(String(128), default="")

    events: Mapped[list[CaseEvent]] = relationship(
        back_populates="case",
        order_by="CaseEvent.ts",
        cascade="all, delete-orphan",
        lazy="selectin",
    )


class WatchlistEntry(Base):
    """A managed entry in the custom local watchlist (Module B "The Shield").

    Postgres is the source of truth for the managed list. Entries are seeded
    from ``infra/yente/local_blacklist.json`` on first startup. Until M2 wires a
    dynamic yente feed, editing these does not change live screening (yente still
    reads the static file) — see ADR 0005.
    """

    __tablename__ = "watchlist_entries"

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    schema_: Mapped[str] = mapped_column("schema", String(32), default="Person")
    name: Mapped[str] = mapped_column(String(512))
    aliases: Mapped[list] = mapped_column(JSON, default=list)
    birth_date: Mapped[str | None] = mapped_column(String(64), nullable=True)
    nationality: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Bank-grade identifiers (optional; names mirror the FtM property vocabulary).
    id_number: Mapped[str | None] = mapped_column(String(128), nullable=True)
    passport_number: Mapped[str | None] = mapped_column(String(128), nullable=True)
    registration_number: Mapped[str | None] = mapped_column(String(128), nullable=True)
    address: Mapped[str | None] = mapped_column(String(512), nullable=True)
    topics: Mapped[list] = mapped_column(JSON, default=list)
    notes: Mapped[str | None] = mapped_column(String(2000), nullable=True)

    status: Mapped[str] = mapped_column(String(16), default="active", index=True)  # active|inactive
    source: Mapped[str] = mapped_column(String(64), default="manual")  # manual | csv:<batchId>

    created_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    created_by: Mapped[str] = mapped_column(String(128), default="")
    updated_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms)
    updated_by: Mapped[str] = mapped_column(String(128), default="")


class WatchlistChange(Base):
    """Immutable, append-only audit entry for a watchlist mutation (Module H).

    Covers create / update / deactivate / bulk-import. There is no update or
    delete path — this is the record of who changed the watchlist, when.
    """

    __tablename__ = "watchlist_changes"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    entry_id: Mapped[str] = mapped_column(String(64), index=True)
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    actor: Mapped[str] = mapped_column(String(128), default="")
    type: Mapped[str] = mapped_column(String(16))  # created|updated|deactivated|imported
    batch_id: Mapped[str | None] = mapped_column(String(32), nullable=True, index=True)
    detail: Mapped[dict] = mapped_column(JSON, default=dict)


class WatchlistImport(Base):
    """One bulk-CSV import batch (provenance for Module B uploads).

    The raw uploaded file and a normalized result manifest are kept in MinIO;
    this row indexes the batch and its outcome counts.
    """

    __tablename__ = "watchlist_imports"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    actor: Mapped[str] = mapped_column(String(128), default="")
    filename: Mapped[str] = mapped_column(String(512), default="")
    file_key: Mapped[str] = mapped_column(String(512), default="")
    committed: Mapped[bool] = mapped_column(Boolean, default=False)
    total_rows: Mapped[int] = mapped_column(Integer, default=0)
    valid: Mapped[int] = mapped_column(Integer, default=0)
    rejected: Mapped[int] = mapped_column(Integer, default=0)
    duplicates: Mapped[int] = mapped_column(Integer, default=0)


class CaseEvent(Base):
    """Immutable, append-only audit entry for a case (Module H).

    Covers creation, status transitions, notes and re-assignment. There is no
    update/delete path — the decision log is the record of who did what, when.
    """

    __tablename__ = "case_events"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    case_id: Mapped[str] = mapped_column(ForeignKey("cases.id", ondelete="CASCADE"), index=True)
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    actor: Mapped[str] = mapped_column(String(128), default="")
    type: Mapped[str] = mapped_column(String(16))  # created | status | note | assign | document | sar
    from_status: Mapped[str | None] = mapped_column(String(16), nullable=True)
    to_status: Mapped[str | None] = mapped_column(String(16), nullable=True)
    text: Mapped[str | None] = mapped_column(String(2000), nullable=True)
    is_system: Mapped[bool] = mapped_column(Boolean, default=False)

    case: Mapped[Case] = relationship(back_populates="events")


class AdminEvent(Base):
    """Immutable, append-only audit entry for a user-lifecycle action (ADR 0008).

    Covers onboarding a user, disabling/enabling (offboarding), and role
    changes. Append-only — no update/delete path. The integer primary key is
    deliberate: it gives the audit log a total order even within one
    millisecond (uuid keys don't), and nothing references these rows.
    Never stores credentials — ``detail`` holds roles/email only.
    """

    __tablename__ = "admin_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    actor: Mapped[str] = mapped_column(String(128), default="")
    action: Mapped[str] = mapped_column(String(32))  # user_created|user_disabled|user_enabled|roles_set
    target_username: Mapped[str] = mapped_column(String(128), default="")
    target_id: Mapped[str] = mapped_column(String(64), default="")
    detail: Mapped[dict] = mapped_column(JSON, default=dict)


class Customer(Base):
    """A bank customer (Module D / onboarding gate, ADR 0007).

    The customer master the console's Customers list, Onboarding Gate and
    per-customer risk mix are built on. A customer is screened at onboarding and
    cannot be ``active`` without a screening decision — see ``customer_repo``.
    """

    __tablename__ = "customers"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    seq: Mapped[int] = mapped_column(Integer, unique=True)
    ref: Mapped[str] = mapped_column(String(32), unique=True, index=True)
    created_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    updated_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms)

    name: Mapped[str] = mapped_column(String(512))
    schema_: Mapped[str] = mapped_column("schema", String(32), default="Person")  # Person|Company
    nationality: Mapped[str | None] = mapped_column(String(64), nullable=True)
    branch: Mapped[str] = mapped_column(String(128), default="")
    birth_date: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Bank-grade identifiers captured at onboarding (all optional).
    id_number: Mapped[str | None] = mapped_column(String(128), nullable=True)
    passport_number: Mapped[str | None] = mapped_column(String(128), nullable=True)
    registration_number: Mapped[str | None] = mapped_column(String(128), nullable=True)
    address: Mapped[str | None] = mapped_column(String(512), nullable=True)

    # Effective CDD risk band. Since issue #290 (R1) this is the **factor-based
    # rating engine's** output (``risk_rating.rate_customer``), NOT the top
    # sanctions-match score — a clean high-risk-geography customer can rate
    # medium/high and a lone false-positive match no longer inflates risk.
    # ``risk_score`` is the engine's 0..100 factor score. A manual manager
    # override (``risk_override_band``) supersedes the computed band for display,
    # but the computed value is retained. Status lifecycle: pending ->
    # active|rejected|inactive.
    risk: Mapped[str] = mapped_column(String(8), default="low")  # high|medium|low|unscored
    risk_score: Mapped[float] = mapped_column(Float, default=0.0)
    # Transparent rationale behind the computed rating: the list of factors the
    # engine produced (key/label/weight/contribution/detail). JSON, defaulted to
    # [] so existing rows backfill. Display + audit context (issue #290).
    risk_factors: Mapped[list] = mapped_column(JSON, default=list)
    # Manual manager override (maker-checker). When set it supersedes the computed
    # band; both are retained. ``risk_override_band`` null → no override in force.
    risk_override_band: Mapped[str | None] = mapped_column(String(8), nullable=True)
    risk_override_by: Mapped[str | None] = mapped_column(String(128), nullable=True)
    risk_override_ts: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    risk_override_rationale: Mapped[str | None] = mapped_column(String(2000), nullable=True)
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)

    # Onboarding screening linkage (the gate: no active customer without a screen).
    screening_run_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    screened_ts: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    # KYC / EDD fields (issue #269, Track D2). Additive, nullable/defaulted — they
    # power the Workbench suitability header (review recency, why-flagged, EDD
    # completeness). NOT a rating engine: ``risk_reasons`` is display context
    # seeded from screening hit topics; the risk band still comes from the
    # onboarding screen (the R1 rating-engine fix is a separate epic).
    kyc_review_ts: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    next_review_ts: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    risk_reasons: Mapped[list] = mapped_column(JSON, default=list)
    # Source-of-funds / source-of-wealth review state: unknown|provided|verified|missing.
    sof_status: Mapped[str] = mapped_column(String(16), default="unknown")
    sow_status: Mapped[str] = mapped_column(String(16), default="unknown")
    occupation: Mapped[str | None] = mapped_column(String(256), nullable=True)
    business_activity: Mapped[str | None] = mapped_column(String(256), nullable=True)
    expected_monthly_turnover: Mapped[float | None] = mapped_column(Float, nullable=True)
    expected_currencies: Mapped[list] = mapped_column(JSON, default=list)

    created_by: Mapped[str] = mapped_column(String(128), default="")

    events: Mapped[list[CustomerEvent]] = relationship(
        back_populates="customer",
        order_by="CustomerEvent.ts",
        cascade="all, delete-orphan",
        lazy="selectin",
    )
    # Effective-dated risk-rating history (issue #290) — append-only.
    risk_ratings: Mapped[list[CustomerRiskRating]] = relationship(
        back_populates="customer",
        order_by="CustomerRiskRating.ts",
        cascade="all, delete-orphan",
        lazy="selectin",
    )


class CustomerEvent(Base):
    """Immutable, append-only audit entry for a customer (Module H, ADR 0007).

    Covers onboarding creation, the screening decision, and the maker-checker
    activate/reject disposition. Append-only — no update/delete path.
    """

    __tablename__ = "customer_events"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    customer_id: Mapped[str] = mapped_column(
        ForeignKey("customers.id", ondelete="CASCADE"), index=True
    )
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    actor: Mapped[str] = mapped_column(String(128), default="")
    # created | screened | decision | note | document | kyc | risk_rating
    type: Mapped[str] = mapped_column(String(16))
    from_status: Mapped[str | None] = mapped_column(String(16), nullable=True)
    to_status: Mapped[str | None] = mapped_column(String(16), nullable=True)
    text: Mapped[str | None] = mapped_column(String(2000), nullable=True)
    is_system: Mapped[bool] = mapped_column(Boolean, default=False)

    customer: Mapped[Customer] = relationship(back_populates="events")


class CustomerRiskRating(Base):
    """An effective-dated, append-only customer risk-rating record (issue #290).

    Every rating the customer receives — the engine-computed rating at onboarding
    (``source="computed"``) and every manager override (``source="override"``) —
    is recorded here so a past rating is reconstructable point-in-time (FATF R.10
    governance). Append-only: there is no update/delete path. The customer's live
    ``risk``/``risk_score``/``risk_factors`` columns are the *current* projection;
    this table is the history behind them.
    """

    __tablename__ = "customer_risk_ratings"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    customer_id: Mapped[str] = mapped_column(
        ForeignKey("customers.id", ondelete="CASCADE"), index=True
    )
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    source: Mapped[str] = mapped_column(String(16))  # computed | override
    band: Mapped[str] = mapped_column(String(8))  # high | medium | low
    score: Mapped[float] = mapped_column(Float, default=0.0)  # 0..100 factor score
    factors: Mapped[list] = mapped_column(JSON, default=list)
    actor: Mapped[str] = mapped_column(String(128), default="")
    rationale: Mapped[str | None] = mapped_column(String(2000), nullable=True)

    customer: Mapped[Customer] = relationship(back_populates="risk_ratings")


class Document(Base):
    """A KYC / evidence document attached to a customer OR a case.

    The raw bytes live in MinIO (bucket ``client-documents``); this row is the
    metadata + provenance link. Uploading appends an immutable
    ``CustomerEvent``/``CaseEvent`` of ``type="document"`` so the audit trail is
    the record of who attached what, when (Module H invariant). Append-only —
    there is no update or delete path.

    The owner is polymorphic (``owner_type`` = ``customer`` | ``case``) rather
    than two FK tables, so one model/repo/migration serves both attach points.
    The trade-off is no FK ``ondelete`` cascade — acceptable because customers
    and cases are never hard-deleted in this system (see ADR 0014).
    """

    __tablename__ = "documents"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    owner_type: Mapped[str] = mapped_column(String(16), index=True)  # customer | case
    owner_id: Mapped[str] = mapped_column(String(32), index=True)
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)  # uploaded_ts
    uploaded_by: Mapped[str] = mapped_column(String(128), default="")
    # passport | id | proof_of_address | other (validated in document_validation).
    doc_type: Mapped[str] = mapped_column(String(24), default="other")
    filename: Mapped[str] = mapped_column(String(512), default="")
    content_type: Mapped[str] = mapped_column(String(128), default="application/octet-stream")
    size_bytes: Mapped[int] = mapped_column(Integer, default=0)
    object_key: Mapped[str] = mapped_column(String(512), default="")  # canonical "bucket/key"
    sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)

    # Document review/evidence model (issue #238, Track D1). Additive, defaulted —
    # they turn a list of uploaded files into reviewed, dated evidence that backs
    # the Workbench readiness panels (#266 case, #268 customer). An analyst reviews
    # a document (accept/reject) and records its expiry; ``expired`` is a derived/
    # set status, not a transition the user picks. ``review_status`` is NOT NULL
    # with a ``server_default`` so adding the column backfills existing rows to
    # ``pending`` (an ``ADD COLUMN NOT NULL`` without a default fails on a populated
    # Postgres table). The broader document workflow (#239) builds on these fields.
    review_status: Mapped[str] = mapped_column(
        String(16), default="pending", server_default="pending"
    )  # pending | accepted | rejected | expired
    reviewed_by: Mapped[str | None] = mapped_column(String(128), nullable=True)
    reviewed_ts: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    expiry_date: Mapped[str | None] = mapped_column(String(10), nullable=True)  # ISO YYYY-MM-DD
    rejection_reason: Mapped[str | None] = mapped_column(String(512), nullable=True)


class SarReport(Base):
    """A Suspicious Activity / Transaction Report (SAR/STR) on a confirmed case
    (issue #296, the reporting pillar of docs/AUDIT_CONSOLIDATION.md §6).

    The case lifecycle ends at ``confirmed`` — confirming suspicion IS the
    regulatory trigger for a SAR/STR. This row is the missing *filing object*:
    a narrative draft (auto-assembled from the case evidence, then analyst-
    edited), a statutory filing-deadline clock, and a manager-gated terminal
    file / no-file decision with a regulator reference (file) or an examined
    rationale (no-file).

    **One SAR per case** (``case_id`` is UNIQUE): re-creating is idempotent and
    returns the existing draft. ``filing_due_ts`` is the confirmation timestamp
    plus ``SAR_FILING_WINDOW_MS``. Status lifecycle: ``draft`` ->
    ``filed`` | ``no_file`` (terminal). The decision appends a ``CaseEvent`` so
    the case audit trail records who filed / declined to file, when, and why.

    Bounded first slice (issue #296): no live regulator transmission — this is
    status + reference tracking only. CTR/threshold reporting, continuing-
    activity linkage, and a downloadable filing package are follow-ups.

    NOT-NULL columns carry a ``server_default`` so adding the table and any
    later column is safe on a populated Postgres database (the D2/D1 lesson).
    """

    __tablename__ = "sar_reports"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    # One SAR per case — UNIQUE makes "create draft" idempotent at the DB level.
    case_id: Mapped[str] = mapped_column(
        ForeignKey("cases.id", ondelete="CASCADE"), unique=True, index=True
    )
    status: Mapped[str] = mapped_column(
        String(16), default="draft", server_default="draft"
    )  # draft | filed | no_file
    created_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    updated_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms)

    # The first-draft narrative, assembled from the case evidence and then edited
    # by the analyst. NOT NULL with a server_default so existing rows backfill.
    narrative: Mapped[str] = mapped_column(Text, default="", server_default="")

    # Statutory filing deadline = case confirmation ts + SAR_FILING_WINDOW_MS.
    filing_due_ts: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    # Terminal decision (null until filed / no-filed).
    decision: Mapped[str | None] = mapped_column(String(16), nullable=True)  # file | no_file
    filed_ts: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    filed_ref: Mapped[str | None] = mapped_column(String(128), nullable=True)  # regulator reference
    rationale: Mapped[str | None] = mapped_column(String(2000), nullable=True)  # examined on no-file
    actor: Mapped[str | None] = mapped_column(String(128), nullable=True)  # who decided


class CtrReport(Base):
    """A Currency / Cash Transaction Report (CTR) obligation (issue #302, the
    objective-reporting pillar of docs/AUDIT_CONSOLIDATION.md §6).

    Parallel to the suspicion-driven ``SarReport``: this is the *objective*,
    volume-driven filing. Many jurisdictions require an automatic threshold
    report when a customer's **same-business-day cash activity** meets or exceeds
    a fixed threshold (``CTR_THRESHOLD``), independent of any suspicion. The
    transaction monitor aggregates ``channel == "cash"`` transactions per
    customer per business day during ingest; when the aggregate crosses the
    threshold it creates — or updates — this row.

    **One report per (customer, business_day, currency)** (UNIQUE): the
    create/update is idempotent, so additional same-day same-currency cash *grows*
    the existing obligation's ``amount`` / ``txn_refs`` rather than raising a
    second report. The obligation is **partitioned per currency** — a mixed
    6,000 USD + 5,000 EUR cash day is two independent sub-threshold legs, never an
    11,000-unit CTR (cross-currency summing would both over- and under-report; a
    base-currency conversion policy is a documented follow-up). ``business_day``
    is a ``YYYY-MM-DD`` string (UTC). ``filing_due_ts`` = the business day's start
    + ``CTR_FILING_WINDOW_MS``. Status lifecycle: ``draft`` -> ``filed`` |
    ``exempt`` (terminal). The decision is manager-gated and appends an immutable
    ``CtrEvent`` so the obligation's audit trail records who filed / exempted it,
    when, and why.

    Bounded first slice (issue #302): same-day cash aggregation → obligation +
    deadline + file/exempt only. No live transmission/export format, no exemption
    register, no cross-border/large-wire reports — those are follow-ups.

    NOT-NULL columns carry a ``server_default`` so adding the table and any later
    column is safe on a populated Postgres database (the D2/D1/SAR lesson).
    """

    __tablename__ = "ctr_reports"
    # One CTR obligation per customer per business day PER CURRENCY. The UNIQUE
    # constraint is what makes the per-ingest aggregation idempotent at the DB
    # level (more same-day same-currency cash grows the existing row, never raises
    # a duplicate) AND keeps currencies as independent objective obligations.
    __table_args__ = (
        UniqueConstraint(
            "customer_id",
            "business_day",
            "currency",
            name="uq_ctr_customer_business_day_currency",
        ),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    customer_id: Mapped[str] = mapped_column(
        ForeignKey("customers.id", ondelete="CASCADE"), index=True
    )
    # Business day the cash aggregated on, UTC ``YYYY-MM-DD``. One report per
    # (customer, business_day, currency) — the UNIQUE constraint above makes the
    # per-ingest aggregation idempotent and keeps currencies independent.
    business_day: Mapped[str] = mapped_column(String(10), index=True)

    status: Mapped[str] = mapped_column(
        String(16), default="draft", server_default="draft"
    )  # draft | filed | exempt
    created_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    updated_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms)

    # Aggregate same-day cash amount in this report's currency. The obligation is
    # partitioned per currency (part of the UNIQUE key) — currencies are never
    # summed together; a base-currency conversion policy is a documented follow-up.
    amount: Mapped[float] = mapped_column(Float, default=0.0, server_default="0")
    currency: Mapped[str] = mapped_column(String(8), default="USD", server_default="USD")
    # The constituent cash transaction refs that make up the aggregate (audit /
    # reconstruction). JSON, defaulted to [] so existing rows backfill.
    txn_refs: Mapped[list] = mapped_column(JSON, default=list)

    # Statutory filing deadline = business-day-start + CTR_FILING_WINDOW_MS.
    filing_due_ts: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    # Terminal decision (null until filed / exempted).
    decision: Mapped[str | None] = mapped_column(String(16), nullable=True)  # file | exempt
    decided_ts: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    filed_ref: Mapped[str | None] = mapped_column(String(128), nullable=True)  # regulator reference
    rationale: Mapped[str | None] = mapped_column(String(2000), nullable=True)  # examined on exempt
    actor: Mapped[str | None] = mapped_column(String(128), nullable=True)  # who decided

    events: Mapped[list[CtrEvent]] = relationship(
        back_populates="report",
        order_by="CtrEvent.ts",
        cascade="all, delete-orphan",
        lazy="selectin",
    )


class CtrEvent(Base):
    """Immutable, append-only audit entry for a CTR obligation (issue #302).

    Covers detection (the threshold crossing that created the obligation),
    every same-day update as more cash lands, and the terminal file / exempt
    decision. Append-only — there is no update/delete path. The decision is the
    record of who filed / exempted the report, when, and why.
    """

    __tablename__ = "ctr_events"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    ctr_id: Mapped[str] = mapped_column(
        ForeignKey("ctr_reports.id", ondelete="CASCADE"), index=True
    )
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    actor: Mapped[str] = mapped_column(String(128), default="")
    type: Mapped[str] = mapped_column(String(16))  # detected | updated | decision
    text: Mapped[str | None] = mapped_column(String(2000), nullable=True)

    report: Mapped[CtrReport] = relationship(back_populates="events")


class Transaction(Base):
    """An ingested customer transaction (Module C substrate, ADR 0007).

    Core-Banking / ISO 20022 ingestion is out of pilot scope; transactions arrive
    as a JSON batch (``POST /transactions``) and are idempotent per ``ref``. The
    monitoring rules in ``app/monitoring.py`` run over these rows.
    """

    __tablename__ = "transactions"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    ref: Mapped[str] = mapped_column(String(64), index=True)  # source/external id (idempotency)
    customer_id: Mapped[str | None] = mapped_column(
        ForeignKey("customers.id", ondelete="SET NULL"), nullable=True, index=True
    )
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    amount: Mapped[float] = mapped_column(Float, default=0.0)
    currency: Mapped[str] = mapped_column(String(8), default="USD")
    direction: Mapped[str] = mapped_column(String(8), default="credit")  # credit|debit
    channel: Mapped[str] = mapped_column(String(16), default="transfer")  # cash|wire|transfer|atm|card
    counterparty_name: Mapped[str | None] = mapped_column(String(512), nullable=True)
    counterparty_country: Mapped[str | None] = mapped_column(String(64), nullable=True)
    description: Mapped[str | None] = mapped_column(String(512), nullable=True)

    ingest_batch_id: Mapped[str | None] = mapped_column(String(32), nullable=True, index=True)
    ingested_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms)


class Alert(Base):
    """A first-class alert (Module C/D, ADR 0007), decoupled from ``Case``.

    Generated by the onboarding screen and the transaction monitor (never POSTed
    directly). An analyst escalates an alert into a ``Case`` (linked via
    ``case_id``); dismissal is a manager-gated disposition recorded on the row.
    """

    __tablename__ = "alerts"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    seq: Mapped[int] = mapped_column(Integer, unique=True)
    ref: Mapped[str] = mapped_column(String(32), unique=True, index=True)
    created_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    updated_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms)

    source: Mapped[str] = mapped_column(String(16), index=True)  # screening|monitoring|onboarding
    typology: Mapped[str] = mapped_column(String(32), index=True)
    severity: Mapped[str] = mapped_column(String(8), index=True)  # critical|high|medium|low
    score: Mapped[float] = mapped_column(Float, default=0.0)

    customer_id: Mapped[str | None] = mapped_column(
        ForeignKey("customers.id", ondelete="SET NULL"), nullable=True, index=True
    )
    subject_name: Mapped[str] = mapped_column(String(512), default="")
    entity_id: Mapped[str | None] = mapped_column(String(256), nullable=True, index=True)
    detail: Mapped[dict] = mapped_column(JSON, default=dict)

    status: Mapped[str] = mapped_column(String(16), default="new", index=True)  # new|in_review|escalated|dismissed
    case_id: Mapped[str | None] = mapped_column(
        ForeignKey("cases.id", ondelete="SET NULL"), nullable=True, index=True
    )
    assignee: Mapped[str] = mapped_column(String(128), default="")
    resolved_by: Mapped[str | None] = mapped_column(String(128), nullable=True)
    resolved_ts: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    resolution: Mapped[str | None] = mapped_column(String(2000), nullable=True)


class AssistantConversation(Base):
    """One assistant chat thread (ADR 0012), owned by a console user.

    Messages are queried by ``conversation_id`` (no relationship on purpose:
    listing conversations must not drag every message into memory).
    """

    __tablename__ = "assistant_conversations"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    username: Mapped[str] = mapped_column(String(128), index=True)
    title: Mapped[str] = mapped_column(String(160), default="")
    created_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    updated_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms)


class AssistantMessage(Base):
    """One message in an assistant conversation (``user | assistant | tool``).

    The integer primary key gives a total order within a streamed turn
    (timestamps collide within one millisecond). ``tool_calls`` holds the
    model's proposed calls on assistant messages; ``tool_call_id``/``tool_name``
    tie a tool-result message back to its proposal.
    """

    __tablename__ = "assistant_messages"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    conversation_id: Mapped[str] = mapped_column(
        ForeignKey("assistant_conversations.id", ondelete="CASCADE"), index=True
    )
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    role: Mapped[str] = mapped_column(String(16))  # user | assistant | tool
    content: Mapped[str] = mapped_column(Text, default="")
    tool_calls: Mapped[list | None] = mapped_column(JSON, nullable=True)
    tool_call_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    tool_name: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Resumed-thread reconstruction (issue #197): on a ``tool`` message, the
    # streamed outcome the live UI rendered as an activity chip + per-record
    # "Open" cards — the call status, its compact audit detail, and the
    # server-derived deep-link descriptors ({type,id,ref,label}). Nullable:
    # only tool messages carry them, and rows predating this migration are
    # simply replayed without cards.
    tool_status: Mapped[str | None] = mapped_column(String(16), nullable=True)
    tool_detail: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    links: Mapped[list | None] = mapped_column(JSON, nullable=True)


class AssistantAction(Base):
    """Immutable, append-only audit of every assistant tool invocation
    (ADR 0012): who, which tool, validated args, outcome — executed, refused
    or failed. ``source`` tags the rows as assistant-originated (epic #76).

    Deliberately **not** a foreign key to the conversation: audit rows must
    not cascade away with their subject (cf. issue #4). Integer PK for total
    order, like ``admin_events``.
    """

    __tablename__ = "assistant_actions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    actor: Mapped[str] = mapped_column(String(128), default="")
    conversation_id: Mapped[str] = mapped_column(String(32), default="", index=True)
    tool: Mapped[str] = mapped_column(String(64))
    args: Mapped[dict] = mapped_column(JSON, default=dict)
    status: Mapped[str] = mapped_column(String(16))  # ok | refused | error
    error: Mapped[str | None] = mapped_column(String(512), nullable=True)
    detail: Mapped[dict] = mapped_column(JSON, default=dict)
    source: Mapped[str] = mapped_column(String(16), default="assistant")


class AssistantConfig(Base):
    """Single-row runtime config for the assistant (ADR 0012).

    The model id + enabled flag are admin-editable at runtime; the API key is
    deliberately **not** a column — secrets stay in env (AGENTS.md invariant 4).
    """

    __tablename__ = "assistant_config"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)  # always 1
    model: Mapped[str] = mapped_column(String(128), default="")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    updated_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms)
    updated_by: Mapped[str] = mapped_column(String(128), default="")


class MonitoringRule(Base):
    """A configurable transaction-monitoring rule (Module C / E "The Laboratory").

    A rule is a **parameterized instance of one of the three pilot typologies**
    (``structuring`` / ``velocity`` / ``high_risk_country``) — *not* a free rule
    DSL. Managers tune the thresholds, window, severity and score; the pure rules
    in ``app/monitoring.py`` read these ``params``.

    **Sandbox-only v1 (ADR 0017):** stored rules drive the *simulation* surface
    (``POST /monitoring/simulate``), **not** live ingest — the live monitor still
    runs the built-in defaults (``monitoring.default_ruleset``), so editing a rule
    never changes production alerting. Promoting a stored ruleset to live is a
    documented follow-up.

    ``rule_key`` is a stable, UNIQUE slug (the three seeded defaults use
    ``structuring`` / ``velocity`` / ``high_risk_country``); the UNIQUE constraint
    is what makes ``rule_repo.seed_defaults_if_empty`` idempotent under the
    multi-worker startup race (issue #46). Mirrors the ``WatchlistEntry`` +
    ``WatchlistChange`` managed-entity + append-only-audit pattern.
    """

    __tablename__ = "monitoring_rules"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    rule_key: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(256))
    # structuring | velocity | high_risk_country (the only allowed typologies).
    typology: Mapped[str] = mapped_column(String(32), index=True)
    # Per-typology parameters (thresholds, counts, countries, windowMs).
    params: Mapped[dict] = mapped_column(JSON, default=dict)
    severity: Mapped[str] = mapped_column(String(8), default="high")  # critical|high|medium|low
    score: Mapped[float] = mapped_column(Float, default=0.8)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, index=True)
    version: Mapped[int] = mapped_column(Integer, default=1)

    created_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    created_by: Mapped[str] = mapped_column(String(128), default="")
    updated_ts: Mapped[int] = mapped_column(BigInteger, default=now_ms)
    updated_by: Mapped[str] = mapped_column(String(128), default="")


class MonitoringRuleChange(Base):
    """Immutable, append-only audit entry for a monitoring-rule mutation (Module H).

    Covers create / update / enable / disable. There is no update or delete path —
    this is the record of who changed which rule, when, and what changed (the
    maker-checker "checker" trail for a control change).
    """

    __tablename__ = "monitoring_rule_changes"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=new_id)
    rule_id: Mapped[str] = mapped_column(String(32), index=True)
    ts: Mapped[int] = mapped_column(BigInteger, default=now_ms, index=True)
    actor: Mapped[str] = mapped_column(String(128), default="")
    type: Mapped[str] = mapped_column(String(16))  # created|updated|enabled|disabled
    detail: Mapped[dict] = mapped_column(JSON, default=dict)
