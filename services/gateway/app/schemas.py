from __future__ import annotations

from datetime import date
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from pydantic.alias_generators import to_camel


class CamelModel(BaseModel):
    """Base for API models that serialize as camelCase (matches the UI types)
    while still accepting snake_case field names."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class ScreenRequest(BaseModel):
    """An ad-hoc screening subject submitted to the gateway."""

    # max_lengths mirror the persistence columns (screening_runs / watchlist /
    # customers). SQLite doesn't enforce VARCHAR widths but Postgres does — an
    # unbounded field 500s live after side effects committed (issue #359, F9).
    name: str = Field(..., min_length=1, max_length=512, description="Full name to screen")
    birth_date: str | None = Field(
        None, max_length=64, description="ISO date or year, e.g. '1975-04-12' or '1975'"
    )
    nationality: str | None = Field(
        None, max_length=64, description="ISO 3166 alpha-2 country code, e.g. 'us'"
    )
    # Bank-grade identifiers — all optional; each maps to the FtM property of
    # the same (camelCase) name in the yente match query.
    id_number: str | None = Field(None, max_length=128, description="National ID / civil number")
    passport_number: str | None = Field(None, max_length=128, description="Passport number")
    registration_number: str | None = Field(
        None, max_length=128, description="Company/organization registration number"
    )
    country: str | None = Field(
        None, max_length=64, description="Country of residence / jurisdiction (ISO code)"
    )
    address: str | None = Field(None, max_length=512, description="Street address")
    entity_schema: str = Field(
        "Person",
        max_length=64,
        description="FollowTheMoney schema: Person | Company | Organization",
    )
    dataset: str | None = Field(
        None,
        description=(
            "Ignored by normal screening (issue #149): every screen runs against "
            "the configured YENTE_DATASET ('all') so the local blacklist is never "
            "dropped. A narrower/diagnostic dataset needs a separate admin-only path."
        ),
    )
    limit: int = Field(10, ge=1, le=50, description="Max candidates to return")
    source: str = Field(
        "adhoc", description="Origin of the screen for history: 'adhoc' | 'batch'"
    )


class ScreenHit(BaseModel):
    """A single scored candidate returned from yente."""

    model_config = ConfigDict(populate_by_name=True)

    id: str
    caption: str | None = None
    # `schema` is reserved on BaseModel — expose via alias, store as schema_.
    schema_: str | None = Field(None, alias="schema")
    score: float = 0.0
    match: bool = False
    datasets: list[str] = Field(default_factory=list)
    topics: list[str] = Field(default_factory=list)
    # Selected FollowTheMoney properties passed through from yente (aliases,
    # birthDate, nationality, country, position, …) for the UI's detail view.
    properties: dict[str, list[str]] = Field(default_factory=dict)


class ScreenResponse(BaseModel):
    """Gateway screening result: the echoed query plus ranked hits."""

    dataset: str
    query: ScreenRequest
    total: int
    hits: list[ScreenHit]


# --- history -----------------------------------------------------------------


class HistoryItem(CamelModel):
    """A persisted screening run (serialized for the UI's History/Dashboard)."""

    id: str
    ts: int
    source: str
    query: ScreenRequest
    total: int
    top_score: float
    top_risk: str
    hits: list[ScreenHit] = Field(default_factory=list)


# --- cases -------------------------------------------------------------------


class CaseNoteOut(CamelModel):
    """Decision-log line derived from a case event (status change or note)."""

    ts: int
    author: str
    text: str


class CaseEventOut(CamelModel):
    """Raw immutable audit entry."""

    ts: int
    actor: str
    type: str
    from_status: str | None = None
    to_status: str | None = None
    text: str | None = None


class CaseCreate(CamelModel):
    """Open a case from a screening hit."""

    entity_id: str = Field(..., min_length=1, max_length=256)  # cases.entity_id VARCHAR(256)
    entity_caption: str = Field(..., max_length=512)
    entity_schema: str | None = Field(None, max_length=64)
    score: float = 0.0
    datasets: list[str] = Field(default_factory=list)
    topics: list[str] = Field(default_factory=list)
    subject_query: ScreenRequest
    screening_run_id: str | None = None


class CaseStatusUpdate(CamelModel):
    status: str = Field(..., description="Target status to transition to")


# case assign (#297) — ownership claim / assignment / reassign.
class CaseAssign(CamelModel):
    """Assign (or claim) a case to an analyst username (issue #297).

    A manager may assign to any analyst; an analyst may only **claim** a case
    (assign it to themselves) when it is unassigned or already theirs —
    reassigning someone else's case requires a manager (the route → 403). An
    empty/whitespace ``assignee`` is rejected as 422.

    An optional ``note`` carries handoff context from the assigner to the new
    owner; when present it is appended to the case decision log (attributed to
    the assigner) alongside the immutable ``assign`` audit event, so the analyst
    receiving the case sees *why* it landed in their queue. A blank note is
    normalised to ``None`` (no log entry)."""

    assignee: str = Field(..., min_length=1, max_length=128)
    note: str | None = Field(default=None, max_length=2000)

    @field_validator("assignee")
    @classmethod
    def _not_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("assignee is required")
        return v.strip()

    @field_validator("note")
    @classmethod
    def _trim_note(cls, v: str | None) -> str | None:
        if v is None:
            return None
        v = v.strip()
        return v or None


class AssigneeOut(CamelModel):
    """An eligible case owner for the manager's assign autocomplete (#297): an
    enabled user holding an owning business role (``analyst_l1``/``manager_l2``).
    ``display_name`` is the person's name when Keycloak has it, else the
    username — never a secret."""

    username: str
    display_name: str
    roles: list[str]


class NoteCreate(CamelModel):
    text: str = Field(..., min_length=1, max_length=2000)


class CaseOut(CamelModel):
    """A case with its decision log + audit trail and the legal next moves."""

    id: str
    ref: str
    created_ts: int
    updated_ts: int
    subject_name: str
    subject_query: ScreenRequest
    screening_run_id: str | None = None
    entity_id: str
    entity_caption: str
    entity_schema: str | None = None
    score: float
    risk: str
    datasets: list[str]
    topics: list[str]
    status: str
    assignee: str
    opened_by: str
    notes: list[CaseNoteOut]
    events: list[CaseEventOut]
    allowed_targets: list[str]
    # Server-owned, tiered SLA (issue #297) — the gateway is authoritative, so the
    # client no longer owns a flat 72h constant. ``sla_tier`` is the band the
    # window is keyed on; ``sla_due_ts`` = created_ts + the tier window; ``overdue``
    # is true only while the case is still active (a disposed case is never late).
    sla_tier: str = "low"
    sla_due_ts: int = 0
    overdue: bool = False


# --- SAR / STR filing (issue #296) -------------------------------------------
# The reporting pillar's filing object on a confirmed case: a narrative draft, a
# statutory deadline clock, and a manager-gated terminal file / no-file decision.

SAR_STATUSES = ("draft", "filed", "no_file")
SAR_DECISIONS = ("file", "no_file")


class SarReportOut(CamelModel):
    """A SAR/STR report on a case — the draft, deadline and decision state."""

    id: str
    case_id: str
    status: str  # draft | filed | no_file
    created_ts: int
    updated_ts: int
    narrative: str
    filing_due_ts: int | None = None
    decision: str | None = None  # file | no_file
    filed_ts: int | None = None
    filed_ref: str | None = None
    rationale: str | None = None
    actor: str | None = None


class SarDraftUpdate(CamelModel):
    """Edit the SAR narrative draft (analyst). The draft is a starting point —
    the analyst rewrites it before any filing decision."""

    narrative: str = Field(..., max_length=20000)


class SarDecision(CamelModel):
    """The terminal SAR disposition (manager-gated, maker-checker).

    ``file`` records a regulator reference (``filedRef``); ``no_file`` records a
    ``rationale`` that is examined as heavily as a filing — so a no-file without a
    recorded reason is a 422. The route enforces the manager role on top.
    """

    decision: str = Field(..., description="file | no_file")
    filed_ref: str | None = Field(
        None, max_length=128, description="Regulator filing reference (on file)"
    )
    rationale: str | None = Field(
        None, max_length=2000, description="Reason for not filing (required on no_file)"
    )

    @field_validator("decision")
    @classmethod
    def _valid_decision(cls, v: str) -> str:
        if v not in SAR_DECISIONS:
            raise ValueError(f"decision must be one of {SAR_DECISIONS}")
        return v

    @model_validator(mode="after")
    def _reason_or_ref_required(self) -> "SarDecision":
        if self.decision == "no_file" and not (self.rationale or "").strip():
            raise ValueError("rationale is required when the decision is 'no_file'")
        if self.decision == "file" and not (self.filed_ref or "").strip():
            raise ValueError("filedRef is required when the decision is 'file'")
        return self


# --- CTR / threshold currency reporting (issue #302) -------------------------
# The objective-reporting filing object (parallel to SAR): a same-day cash
# aggregate that met the CTR threshold, a statutory deadline clock, and a
# manager-gated terminal file / exempt decision.

CTR_STATUSES = ("draft", "filed", "exempt")
CTR_DECISIONS = ("file", "exempt")


class CtrReportOut(CamelModel):
    """A CTR obligation — the same-day cash aggregate, deadline and decision."""

    id: str
    customer_id: str
    business_day: str  # YYYY-MM-DD (UTC)
    status: str  # draft | filed | exempt
    created_ts: int
    updated_ts: int
    amount: float
    currency: str
    txn_refs: list[str] = Field(default_factory=list)
    filing_due_ts: int | None = None
    decision: str | None = None  # file | exempt
    decided_ts: int | None = None
    filed_ref: str | None = None
    rationale: str | None = None
    actor: str | None = None


class CtrDecision(CamelModel):
    """The terminal CTR disposition (manager-gated, maker-checker).

    ``file`` records a regulator reference (``filedRef``); ``exempt`` records a
    ``rationale`` that is examined as heavily as a filing — so an exempt without a
    recorded reason is a 422. The route enforces the manager role on top.
    """

    decision: str = Field(..., description="file | exempt")
    filed_ref: str | None = Field(
        None, max_length=128, description="Regulator filing reference (on file)"
    )
    rationale: str | None = Field(
        None, max_length=2000, description="Reason for exemption (required on exempt)"
    )

    @field_validator("decision")
    @classmethod
    def _valid_decision(cls, v: str) -> str:
        if v not in CTR_DECISIONS:
            raise ValueError(f"decision must be one of {CTR_DECISIONS}")
        return v

    @model_validator(mode="after")
    def _reason_or_ref_required(self) -> "CtrDecision":
        if self.decision == "exempt" and not (self.rationale or "").strip():
            raise ValueError("rationale is required when the decision is 'exempt'")
        if self.decision == "file" and not (self.filed_ref or "").strip():
            raise ValueError("filedRef is required when the decision is 'file'")
        return self


# --- watchlist management (Module B) -----------------------------------------


class WatchlistEntryOut(CamelModel):
    """A managed local-watchlist entry."""

    id: str
    schema_: str = Field("Person", alias="schema")
    name: str
    aliases: list[str] = Field(default_factory=list)
    birth_date: str | None = None
    nationality: str | None = None
    id_number: str | None = None
    passport_number: str | None = None
    registration_number: str | None = None
    address: str | None = None
    topics: list[str] = Field(default_factory=list)
    notes: str | None = None
    status: str = "active"
    source: str = "manual"
    created_ts: int
    created_by: str = ""
    updated_ts: int
    updated_by: str = ""


class WatchlistEntryCreate(CamelModel):
    """Create a single watchlist entry (manager-only)."""

    id: str | None = Field(None, max_length=64, description="Optional stable id; generated if omitted")
    schema_: str = Field("Person", alias="schema", max_length=64)
    # Bounds mirror the watchlist_entries columns (issue #359, F9).
    name: str = Field(..., min_length=1, max_length=512)
    aliases: list[str] = Field(default_factory=list)
    birth_date: str | None = Field(None, max_length=64)
    nationality: str | None = Field(None, max_length=64)
    id_number: str | None = Field(None, max_length=128)
    passport_number: str | None = Field(None, max_length=128)
    registration_number: str | None = Field(None, max_length=128)
    address: str | None = Field(None, max_length=512)
    topics: list[str] = Field(default_factory=lambda: ["sanction"])
    notes: str | None = Field(None, max_length=2000)


class WatchlistEntryUpdate(CamelModel):
    """Patch mutable fields of an entry (manager-only). All optional."""

    schema_: str | None = Field(None, alias="schema", max_length=64)
    name: str | None = Field(None, min_length=1, max_length=512)
    aliases: list[str] | None = None
    birth_date: str | None = Field(None, max_length=64)
    nationality: str | None = Field(None, max_length=64)
    id_number: str | None = Field(None, max_length=128)
    passport_number: str | None = Field(None, max_length=128)
    registration_number: str | None = Field(None, max_length=128)
    address: str | None = Field(None, max_length=512)
    topics: list[str] | None = None
    notes: str | None = Field(None, max_length=2000)  # watchlist_entries.notes VARCHAR(2000)


class ImportRowResult(CamelModel):
    """Per-row outcome of a CSV import dry-run / commit."""

    row: int
    name: str | None = None
    schema_: str | None = Field(None, alias="schema")
    ok: bool
    duplicate: bool = False
    errors: list[str] = Field(default_factory=list)


class ImportResult(CamelModel):
    """Outcome of a bulk CSV import (dry-run when ``committed`` is False)."""

    batch_id: str
    committed: bool
    file_key: str
    filename: str
    total_rows: int
    valid: int
    rejected: int
    duplicates: int
    preview: list[ImportRowResult] = Field(default_factory=list)


class WatchlistImportOut(CamelModel):
    """A past bulk-import batch (provenance index)."""

    id: str
    ts: int
    actor: str
    filename: str
    file_key: str
    committed: bool
    total_rows: int
    valid: int
    rejected: int
    duplicates: int


# --- client / KYC documents (ADR 0014) ---------------------------------------

# Document review lifecycle (issue #238, Track D1).
DOCUMENT_REVIEW_STATUSES = ("pending", "accepted", "rejected", "expired")

# The KYC documents a customer is expected to hold for an analyst to call its
# evidence complete, keyed by FtM schema. Static policy in code (not config) —
# the Workbench readiness panels (#266/#268) consume this to mark missing vs.
# present-and-reviewed evidence. Values are ``doc_type``s (see
# ``document_validation.ALLOWED_DOC_TYPES``).
REQUIRED_DOC_TYPES: dict[str, list[str]] = {
    "Person": ["passport", "id", "proof_of_address"],
    "Company": ["registration", "proof_of_address"],
}


class DocumentOut(CamelModel):
    """A KYC / evidence document attached to a customer or case. The internal
    ``object_key`` (storage layout) is deliberately not exposed."""

    id: str
    owner_type: str  # customer | case
    owner_id: str
    doc_type: str  # passport | id | proof_of_address | other
    filename: str
    content_type: str
    size_bytes: int
    uploaded_by: str
    uploaded_ts: int
    sha256: str | None = None
    # Review/evidence model (issue #238) — additive; defaulted for pre-existing rows.
    review_status: str = "pending"  # pending | accepted | rejected | expired
    reviewed_by: str | None = None
    reviewed_ts: int | None = None
    expiry_date: str | None = None  # ISO YYYY-MM-DD
    rejection_reason: str | None = None


class DocumentReviewUpdate(CamelModel):
    """Record an analyst's review decision on a document (issue #238).

    ``reviewStatus`` is the decision; ``expiryDate`` (ISO ``YYYY-MM-DD``) is the
    document's validity horizon; ``rejectionReason`` is required when rejecting
    (so a rejected document always carries a defensible reason in the audit
    trail). ``expired`` is accepted here too (e.g. a manual mark), but is normally
    derived from ``expiryDate``."""

    review_status: Literal["pending", "accepted", "rejected", "expired"]
    expiry_date: str | None = Field(
        None, description="Document validity date, ISO YYYY-MM-DD"
    )
    rejection_reason: str | None = Field(None, max_length=512)

    @field_validator("expiry_date")
    @classmethod
    def _valid_iso_date(cls, v: str | None) -> str | None:
        if v is None:
            return None
        v = v.strip()
        if not v:
            return None
        try:
            date.fromisoformat(v)
        except ValueError as e:
            raise ValueError("expiryDate must be an ISO date (YYYY-MM-DD)") from e
        return v

    @model_validator(mode="after")
    def _reason_required_on_reject(self) -> "DocumentReviewUpdate":
        if self.review_status == "rejected" and not (self.rejection_reason or "").strip():
            raise ValueError("rejectionReason is required when reviewStatus is 'rejected'")
        return self


# --- analytics ---------------------------------------------------------------


class RiskDistribution(CamelModel):
    high: int = 0
    medium: int = 0
    low: int = 0


class ActivityPoint(CamelModel):
    date: str  # YYYY-MM-DD
    count: int


class AnalyticsSummary(CamelModel):
    screens: int
    total_candidates: int
    open_cases: int
    high_risk: int
    risk_distribution: RiskDistribution
    cases_by_status: dict[str, int]
    activity: list[ActivityPoint]
    # Alert + customer roll-ups (ADR 0007) — additive; back the Command Center.
    open_alerts: int = 0
    alerts_by_typology: dict[str, int] = Field(default_factory=dict)
    alerts_by_severity: dict[str, int] = Field(default_factory=dict)
    customers_total: int = 0
    customer_risk: dict[str, int] = Field(default_factory=dict)


# --- customers (Module D / onboarding gate, ADR 0007) ------------------------


class CustomerEventOut(CamelModel):
    """Immutable customer audit entry (onboarding / screening / disposition)."""

    ts: int
    actor: str
    type: str
    from_status: str | None = None
    to_status: str | None = None
    text: str | None = None


class CustomerCreate(CamelModel):
    """Onboard a customer. Screening runs before activation (the gate)."""

    # Bounds mirror the customers columns (issue #359, F9): an unbounded name
    # 500s on Postgres AFTER the gate screening run has already committed.
    name: str = Field(..., min_length=1, max_length=512)
    schema_: str = Field("Person", alias="schema", max_length=64)  # Person | Company
    nationality: str | None = Field(None, max_length=64)
    branch: str = Field("", max_length=128)
    birth_date: str | None = Field(None, max_length=64)
    id_number: str | None = Field(None, max_length=128)
    passport_number: str | None = Field(None, max_length=128)
    registration_number: str | None = Field(None, max_length=128)
    address: str | None = Field(None, max_length=512)


class CustomerDecision(CamelModel):
    """Maker-checker onboarding disposition (manager-only)."""

    decision: str = Field(..., description="activate | reject")
    note: str | None = Field(None, max_length=2000)


# Source-of-funds / source-of-wealth review states (issue #269).
SOF_SOW_STATUSES = ("unknown", "provided", "verified", "missing")


class CustomerKycUpdate(CamelModel):
    """Editable KYC / EDD subset of a customer (issue #269, Track D2).

    Every field is optional: a PATCH sets only what it carries (``None`` means
    "leave unchanged"). This is display/context data — it does **not** change the
    customer's risk band (the R1 rating-engine fix is a separate epic)."""

    kyc_review_ts: int | None = Field(
        None, ge=0, description="When KYC was last reviewed (epoch-ms)"
    )
    next_review_ts: int | None = Field(
        None, ge=0, description="When the next KYC review is due (epoch-ms)"
    )
    sof_status: str | None = Field(
        None, description="Source-of-funds review: unknown|provided|verified|missing"
    )
    sow_status: str | None = Field(
        None, description="Source-of-wealth review: unknown|provided|verified|missing"
    )
    occupation: str | None = Field(None, max_length=256)
    business_activity: str | None = Field(None, max_length=256)
    expected_monthly_turnover: float | None = Field(
        None, ge=0, description="Expected monthly turnover (non-negative)"
    )
    expected_currencies: list[str] | None = Field(
        None, description="Expected transaction currencies, e.g. ['USD','EUR']"
    )
    note: str | None = Field(None, max_length=2000, description="Optional audit note")

    @field_validator("sof_status", "sow_status")
    @classmethod
    def _valid_sof_sow(cls, v: str | None) -> str | None:
        if v is not None and v not in SOF_SOW_STATUSES:
            raise ValueError(f"must be one of {SOF_SOW_STATUSES}")
        return v

    @field_validator("expected_currencies")
    @classmethod
    def _normalize_currencies(cls, v: list[str] | None) -> list[str] | None:
        if v is None:
            return None
        return [c.strip().upper() for c in v if c and c.strip()]


# --- risk rating (#290) ------------------------------------------------------
# The CDD rating is a multi-factor assessment decoupled from the sanctions-match
# score (audit R1). These models surface the engine's transparent rationale, the
# manual-override request, and the effective-dated rating history.

RISK_BANDS = ("high", "medium", "low")


class RatingFactorOut(CamelModel):
    """One transparent factor behind a computed rating (key/label/weight/...)."""

    key: str
    label: str
    weight: float
    contribution: float
    detail: str


class RiskRatingOut(CamelModel):
    """One effective-dated rating record (computed or override) — history entry."""

    ts: int
    source: str  # computed | override
    band: str  # high | medium | low
    score: float  # 0..100 factor score
    actor: str
    rationale: str | None = None
    factors: list[RatingFactorOut] = Field(default_factory=list)


class RiskRatingOverride(CamelModel):
    """Manager override of a customer's risk band (maker-checker, manager-only).

    A non-empty ``rationale`` is required (an override without a recorded reason
    is not defensible); an empty/whitespace rationale is a 422.
    """

    band: str = Field(..., description="high | medium | low")
    rationale: str = Field(..., min_length=1, max_length=2000)

    @field_validator("band")
    @classmethod
    def _valid_band(cls, v: str) -> str:
        if v not in RISK_BANDS:
            raise ValueError(f"band must be one of {RISK_BANDS}")
        return v

    @field_validator("rationale")
    @classmethod
    def _rationale_not_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("rationale is required")
        return v.strip()


class CustomerOut(CamelModel):
    """A customer master record. ``events`` is populated on the detail view."""

    id: str
    ref: str
    created_ts: int
    updated_ts: int
    name: str
    schema_: str = Field("Person", alias="schema")
    nationality: str | None = None
    branch: str = ""
    birth_date: str | None = None
    id_number: str | None = None
    passport_number: str | None = None
    registration_number: str | None = None
    address: str | None = None
    # Effective risk band: the manager override if one is in force, else the
    # engine-computed band. ``risk_score`` is the 0..100 factor score (#290).
    risk: str
    risk_score: float
    # Transparent rationale for the computed rating (#290): the factor breakdown,
    # plus the manual-override metadata when a manager has overridden the band.
    risk_factors: list[RatingFactorOut] = Field(default_factory=list)
    risk_override_band: str | None = None
    risk_override_by: str | None = None
    risk_override_ts: int | None = None
    risk_override_rationale: str | None = None
    status: str
    screening_run_id: str | None = None
    screened_ts: int | None = None
    # KYC / EDD context (issue #269) — additive, display-only.
    kyc_review_ts: int | None = None
    next_review_ts: int | None = None
    risk_reasons: list[str] = Field(default_factory=list)
    sof_status: str = "unknown"
    sow_status: str = "unknown"
    occupation: str | None = None
    business_activity: str | None = None
    expected_monthly_turnover: float | None = None
    expected_currencies: list[str] = Field(default_factory=list)
    created_by: str = ""
    open_alerts: int = 0
    events: list[CustomerEventOut] = Field(default_factory=list)


# --- unified global search (ADR 0009) ----------------------------------------


class SearchHit(CamelModel):
    """A lightweight, flat projection of one matched record.

    Deep-linking happens client-side off ``type`` + ``id``; the heavyweight
    detail models stay on their own routes. Optional fields are populated only
    where they exist for the type (e.g. ``severity`` for alerts).
    """

    type: str  # customer | case | alert | watchlist | transaction | screening
    id: str
    ref: str | None = None
    title: str
    status: str | None = None
    risk: str | None = None
    severity: str | None = None
    typology: str | None = None
    amount: float | None = None
    currency: str | None = None
    channel: str | None = None
    total: int | None = None  # screening runs: candidate count
    ts: int


class SearchGroup(CamelModel):
    """All matches of one entity type: true total + the capped top hits."""

    type: str
    total: int
    hits: list[SearchHit] = Field(default_factory=list)


class SearchResponse(CamelModel):
    """Fixed-order groups (all six types, even when empty) for one query."""

    query: str
    groups: list[SearchGroup]


# --- alerts (Module C/D, ADR 0007) -------------------------------------------


class AlertOut(CamelModel):
    """A first-class alert (screening / monitoring / onboarding origin)."""

    id: str
    ref: str
    created_ts: int
    updated_ts: int
    source: str
    typology: str
    severity: str
    score: float
    customer_id: str | None = None
    subject_name: str = ""
    entity_id: str | None = None
    detail: dict = Field(default_factory=dict)
    status: str
    case_id: str | None = None
    assignee: str = ""
    resolved_by: str | None = None
    resolved_ts: int | None = None
    resolution: str | None = None


class AlertDismiss(CamelModel):
    """Close an alert without escalation (manager-only disposition)."""

    reason: str = Field(..., min_length=1, max_length=2000)


class AlertRelease(CamelModel):
    """Release a held interdiction payment as a false positive (issue #295).

    The false-positive ``rationale`` is the match-adjudication record — required
    (a blank/whitespace value is rejected as 422). Manager-only at the route."""

    rationale: str = Field(..., min_length=1, max_length=2000)

    @field_validator("rationale")
    @classmethod
    def _rationale_not_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("a false-positive rationale is required to release")
        return v.strip()


# --- notifications feed (issue #303) -----------------------------------------
# A derived, per-caller operational feed (migration-free): what needs my
# attention right now, each with a deep-link descriptor. See notification_repo.py
# for the derivation + the anti-tipping-off / need-to-know scoping of SAR items.


class NotificationTarget(CamelModel):
    """A deep-link descriptor for the record a notification points at — the same
    ``{type,id,ref,label}`` shape as the assistant ``links`` / GlobalSearch jump
    kinds, so the UI maps it straight onto ``lib/jump``. ``type`` is the record
    kind (``case`` | ``alert``); the route + filter are the client's concern."""

    type: str
    id: str
    ref: str | None = None
    label: str | None = None


class NotificationOut(CamelModel):
    """One item in the caller's notification feed.

    ``title_key`` + ``title_args`` are an i18n key and its interpolation values
    (the gateway owns *which* notification, the UI owns the localized copy — no
    English string is baked into the API). ``detail`` is a free string (a subject
    name) for the secondary line. ``ts`` is the relevant timestamp (a deadline
    for due/overdue items, the triggering event otherwise) and drives ordering.
    """

    type: str  # case_assigned | case_overdue | case_due_soon | sar_due_soon |
    #            sar_overdue | interdiction_hold | case_escalated | critical_alert
    severity: str  # critical | high | medium | low
    title_key: str
    title_args: dict = Field(default_factory=dict)
    detail: str = ""
    ts: int
    target: NotificationTarget


class NotificationsResponse(CamelModel):
    """The caller's feed + a count for the bell badge."""

    items: list[NotificationOut]
    count: int


# --- transactions (Module C substrate, ADR 0007) -----------------------------


# Value-time sanity bounds for ingested transactions (issue #359, F9): a negative
# epoch-ms crashes `business_day_of` (OSError on Windows `fromtimestamp`), and a
# far-future value games the monitoring windows and SLA clocks. Upper bound =
# 2100-01-01T00:00:00Z — far beyond any legitimate value time, well under overflow.
_TS_MAX_EPOCH_MS = 4_102_444_800_000


class TransactionIn(CamelModel):
    """One transaction in an ingest batch."""

    # String bounds mirror the transactions columns (issue #359, F9).
    ref: str = Field(
        ..., min_length=1, max_length=64, description="Source/external id (idempotency key)"
    )
    customer_id: str | None = Field(None, max_length=64, description="Customer ref or id")
    ts: int | None = Field(
        None,
        ge=0,
        le=_TS_MAX_EPOCH_MS,
        description="Epoch-ms value time; defaults to now",
    )
    amount: float = Field(..., ge=0)
    currency: str = Field("USD", max_length=8)
    direction: str = Field("credit", max_length=8, description="credit | debit")
    channel: str = Field(
        "transfer", max_length=16, description="cash | wire | transfer | atm | card"
    )
    counterparty_name: str | None = Field(None, max_length=512)
    counterparty_country: str | None = Field(None, max_length=64)
    description: str | None = Field(None, max_length=512)


class TransactionOut(CamelModel):
    id: str
    ref: str
    customer_id: str | None = None
    ts: int
    amount: float
    currency: str
    direction: str
    channel: str
    counterparty_name: str | None = None
    counterparty_country: str | None = None
    description: str | None = None
    ingest_batch_id: str | None = None
    ingested_ts: int
    alert_ids: list[str] = Field(default_factory=list)
    # Interdiction disposition derived from the payment's linked
    # counterparty-sanctions alerts (issue #295): None when the payment has no
    # interdiction alert; otherwise the worst-standing linked alert's state —
    # "held" (payment under hold) > "flagged" (open, not yet held) > "released"
    # (adjudicated false positive). NB: this is interdiction-ALERT adjudication
    # state, not a settlement stop (no core-banking feed in this slice).
    interdiction_status: str | None = None


class IngestResult(CamelModel):
    """Outcome of a transaction ingest batch + the alerts it raised."""

    batch_id: str
    received: int
    stored: int
    duplicates: int
    unmatched: int
    alerts_created: int
    # Counterparties that could NOT be screened because yente errored (issue
    # #295): the batch fails CLOSED — each raises a high-severity review alert
    # and is counted here so the screening outage is operator-visible, never
    # silently accepted as cleared.
    screening_failures: int = 0
    # CTR obligations created or grown by this batch (issue #302): same-day cash
    # aggregated per customer that met the threshold. A volume-driven filing
    # obligation, not a suspicion alert — surfaced here for operator visibility.
    ctr_reports: int = 0
    # Shared-counterparty network alerts raised or grown by this batch (issue
    # #315): a counterparty newly shared by >= the funnel threshold of customers
    # — a hidden link between accounts surfaced by the graph engine (ADR 0016).
    network_alerts: int = 0
    alerts: list[AlertOut] = Field(default_factory=list)


# --- cross-entity structured query (issue #301) ------------------------------
# The canonical AML investigative cut: JOIN a payment to the OWNING customer so a
# single predicate can span both tables ("cash >10k to high-risk countries for
# high-risk/PEP customers in the last 30 days"). Every field is optional and the
# supplied ones are AND-ed. Bounded first slice — a handful of range/set
# operators, no free-text DSL, no OR-of-groups, no graph (all documented
# follow-ups). See docs/AUDIT_CONSOLIDATION.md §6.

# Closed vocabularies for the set/scalar predicates. Validated here so a bad
# value is a 422 at the boundary, never a silent empty result.
_AMOUNT_OPS = ("gte", "lte", "eq", "between")
_DIRECTIONS = ("credit", "debit")
_CHANNELS = ("cash", "wire", "transfer", "atm", "card")
_RISK_BANDS = ("high", "medium", "low", "unscored")
_CUSTOMER_STATUSES = ("pending", "active", "rejected", "inactive")


class QueryRequest(CamelModel):
    """A structured predicate over transactions joined to their owning customer.

    All fields optional; the supplied ones are AND-ed. Transaction predicates
    filter the ``transactions`` table; customer predicates filter the joined
    ``customers`` row (the join is the whole point — these attributes live only
    on the customer). Sets are matched with ``IN`` (any-of); ranges/ops with the
    obvious comparison. An empty predicate returns a bounded, ordered page of the
    whole book.
    """

    # --- transaction predicates ----------------------------------------------
    amount_op: str | None = Field(
        None, description="gte | lte | eq | between (pairs with amount/amountMax)"
    )
    amount: float | None = Field(None, ge=0, description="amount bound (the single value, or range min)")
    amount_max: float | None = Field(None, ge=0, description="upper bound for amountOp='between'")
    currency: str | None = Field(None, max_length=8)
    direction: str | None = Field(None, description="credit | debit")
    channel: str | None = Field(None, description="cash | wire | transfer | atm | card")
    counterparty_countries: list[str] = Field(
        default_factory=list, description="counterparty country IN {set} (ISO codes)"
    )
    date_from: int | None = Field(None, ge=0, description="posted-date range start (epoch-ms)")
    date_to: int | None = Field(None, ge=0, description="posted-date range end (epoch-ms)")

    # --- customer predicates (the join) --------------------------------------
    customer_risk: list[str] = Field(
        default_factory=list, description="owning-customer risk band IN {set}"
    )
    customer_nationalities: list[str] = Field(
        default_factory=list, description="owning-customer nationality IN {set} (ISO codes)"
    )
    customer_status: str | None = Field(
        None, description="owning-customer status: pending | active | rejected | inactive"
    )
    # PEP / sanctions screening flags. These are DISTINCT from ``customerRisk`` —
    # the CDD band can be medium/high for geography/occupation/override while the
    # customer is (or is not) a PEP; ``customerRisk=high`` is NOT a PEP filter. The
    # flags are derived at onboarding by the rating engine (``risk_rating`` FLAG
    # factors) and persisted on the customer (``risk_factors`` key membership /
    # ``risk_reasons``); the query filters on that persisted representation. When
    # true, only customers carrying that screening-derived flag match (AND-ed with
    # the rest); false/omitted is "don't care", never "must be absent".
    customer_pep: bool = Field(
        False, description="owning-customer is PEP-flagged from onboarding screening"
    )
    customer_sanctions: bool = Field(
        False, description="owning-customer carries a sanctions screening flag"
    )

    # --- paging ---------------------------------------------------------------
    limit: int = Field(50, ge=1, le=200, description="page size")
    offset: int = Field(0, ge=0)

    @field_validator("amount_op")
    @classmethod
    def _check_amount_op(cls, v: str | None) -> str | None:
        if v is not None and v not in _AMOUNT_OPS:
            raise ValueError(f"amountOp must be one of {', '.join(_AMOUNT_OPS)}")
        return v

    @field_validator("direction")
    @classmethod
    def _check_direction(cls, v: str | None) -> str | None:
        if v is not None and v not in _DIRECTIONS:
            raise ValueError(f"direction must be one of {', '.join(_DIRECTIONS)}")
        return v

    @field_validator("channel")
    @classmethod
    def _check_channel(cls, v: str | None) -> str | None:
        if v is not None and v not in _CHANNELS:
            raise ValueError(f"channel must be one of {', '.join(_CHANNELS)}")
        return v

    @field_validator("customer_status")
    @classmethod
    def _check_customer_status(cls, v: str | None) -> str | None:
        if v is not None and v not in _CUSTOMER_STATUSES:
            raise ValueError(f"customerStatus must be one of {', '.join(_CUSTOMER_STATUSES)}")
        return v

    @field_validator("customer_risk")
    @classmethod
    def _check_customer_risk(cls, v: list[str]) -> list[str]:
        bad = [b for b in v if b not in _RISK_BANDS]
        if bad:
            raise ValueError(f"customerRisk values must be one of {', '.join(_RISK_BANDS)}")
        return v

    @model_validator(mode="after")
    def _check_amount_pairing(self) -> "QueryRequest":
        if self.amount_op == "between":
            if self.amount is None or self.amount_max is None:
                raise ValueError("amountOp='between' requires both amount and amountMax")
            if self.amount_max < self.amount:
                raise ValueError("amountMax must be >= amount for a 'between' range")
        elif self.amount_op in {"gte", "lte", "eq"} and self.amount is None:
            raise ValueError(f"amountOp='{self.amount_op}' requires amount")
        return self


class QueryResultRow(CamelModel):
    """One matched payment + a flat summary of the customer it joins to.

    The transaction projection mirrors ``TransactionOut``'s core fields; the
    ``customer*`` fields are the joined customer summary that makes the cut
    investigative (the risk/nationality the transaction itself never carries).
    """

    # transaction projection
    id: str
    ref: str
    ts: int
    amount: float
    currency: str
    direction: str
    channel: str
    counterparty_name: str | None = None
    counterparty_country: str | None = None
    description: str | None = None
    # joined customer summary
    customer_id: str
    customer_ref: str
    customer_name: str
    customer_risk: str
    customer_nationality: str | None = None
    customer_status: str


class QueryResultOut(CamelModel):
    """A paged result set: the rows for this page + the true matching total."""

    rows: list[QueryResultRow] = Field(default_factory=list)
    total: int
    limit: int
    offset: int


# --- graph / network link analysis (Module C, issue #315, ADR 0016) ----------
# The proposal's monitoring "graph" promise: surface hidden links between
# accounts. Built over the customer master + the ingested transactions as the
# shared-counterparty graph (two customers paying the same counterparty are
# linked). Read-only projections of the pure ``app.graph`` engine — migration
# free (computed from existing rows). ``GraphNodeOut.kind`` is
# ``customer`` | ``counterparty``; a customer node deep-links to its profile.


class GraphNodeOut(CamelModel):
    """One vertex — an internal customer account or an external counterparty."""

    id: str
    kind: str  # customer | counterparty
    label: str
    degree: int = 0
    # customer-only (null on counterparty nodes)
    ref: str | None = None
    risk: str | None = None
    nationality: str | None = None
    status: str | None = None
    flags: list[str] = Field(default_factory=list)  # pep | sanctions
    # counterparty-only (null on customer nodes)
    country: str | None = None
    sanctioned: bool = False


class GraphEdgeOut(CamelModel):
    """One relationship — a customer ⇄ counterparty link aggregating payments."""

    source: str  # node id
    target: str  # node id
    txn_count: int = 0
    total_amount: float = 0.0
    currencies: list[str] = Field(default_factory=list)
    txn_refs: list[str] = Field(default_factory=list)
    flagged: bool = False
    last_ts: int = 0


class SharedCounterpartyOut(CamelModel):
    """A counterparty linking several customers — the hidden-link evidence."""

    id: str
    name: str
    country: str | None = None
    customer_count: int
    sanctioned: bool = False


class NetworkCustomerOut(CamelModel):
    """A customer member of a network (the deep-linkable account)."""

    id: str
    ref: str
    name: str
    risk: str


class NetworkSummaryOut(CamelModel):
    """A connected-component network: its risk, size and the links behind it.

    ``id`` is stable across calls (derived from the component's members) so the
    UI can select a network and re-fetch it. A network here is a component with
    **two or more linked customers** — a single account with its own
    counterparties is not a hidden link between accounts."""

    id: str
    risk: str  # high | medium | low
    reasons: list[str] = Field(default_factory=list)
    size: int  # total node count
    customer_count: int
    counterparty_count: int
    flagged: bool = False
    customers: list[NetworkCustomerOut] = Field(default_factory=list)
    shared_counterparties: list[SharedCounterpartyOut] = Field(default_factory=list)


class NetworkGraphOut(CamelModel):
    """A renderable subgraph (an ego network or a whole component) + its summary.

    ``center`` is the focal node id for an ego network (null for a component
    view); ``truncated`` flags that the node cap cut the expansion short."""

    nodes: list[GraphNodeOut] = Field(default_factory=list)
    edges: list[GraphEdgeOut] = Field(default_factory=list)
    center: str | None = None
    truncated: bool = False
    summary: NetworkSummaryOut | None = None


class NetworkOverviewOut(CamelModel):
    """Graph-wide counts + the highest-risk networks, for the landing view."""

    entity_count: int  # total nodes
    customer_count: int
    counterparty_count: int
    link_count: int  # edges
    network_count: int  # components with >= 2 linked customers
    funnel_count: int  # counterparties shared by >= funnel-threshold customers
    networks: list[NetworkSummaryOut] = Field(default_factory=list)


class NetworkPathOut(CamelModel):
    """A shortest connection path between two entities (BFS).

    ``found`` is whether a path exists; ``nodes``/``edges`` describe it in order;
    ``hops`` is the edge count (0 when the two ids are the same node)."""

    found: bool
    hops: int = 0
    nodes: list[GraphNodeOut] = Field(default_factory=list)
    edges: list[GraphEdgeOut] = Field(default_factory=list)


# --- admin user lifecycle (ADR 0008) ------------------------------------------


def _check_assignable(roles: list[str]) -> list[str]:
    # Local import keeps keycloak_admin schema-free (it returns plain dicts).
    from .keycloak_admin import ASSIGNABLE_ROLES

    bad = [r for r in roles if r not in ASSIGNABLE_ROLES]
    if bad:
        raise ValueError(
            f"roles not assignable: {', '.join(bad)} "
            f"(allowed: {', '.join(ASSIGNABLE_ROLES)})"
        )
    return roles


class AdminUserOut(CamelModel):
    """A realm user as the admin console sees it. Never carries credentials."""

    id: str
    username: str
    email: str | None = None
    first_name: str | None = None
    last_name: str | None = None
    enabled: bool = True
    roles: list[str] = Field(default_factory=list)
    created_ts: int | None = None


class AdminUserCreate(CamelModel):
    """Onboard a user. The temporary password must be changed at first login."""

    username: str = Field(..., min_length=2, max_length=128)
    email: str | None = None
    first_name: str | None = None
    last_name: str | None = None
    temporary_password: str = Field(..., min_length=8, max_length=128)
    roles: list[str] = Field(default_factory=lambda: ["analyst_l1"])

    @field_validator("roles")
    @classmethod
    def roles_assignable(cls, v: list[str]) -> list[str]:
        return _check_assignable(v)


class AdminRolesUpdate(CamelModel):
    """Replace a user's business-role set (whitelisted roles only)."""

    roles: list[str]

    @field_validator("roles")
    @classmethod
    def roles_assignable(cls, v: list[str]) -> list[str]:
        return _check_assignable(v)


class AdminEventOut(CamelModel):
    """Immutable user-lifecycle audit entry."""

    id: int
    ts: int
    actor: str
    action: str
    target_username: str
    detail: dict = Field(default_factory=dict)


# --- conversational assistant (ADR 0012) --------------------------------------


class AssistantConfigOut(CamelModel):
    """Runtime assistant state. ``available`` is what the UI gates the panel on:
    env switch AND db enabled AND an API key present. Never carries the key."""

    model: str
    enabled: bool
    available: bool
    updated_ts: int | None = None
    updated_by: str | None = None


class AssistantConfigUpdate(CamelModel):
    """Admin-set runtime config: model id + enabled flag (key stays env-only)."""

    model: str = Field(..., min_length=1, max_length=128)
    enabled: bool = True


class AssistantTestRequest(CamelModel):
    """Admin diagnostic (#151): which model id to ping (defaults to configured)."""

    model: str | None = Field(None, max_length=128)


class AssistantTestResult(CamelModel):
    """Outcome of pinging the LLM provider — never carries the API key."""

    ok: bool
    model: str
    latency_ms: int | None = None
    error: str | None = None


class AssistantConversationOut(CamelModel):
    """One chat thread of the calling user."""

    id: str
    title: str
    created_ts: int
    updated_ts: int


class AssistantLink(CamelModel):
    """A server-derived deep-link descriptor for a record a read tool returned
    (issue #197): the record ``type`` + ``id`` (and human ``ref``/``label`` when
    known), never a route the model chose. Rides ``tool_result`` frames live and
    is persisted on the tool message so a resumed thread keeps its "Open" cards."""

    type: str
    id: str
    ref: str | None = None
    label: str | None = None


class AssistantMessageOut(CamelModel):
    """A replayable conversation item. ``user``/``assistant`` carry ``content``;
    a ``tool`` item carries the activity the live UI rendered as a chip + cards —
    ``tool_status``/``summary``/``links`` plus the proposing call's ``args`` — so
    reopening a thread reconstructs it faithfully (issue #197)."""

    id: int
    ts: int
    role: str
    content: str
    tool_name: str | None = None
    tool_status: str | None = None
    summary: dict | None = None
    links: list[AssistantLink] | None = None
    args: dict | None = None


# --- admin: assistant operational status & action audit (issue #272) ----------


class AssistantActionOut(CamelModel):
    """One audited assistant tool invocation, projected for the admin activity
    view (issue #272). Deliberately a **privacy-safe subset** of the
    ``assistant_actions`` row: who ran which tool, the outcome, an error *class*
    (a coarse label, not the raw provider message), and when. It **never** carries
    the tool ``args`` or any chat content — those can hold screened-subject PII
    (AGENTS.md invariant 4)."""

    id: int
    ts: int  # epoch-ms
    actor: str
    tool: str
    status: str  # ok | refused | error
    error_class: str | None = None


class AssistantHealthOut(CamelModel):
    """Operational health of the assistant for the admin page (issue #272):
    availability (reusing ``config_state``), a 24h call breakdown so a misconfigured
    model surfaces without a user hitting the chat, and the last successful call's
    timestamp. No chat content or args — counts and timestamps only."""

    available: bool
    enabled: bool
    model: str
    ok_24h: int
    refused_24h: int
    error_24h: int
    total_24h: int
    last_ok_ts: int | None = None  # epoch-ms of the most recent ok action
    last_action_ts: int | None = None  # epoch-ms of the most recent action (any status)


# --- admin: sanctions data-source status (issue #270) ------------------------


class DatasetMetaOut(CamelModel):
    """Read-only metadata for one yente screening dataset (from GET /catalog).

    ``entity_count`` and ``last_export`` are read defensively from yente — the
    keys vary by version — and fall back to ``None`` when absent. ``composed_of``
    lists the member datasets of a composite collection (e.g. ``all``)."""

    name: str
    title: str
    entity_count: int | None = None
    last_export: int | None = None  # epoch-ms
    source_url: str | None = None
    composed_of: list[str] = Field(default_factory=list)


class SanctionsStatusOut(CamelModel):
    """Admin view of the sanctions data the platform screens against: per-dataset
    metadata for ``default``/``demo_local_blacklist``/``all``, the active dataset,
    yente index/version, and the managed-watchlist publication gap (issue #270).

    ``last_refresh_requested_ts``/``last_refresh_requested_by`` reflect the most
    recent ``POST /admin/sanctions/refresh`` (issue #271). They are ``None`` until
    an admin has requested a refresh. A refresh only records the request — yente
    5.3.0 has no HTTP reindex endpoint, so the actual reindex happens on a yente
    restart / auto-reindex (the stamp lets the UI reflect the pending request)."""

    datasets: list[DatasetMetaOut]
    active_dataset: str
    index_status: str  # ok | degraded | unavailable
    yente_version: str | None = None
    managed_watchlist_count: int
    managed_watchlist_pending_publish: int
    last_refresh_requested_ts: int | None = None  # epoch-ms
    last_refresh_requested_by: str | None = None
    # Managed-watchlist publication state (issue #291, A5 / M2 bridge). Read from
    # the most recent ``watchlist_published`` AdminEvent — None until a first
    # publish. ``published_entry_count`` is how many entries that snapshot held;
    # the live pending gap is the active count vs. that (computed in the route).
    last_published_ts: int | None = None  # epoch-ms
    last_published_by: str | None = None
    last_published_version: int | None = None  # epoch-ms version stamp
    published_entry_count: int | None = None
    pending_publish: int = 0


class WatchlistPublishOut(CamelModel):
    """Result of ``POST /admin/sanctions/publish`` (issue #291, A5 / M2 bridge).

    A publish snapshots the active managed list to a versioned MinIO object and
    records an immutable ``AdminEvent`` — **migration-free**, the audit log is the
    publish state. ``version`` is the epoch-ms stamp (also the storage key prefix).

    **Honest reindex scope:** yente 5.3.0 has no live HTTP reindex and reads its
    static manifest file at start-up, so this publishes the snapshot + records the
    version; yente picks it up on its next reindex/restart (or a future ARQ
    reindex, #26). ``message`` says so — entries do **not** become instantly
    screenable."""

    status: str  # always "published" in v1
    message: str
    version: int  # epoch-ms snapshot version
    key: str  # bucket/key of the versioned snapshot
    entry_count: int
    published_ts: int  # epoch-ms (== version)
    published_by: str


class SanctionsRefreshOut(CamelModel):
    """Result of ``POST /admin/sanctions/refresh`` (issue #271).

    v1 scope: the request is *recorded* (an immutable ``AdminEvent``); the actual
    yente reindex happens on the container restart / auto-reindex — there is no
    HTTP reindex endpoint in yente 5.3.0. ``status`` is always ``"requested"``."""

    status: str  # always "requested" in v1
    message: str
    requested_ts: int  # epoch-ms
    requested_by: str


# --- sanctions list explorer (issue #307) ------------------------------------


class ListInfoOut(CamelModel):
    """One constituent screening list, joining yente catalog metadata with the
    curated list-metadata dictionary (issue #307).

    The live half (``title``/``entity_count``/``last_export``/``source_url``)
    comes from yente's ``GET /catalog``; the curated half
    (``category``/``description``/``meaning``/``authority``) from
    ``app/list_metadata.py``, with a category-based fallback for an unknown list
    so every row is complete. ``meaning`` = what a subject **being on this list**
    implies for AML diligence (escalate / EDD / reputational review).

    **API contract (consumed by UI issues #307 + #308 — keep this shape
    stable):** ``{name, title, category, entityCount, lastExport, sourceUrl,
    description, meaning, authority}``. ``category`` is one of ``sanctions`` /
    ``pep`` / ``adverse_media`` / ``wanted`` / ``regulatory`` / ``other``."""

    name: str
    title: str
    category: str  # one of list_metadata.LIST_CATEGORIES
    entity_count: int | None = None
    last_export: int | None = None  # epoch-ms
    source_url: str | None = None
    description: str
    meaning: str
    authority: str


class ListsResponse(CamelModel):
    """The constituent screening lists for the explorer (``GET /sanctions/lists``).

    ``lists`` is the set of lists screening actually draws on — the OpenSanctions
    ``default`` collection's members plus the local ``demo_local_blacklist`` —
    each joined with its curated metadata. ``total`` is the count (for the UI).

    ``coverage_verified`` is the **AML honesty flag** (review P1): a list is only
    presented here when the **live yente catalog proves** it is part of the active
    screening corpus (a member of the ``default``/``all`` composite, or the local
    blacklist actually present in the catalog) — coverage is never *synthesized*
    from the curated dictionary. ``True`` means the catalog exposed composite
    membership and every row is catalog-proven; ``False`` means the catalog was
    reachable but too thin to prove membership (e.g. no ``composedOf`` exposed) —
    only the lists that *could* be proven are returned and the UI must say the
    coverage could not be verified. For AML, **unknown is not the same as present**:
    a missing local blacklist must surface as not-covered, never be assumed."""

    lists: list[ListInfoOut]
    total: int
    coverage_verified: bool


# --- admin: system & dependency health (issue #38, audit §5.2) ---------------


class DependencyHealthOut(CamelModel):
    """Health of one runtime dependency for the admin system board (issue #38).

    ``status`` is ``ok`` / ``degraded`` / ``down``. ``detail`` is a short
    operational note (counts, versions, exception *types*, status codes) —
    never a secret, token, or screened-subject attribute (invariant 4).
    ``latency_ms`` is ``None`` for checks that do no I/O (e.g. the assistant
    config look-up)."""

    name: str
    status: str  # ok | degraded | down
    detail: str
    latency_ms: float | None = None


class SystemHealthOut(CamelModel):
    """Aggregate health of the gateway's dependencies (issue #38, audit 8.4).

    ``overall`` is the worst dependency status (down > degraded > ok), so the
    admin sees the headline at a glance. ``dependencies`` carries each probe's
    result; ``checked_ts`` is when the board was assembled (epoch-ms). Admin-only
    — the full dependency topology is not exposed on the unauthenticated
    ``/health/ready`` probe."""

    overall: str  # ok | degraded | down
    dependencies: list[DependencyHealthOut]
    checked_ts: int  # epoch-ms


# --- configurable monitoring rules + simulation ("The Laboratory", ADR 0017) --

_Severity = Literal["critical", "high", "medium", "low"]


class RuleChangeOut(CamelModel):
    """One append-only ``monitoring_rule_changes`` audit row."""

    id: str
    ts: int
    actor: str
    type: str  # created | updated | enabled | disabled
    detail: dict = Field(default_factory=dict)


class MonitoringRuleOut(CamelModel):
    """A stored, manager-editable monitoring rule (sandbox-only v1, ADR 0017).

    ``params`` is the normalized per-typology threshold dict (camelCase keys, as
    validated by ``monitoring_rules.validate_params``). ``changes`` is populated
    only on the single-rule GET (the audit trail)."""

    id: str
    rule_key: str
    name: str
    typology: str
    params: dict = Field(default_factory=dict)
    severity: _Severity
    score: float
    enabled: bool
    version: int
    created_ts: int
    created_by: str
    updated_ts: int
    updated_by: str
    changes: list[RuleChangeOut] | None = None


class MonitoringRuleCreate(CamelModel):
    """Create a monitoring rule (manager-gated). ``params`` is validated against
    the typology by the route (422 on bad params / unknown typology)."""

    rule_key: str = Field(..., min_length=1, max_length=64)
    name: str = Field(..., min_length=1, max_length=256)
    typology: str
    params: dict = Field(default_factory=dict)
    severity: _Severity = "high"
    score: float = Field(0.8, ge=0.0, le=1.0)
    enabled: bool = True


class MonitoringRuleUpdate(CamelModel):
    """Patch a rule's tunables (manager-gated). Omitted fields are unchanged;
    ``typology`` and ``ruleKey`` are immutable (create a new rule instead)."""

    name: str | None = Field(None, min_length=1, max_length=256)
    params: dict | None = None
    severity: _Severity | None = None
    score: float | None = Field(None, ge=0.0, le=1.0)


class RuleConfigIn(CamelModel):
    """An ad-hoc rule config supplied directly to a simulation (not persisted).

    Lets an analyst try "what if structuring fired at 3 sub-$8k credits" without
    saving a rule. Reuse a stored rule's ``ruleKey`` to compare like-for-like in a
    Champion/Challenger diff; a fresh key shows purely as added volume."""

    rule_key: str = Field("candidate", min_length=1, max_length=64)
    name: str = Field("Candidate rule", min_length=1, max_length=256)
    typology: str
    params: dict = Field(default_factory=dict)
    severity: _Severity = "high"
    score: float = Field(0.8, ge=0.0, le=1.0)


class SimulateRequest(CamelModel):
    """Run a dry-run historical simulation (role floor; writes nothing).

    The **candidate** ruleset is, in precedence order: ``configs`` (ad-hoc) >
    ``ruleIds`` (specific stored rules) > ``candidate`` (a named set: ``stored`` =
    the enabled stored rules, ``live`` = the built-in defaults). The **champion**
    to diff against is ``compareTo`` (``live`` = built-in defaults, ``stored``, or
    ``none`` to skip the diff). The window is the last ``days`` (default
    ``simulation_default_days``) unless ``fromTs``/``toTs`` are given."""

    candidate: Literal["stored", "live"] = "stored"
    # Bounded so a read-floor caller can't amplify the inline replay cost — the
    # simulation runs synchronously (no ARQ offload yet); a reverse-proxy body/time
    # cap is still required for go-live.
    rule_ids: list[str] | None = Field(None, max_length=20)
    configs: list[RuleConfigIn] | None = Field(None, max_length=20)
    compare_to: Literal["live", "stored", "none"] = "live"
    days: int | None = Field(None, ge=1, le=3650)
    from_ts: int | None = None
    to_ts: int | None = None
    customer_id: str | None = None


class SimFire(CamelModel):
    """A rule that would have fired for a customer during the replay.

    ``count`` is the number of *distinct* would-fire alerts of this rule over the
    window (overlapping detections are merged into one); ``sample_txn_refs`` is a
    capped sample of the triggering transactions."""

    rule_key: str
    typology: str
    severity: str
    name: str
    count: int = 1
    sample_txn_refs: list[str] = Field(default_factory=list)


class PerCustomerSim(CamelModel):
    """A customer's would-fire alerts under one ruleset."""

    customer_id: str
    name: str
    fired: list[SimFire] = Field(default_factory=list)


class SimRunResult(CamelModel):
    """The outcome of replaying one ruleset over the scanned history.

    ``total`` is the count of distinct ``(customer, rule_key)`` alerts that would
    have fired (deduped per window, mirroring the live monitor's dedup)."""

    total: int
    by_typology: dict[str, int] = Field(default_factory=dict)
    by_severity: dict[str, int] = Field(default_factory=dict)
    per_customer: list[PerCustomerSim] = Field(default_factory=list)


class SimDiffRef(CamelModel):
    customer_id: str
    rule_key: str
    typology: str


class SimDiff(CamelModel):
    """Champion/Challenger delta, keyed by ``(customer, rule_key)``.

    ``added`` = would fire under the candidate but not the champion; ``removed`` =
    fires under the champion but not the candidate. The ``*_detail`` lists are
    capped samples for the UI."""

    added: int
    removed: int
    added_detail: list[SimDiffRef] = Field(default_factory=list)
    removed_detail: list[SimDiffRef] = Field(default_factory=list)


class SimWindow(CamelModel):
    from_ts: int
    to_ts: int
    days: int


class SimulationResult(CamelModel):
    """A dry-run simulation result (ADR 0017). **No alerts are persisted.**

    ``notes`` carries honesty flags: that this is a replay approximation (the
    candidate ruleset applied to past data, not a point-in-time re-run) and any
    truncation when the scanned set hit ``simulation_max_txns``."""

    scanned_txns: int
    scanned_customers: int
    truncated: bool
    window: SimWindow
    candidate: SimRunResult
    champion: SimRunResult | None = None
    diff: SimDiff | None = None
    notes: list[str] = Field(default_factory=list)
