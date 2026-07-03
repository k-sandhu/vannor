import type { ScreenHit, ScreenRequest } from "./api";

/** Coarse risk band derived from a hit's match score (see lib/risk.ts). */
export type RiskLevel = "high" | "medium" | "low";

/** A persisted record of one ad-hoc / batch screening run. */
export interface HistoryEntry {
  id: string;
  ts: number; // epoch ms
  /** Origin of the run: "adhoc" | "batch" | "onboarding" (server may add more). */
  source: string;
  query: ScreenRequest;
  total: number;
  topScore: number;
  topRisk: RiskLevel;
  /** Hits captured for later review (capped to keep localStorage small). */
  hits: ScreenHit[];
}

/** Lifecycle of an alert/case opened from a screening hit. */
export type CaseStatus = "open" | "in_review" | "escalated" | "confirmed" | "cleared";

export interface CaseNote {
  ts: number;
  author: string;
  text: string;
}

/** Immutable audit entry returned by the gateway. */
export interface CaseEvent {
  ts: number;
  actor: string;
  type: string; // created | status | note | assign | document | sar
  fromStatus?: string | null;
  toStatus?: string | null;
  text?: string | null;
}

/** A case raised against a matched entity — the analyst's unit of work.
 *  Shape mirrors the gateway's CaseOut (camelCase) so it deserializes directly. */
export interface CaseRecord {
  id: string;
  ref: string; // human reference, e.g. CASE-0007
  createdTs: number;
  updatedTs: number;
  subjectName: string; // the screened subject
  subjectQuery: ScreenRequest;
  screeningRunId: string | null;
  entityId: string; // matched entity id from yente
  entityCaption: string;
  entitySchema: string | null;
  score: number;
  risk: RiskLevel;
  datasets: string[];
  topics: string[];
  status: CaseStatus;
  assignee: string;
  openedBy: string;
  notes: CaseNote[];
  /** Full immutable audit trail (gateway). */
  events?: CaseEvent[];
  /** Legal next statuses from the state machine (gateway). */
  allowedTargets?: CaseStatus[];
  /** Server-owned, tiered SLA (#297). The gateway is authoritative; the client
   *  prefers these over its own flat constant. ``slaTier`` keys the window;
   *  ``slaDueTs`` = createdTs + the tier window; ``overdue`` is true only while
   *  the case is still active. Optional for back-compat with older payloads. */
  slaTier?: "critical" | "high" | "medium" | "low";
  slaDueTs?: number;
  overdue?: boolean;
}

/** SAR/STR filing object on a confirmed case (issue #296).
 *  Mirrors the gateway's SarReportOut (camelCase). */
export type SarStatus = "draft" | "filed" | "no_file";

export interface SarReport {
  id: string;
  caseId: string;
  status: SarStatus;
  createdTs: number;
  updatedTs: number;
  narrative: string;
  filingDueTs: number | null;
  decision: "file" | "no_file" | null;
  filedTs: number | null;
  filedRef: string | null;
  rationale: string | null;
  actor: string | null;
}

/** CTR (Currency/Cash Transaction Report) obligation — the objective-reporting
 *  filing object (issue #302). Mirrors the gateway's CtrReportOut (camelCase).
 *  A same-business-day cash aggregate that met the configured threshold, with a
 *  filing-deadline clock and a manager-gated file / exempt decision. */
export type CtrStatus = "draft" | "filed" | "exempt";

export interface CtrReport {
  id: string;
  customerId: string;
  businessDay: string; // YYYY-MM-DD (UTC)
  status: CtrStatus;
  createdTs: number;
  updatedTs: number;
  amount: number;
  currency: string;
  txnRefs: string[];
  filingDueTs: number | null;
  decision: "file" | "exempt" | null;
  decidedTs: number | null;
  filedRef: string | null;
  rationale: string | null;
  actor: string | null;
}

/** A managed entry in the custom local watchlist (Module B).
 *  Mirrors the gateway's WatchlistEntryOut (camelCase). */
export interface WatchlistEntry {
  id: string;
  schema: string; // Person | Company | Organization
  name: string;
  aliases: string[];
  birthDate: string | null;
  nationality: string | null;
  idNumber: string | null;
  passportNumber: string | null;
  registrationNumber: string | null;
  address: string | null;
  topics: string[];
  notes: string | null;
  status: "active" | "inactive";
  source: string; // manual | seed | csv:<batchId>
  createdTs: number;
  createdBy: string;
  updatedTs: number;
  updatedBy: string;
}

/** Per-row outcome of a CSV import (dry-run or commit). */
export interface ImportRowResult {
  row: number;
  name: string | null;
  schema: string | null;
  ok: boolean;
  duplicate: boolean;
  errors: string[];
}

/** Result of a bulk CSV import (gateway POST /watchlist/import). */
export interface ImportResult {
  batchId: string;
  committed: boolean;
  fileKey: string;
  filename: string;
  totalRows: number;
  valid: number;
  rejected: number;
  duplicates: number;
  preview: ImportRowResult[];
}

/** A past bulk-import batch (provenance index). */
export interface WatchlistImport {
  id: string;
  ts: number;
  actor: string;
  filename: string;
  fileKey: string;
  committed: boolean;
  totalRows: number;
  valid: number;
  rejected: number;
  duplicates: number;
}

// --- client / KYC documents (ADR 0014) --------------------------------------

export type DocumentOwner = "customers" | "cases";
export type DocType = "passport" | "id" | "proof_of_address" | "other";

/** Document review lifecycle (issue #238, Track D1). */
export type DocumentReviewStatus = "pending" | "accepted" | "rejected" | "expired";

/** A KYC / evidence document attached to a customer or case (gateway DocumentOut,
 *  camelCase). The internal storage object key is never sent to the client. */
export interface DocumentRecord {
  id: string;
  ownerType: string; // customer | case
  ownerId: string;
  docType: string; // passport | id | proof_of_address | other
  filename: string;
  contentType: string;
  sizeBytes: number;
  uploadedBy: string;
  uploadedTs: number;
  sha256?: string | null;
  // Review/evidence model (issue #238) — present on rows since the D1 migration;
  // optional so the readiness panels feature-detect against older payloads.
  reviewStatus?: DocumentReviewStatus;
  reviewedBy?: string | null;
  reviewedTs?: number | null;
  expiryDate?: string | null; // ISO YYYY-MM-DD
  rejectionReason?: string | null;
}

/** Body for POST /{owner}/{id}/documents/{docId}/review (issue #238). */
export interface DocumentReviewUpdate {
  reviewStatus: DocumentReviewStatus;
  expiryDate?: string | null; // ISO YYYY-MM-DD
  rejectionReason?: string | null;
}

// --- customers / alerts / transactions (ADR 0007) ---------------------------

export type CustomerStatus = "pending" | "active" | "rejected" | "inactive";
export type CustomerRisk = RiskLevel | "unscored";

/** Immutable customer audit entry (onboarding / screening / decision / kyc). */
export interface CustomerEvent {
  ts: number;
  actor: string;
  type: string; // created | screened | decision | note | document | kyc
  fromStatus?: string | null;
  toStatus?: string | null;
  text?: string | null;
}

/** Source-of-funds / source-of-wealth review state (issue #269). */
export type SofSowStatus = "unknown" | "provided" | "verified" | "missing";

/** One transparent factor behind a computed risk rating (issue #290, R1). */
export interface RatingFactor {
  key: string;
  label: string;
  weight: number;
  contribution: number;
  detail: string;
}

/** One effective-dated rating record (computed | override) — history entry. */
export interface RiskRating {
  ts: number;
  source: "computed" | "override";
  band: RiskLevel;
  score: number; // 0..100 factor score
  actor: string;
  rationale: string | null;
  factors: RatingFactor[];
}

/** A customer master record — mirrors the gateway CustomerOut (camelCase). */
export interface CustomerRecord {
  id: string;
  ref: string; // CUST-000001
  createdTs: number;
  updatedTs: number;
  name: string;
  schema: string; // Person | Company
  nationality: string | null;
  branch: string;
  birthDate: string | null;
  idNumber: string | null;
  passportNumber: string | null;
  registrationNumber: string | null;
  address: string | null;
  // Effective band: the manager override if one is in force, else the computed
  // band. `riskScore` is the 0..100 factor score (issue #290, R1).
  risk: CustomerRisk;
  riskScore: number;
  // Transparent rationale + override metadata (issue #290).
  riskFactors: RatingFactor[];
  riskOverrideBand: RiskLevel | null;
  riskOverrideBy: string | null;
  riskOverrideTs: number | null;
  riskOverrideRationale: string | null;
  status: CustomerStatus;
  screeningRunId: string | null;
  screenedTs: number | null;
  // KYC / EDD context (issue #269, Track D2) — display-only, optional.
  kycReviewTs: number | null;
  nextReviewTs: number | null;
  riskReasons: string[];
  sofStatus: SofSowStatus;
  sowStatus: SofSowStatus;
  occupation: string | null;
  businessActivity: string | null;
  expectedMonthlyTurnover: number | null;
  expectedCurrencies: string[];
  createdBy: string;
  openAlerts: number;
  events: CustomerEvent[];
}

/** Editable KYC / EDD subset for PATCH /customers/{id}/kyc (issue #269). */
export interface CustomerKycUpdate {
  kycReviewTs?: number | null;
  nextReviewTs?: number | null;
  sofStatus?: SofSowStatus;
  sowStatus?: SofSowStatus;
  occupation?: string | null;
  businessActivity?: string | null;
  expectedMonthlyTurnover?: number | null;
  expectedCurrencies?: string[];
  note?: string;
}

export type AlertSeverity = "critical" | "high" | "medium" | "low";
// `held` / `released` are the interdiction dispositions (issue #295): a flagged
// payment is held pending adjudication, then escalated (true positive) or
// released as a false positive.
export type AlertStatus = "new" | "in_review" | "escalated" | "dismissed" | "held" | "released";
export type AlertSource = "screening" | "monitoring" | "onboarding";

/** A first-class alert — mirrors the gateway AlertOut (camelCase). */
export interface AlertRecord {
  id: string;
  ref: string; // ALRT-0001
  createdTs: number;
  updatedTs: number;
  source: AlertSource;
  typology: string; // sanctions | pep | structuring | velocity | high_risk_country
  severity: AlertSeverity;
  score: number;
  customerId: string | null;
  subjectName: string;
  entityId: string | null;
  detail: Record<string, unknown>;
  status: AlertStatus;
  caseId: string | null;
  assignee: string;
  resolvedBy: string | null;
  resolvedTs: number | null;
  resolution: string | null;
}

/** An ingested transaction — mirrors the gateway TransactionOut (camelCase). */
export interface TransactionRecord {
  id: string;
  ref: string;
  customerId: string | null;
  ts: number;
  amount: number;
  currency: string;
  direction: string; // credit | debit
  channel: string; // cash | wire | transfer | atm | card
  counterpartyName: string | null;
  counterpartyCountry: string | null;
  description: string | null;
  ingestBatchId: string | null;
  ingestedTs: number;
  alertIds: string[];
  // Interdiction-alert state derived server-side from the payment's linked
  // counterparty-sanctions alerts (issue #295): "held" (under hold) | "flagged"
  // (open, not yet held) | "released" (adjudicated false positive) | null. This
  // is alert adjudication, NOT a settlement stop (no core-banking feed yet).
  interdictionStatus: "held" | "flagged" | "released" | null;
}

/** Outcome of a transaction ingest batch (gateway POST /transactions). */
export interface IngestResult {
  batchId: string;
  received: number;
  stored: number;
  duplicates: number;
  unmatched: number;
  alertsCreated: number;
  // Counterparties that could not be screened (yente errored) and so failed
  // closed into a mandatory-review alert (issue #295). Surfaced so an ingest
  // during a screening outage is operator-visible, never silently cleared.
  screeningFailures?: number;
  // CTR obligations created or grown by this batch (issue #302): a customer's
  // same-business-day per-currency cash that met the threshold. A volume-driven
  // regulatory filing obligation — surfaced so the manual-ingest operator knows
  // an obligation (with a filing deadline) was raised, never silently created.
  ctrReports?: number;
  // Shared-counterparty network alerts raised/grown by this batch (issue #315):
  // a counterparty newly shared by >= the funnel threshold of customers — a
  // hidden link between accounts surfaced by the graph engine (ADR 0016).
  networkAlerts?: number;
  alerts: AlertRecord[];
}

export const CUSTOMER_STATUSES: CustomerStatus[] = ["pending", "active", "rejected", "inactive"];
export const ALERT_SEVERITIES: AlertSeverity[] = ["critical", "high", "medium", "low"];
export const ALERT_TYPOLOGIES = [
  "sanctions",
  "sanctions_counterparty",
  "shared_counterparty_network",
  "pep",
  "structuring",
  "velocity",
  "high_risk_country",
] as const;
export const TXN_DIRECTIONS = ["credit", "debit"] as const;
export const TXN_CHANNELS = ["cash", "wire", "transfer", "atm", "card"] as const;

/** Colour-scheme preference: explicit, or follow the OS (see lib/theme.ts). */
export type ThemePref = "light" | "dark" | "system";

/** User-tunable preferences, persisted locally. */
export interface Settings {
  // NB: there is no `defaultDataset` preference. The gateway always screens its
  // configured dataset ("all") and ignores any caller-supplied dataset (BF-22 /
  // issue #149), so a user-tunable narrower dataset would be inert and
  // misleading. Coverage is fixed; see Screening/Settings.
  defaultEntityType: string; // Person | Company | Organization
  defaultLimit: number;
  /** Score >= highThreshold ⇒ high risk. */
  highThreshold: number;
  /** Score >= mediumThreshold ⇒ medium risk (else low). */
  mediumThreshold: number;
  theme: ThemePref;
  /** Persisted UI language (issue #361). Optional so pre-existing stored
   *  settings blobs stay valid; absent ⇒ English. Written by lib/lang.ts via
   *  i18next's languageChanged event; read pre-React by i18n.ts. */
  lang?: "en" | "ar";
}

/** localStorage key for the persisted Settings (read pre-React by lib/theme.ts). */
export const SETTINGS_KEY = "aml.analyst.settings.v1";

export const DEFAULT_SETTINGS: Settings = {
  defaultEntityType: "Person",
  defaultLimit: 10,
  highThreshold: 0.85,
  mediumThreshold: 0.6,
  theme: "system",
};

export const ENTITY_TYPES = ["Person", "Company", "Organization"] as const;
export const CASE_STATUSES: CaseStatus[] = [
  "open",
  "in_review",
  "escalated",
  "confirmed",
  "cleared",
];
