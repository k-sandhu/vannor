import { freshToken } from "./auth";
import type {
  AlertRecord,
  CaseRecord,
  CtrReport,
  CtrStatus,
  CustomerKycUpdate,
  CustomerRecord,
  DocumentOwner,
  DocumentRecord,
  DocumentReviewUpdate,
  HistoryEntry,
  ImportResult,
  IngestResult,
  RiskLevel,
  RiskRating,
  SarReport,
  TransactionRecord,
  WatchlistEntry,
  WatchlistImport,
} from "./types";

export interface ScreenHit {
  id: string;
  caption: string | null;
  schema: string | null;
  score: number;
  match: boolean;
  datasets: string[];
  topics: string[];
  /** Selected FollowTheMoney properties passed through from yente (aliases,
   *  birthDate, nationality, country, position, …). Optional for back-compat. */
  properties?: Record<string, string[]>;
}

export interface ScreenResponse {
  dataset: string;
  total: number;
  hits: ScreenHit[];
}

export interface ScreenRequest {
  name: string;
  birth_date?: string;
  nationality?: string;
  /** Bank-grade identifiers — optional; map to FtM properties in the gateway. */
  id_number?: string;
  passport_number?: string;
  registration_number?: string;
  country?: string;
  address?: string;
  /** FollowTheMoney schema: Person | Company | Organization. */
  entity_schema?: string;
  /** Recorded screening dataset. The gateway IGNORES this by design — it always
   *  screens its configured dataset ("all") and echoes it back — and this UI
   *  always sends "all" (BF-22 / issue #149). Kept for provenance/back-compat;
   *  restoring a dataset chooser here would NOT narrow coverage. */
  dataset?: string;
  limit?: number;
  /** History origin: 'adhoc' | 'batch'. */
  source?: string;
}

/** Server-computed dashboard/analytics metrics (gateway GET /analytics/summary). */
export interface AnalyticsSummary {
  screens: number;
  totalCandidates: number;
  openCases: number;
  highRisk: number;
  riskDistribution: { high: number; medium: number; low: number };
  casesByStatus: Record<string, number>;
  activity: { date: string; count: number }[];
  // ADR 0007 roll-ups — additive; optional so older mocks still typecheck.
  openAlerts?: number;
  alertsByTypology?: Record<string, number>;
  alertsBySeverity?: Record<string, number>;
  customersTotal?: number;
  customerRisk?: Record<string, number>;
}

/** Body for opening a case from a screening hit. */
export interface CreateCaseBody {
  entityId: string;
  entityCaption: string;
  entitySchema: string | null;
  score: number;
  datasets: string[];
  topics: string[];
  subjectQuery: ScreenRequest;
  screeningRunId?: string | null;
}

// --- unified global search (ADR 0009) ----------------------------------------

export type SearchHitType =
  | "customer"
  | "case"
  | "alert"
  | "watchlist"
  | "transaction"
  | "screening";

/** A lightweight projection of one matched record; deep-linking happens off
 *  `type` + `id`. Optional fields exist only where the type has them. */
export interface SearchHit {
  type: SearchHitType;
  id: string;
  ref?: string | null;
  title: string;
  status?: string | null;
  risk?: string | null;
  severity?: string | null;
  typology?: string | null;
  amount?: number | null;
  currency?: string | null;
  channel?: string | null;
  /** Screening runs: candidate count. */
  total?: number | null;
  ts: number;
}

/** All matches of one entity type: true total + the capped top hits. */
export interface SearchGroup {
  type: SearchHitType;
  total: number;
  hits: SearchHit[];
}

export interface SearchResponse {
  query: string;
  groups: SearchGroup[];
}

/** Shared fetch wrapper: same-origin `/api/*`, bearer token, error→throw. */
async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...((init?.headers as Record<string, string>) ?? {}),
  };
  const token = await freshToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`/api${path}`, { ...init, headers });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Gateway ${res.status}: ${detail.slice(0, 200)}`);
  }
  return res.json() as Promise<T>;
}

/** Calls the gateway /screen route (also records the run to server history). */
export function screen(req: ScreenRequest): Promise<ScreenResponse> {
  return apiFetch<ScreenResponse>("/screen", { method: "POST", body: JSON.stringify(req) });
}

/** Unified search across all entity types (gateway GET /search, ADR 0009). */
export function globalSearch(q: string, limit = 5): Promise<SearchResponse> {
  const sp = new URLSearchParams({ q, limit: String(limit) });
  return apiFetch<SearchResponse>(`/search?${sp.toString()}`);
}

// --- history / cases / analytics --------------------------------------------

export function listHistory(
  params: number | { limit?: number; offset?: number; q?: string } = 200,
): Promise<HistoryEntry[]> {
  const p = typeof params === "number" ? { limit: params } : params;
  const sp = new URLSearchParams({ limit: String(p.limit ?? 200) });
  if (p.offset != null) sp.set("offset", String(p.offset));
  if (p.q) sp.set("q", p.q);
  return apiFetch<HistoryEntry[]>(`/history?${sp.toString()}`);
}

export function listCases(params: { status?: string; customerId?: string; q?: string } = {}): Promise<CaseRecord[]> {
  const sp = new URLSearchParams();
  if (params.status) sp.set("status", params.status);
  if (params.customerId) sp.set("customerId", params.customerId);
  if (params.q) sp.set("q", params.q);
  const qs = sp.toString();
  return apiFetch<CaseRecord[]>(`/cases${qs ? `?${qs}` : ""}`);
}

export function createCase(body: CreateCaseBody): Promise<CaseRecord> {
  return apiFetch<CaseRecord>("/cases", { method: "POST", body: JSON.stringify(body) });
}

export function setCaseStatusApi(id: string, status: string): Promise<CaseRecord> {
  return apiFetch<CaseRecord>(`/cases/${id}/status`, {
    method: "POST",
    body: JSON.stringify({ status }),
  });
}

export function addCaseNoteApi(id: string, text: string): Promise<CaseRecord> {
  return apiFetch<CaseRecord>(`/cases/${id}/notes`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

/** An eligible case owner for the manager's assign autocomplete (#297). */
export interface CaseAssignee {
  username: string;
  displayName: string;
  roles: string[];
}

/** Eligible case owners (enabled analysts/managers) for the assign autocomplete
 *  (#297). Manager-only on the gateway; returns `[]` when the Keycloak admin
 *  adapter isn't configured (dev/auth-disabled) — callers fall back to a
 *  free-text assignee box. */
export function listCaseAssignees(): Promise<CaseAssignee[]> {
  return apiFetch<CaseAssignee[]>("/cases/assignees");
}

/** Assign or claim a case (#297). A manager may assign to any analyst username;
 *  an analyst may only claim a case (assign to self) that is unassigned or
 *  theirs — the gateway enforces the role logic (reassigning another's → 403).
 *  An optional handoff `note` is appended to the case decision log so the new
 *  owner has context. */
export function assignCase(id: string, assignee: string, note?: string): Promise<CaseRecord> {
  const trimmed = note?.trim();
  return apiFetch<CaseRecord>(`/cases/${id}/assign`, {
    method: "POST",
    body: JSON.stringify(trimmed ? { assignee, note: trimmed } : { assignee }),
  });
}

export function getAnalytics(days = 14): Promise<AnalyticsSummary> {
  return apiFetch<AnalyticsSummary>(`/analytics/summary?days=${days}`);
}

// sar (#296) — the filing object on a confirmed case: narrative draft, deadline
// clock, and the manager-gated file / no-file decision.

/** The SAR/STR report for a case, or null when none has been drafted (404). */
export async function getSar(caseId: string): Promise<SarReport | null> {
  try {
    return await apiFetch<SarReport>(`/cases/${caseId}/sar`);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Gateway 404")) return null;
    throw err;
  }
}

/** Create (or return the existing) SAR draft for a confirmed case. */
export function createSar(caseId: string): Promise<SarReport> {
  return apiFetch<SarReport>(`/cases/${caseId}/sar`, { method: "POST" });
}

/** Edit the SAR narrative draft. */
export function updateSarNarrative(caseId: string, narrative: string): Promise<SarReport> {
  return apiFetch<SarReport>(`/cases/${caseId}/sar`, {
    method: "PATCH",
    body: JSON.stringify({ narrative }),
  });
}

/** File (with a regulator reference) or no-file (with a rationale) a SAR. */
export function decideSar(
  caseId: string,
  body: { decision: "file"; filedRef: string } | { decision: "no_file"; rationale: string },
): Promise<SarReport> {
  return apiFetch<SarReport>(`/cases/${caseId}/sar/decision`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// ctr (#302) — the objective-reporting filing object: same-day cash aggregated
// over the CTR threshold per customer/day, with a deadline clock and the
// manager-gated file / exempt decision. CTR obligations are created
// automatically during transaction ingest — the UI only lists & decides them.

/** Filters for the CTR obligations queue (gateway GET /ctr). */
export interface CtrListParams {
  status?: CtrStatus | "all";
  customerId?: string;
  overdue?: boolean;
}

/** The CTR obligations queue (newest deadline first). */
export function listCtr(params: CtrListParams = {}): Promise<CtrReport[]> {
  const q = new URLSearchParams();
  if (params.status) q.set("status", params.status);
  if (params.customerId) q.set("customerId", params.customerId);
  if (params.overdue) q.set("overdue", "true");
  const qs = q.toString();
  return apiFetch<CtrReport[]>(`/ctr${qs ? `?${qs}` : ""}`);
}

/** A customer's CTR obligations (all statuses). */
export function listCustomerCtr(customerId: string): Promise<CtrReport[]> {
  return apiFetch<CtrReport[]>(`/customers/${customerId}/ctr`);
}

/** File (with a regulator reference) or exempt (with a rationale) a CTR. */
export function decideCtr(
  ctrId: string,
  body: { decision: "file"; filedRef: string } | { decision: "exempt"; rationale: string },
): Promise<CtrReport> {
  return apiFetch<CtrReport>(`/ctr/${ctrId}/decision`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// --- watchlist management (Module B) ----------------------------------------

/** Fields accepted when creating/editing a watchlist entry. */
export interface WatchlistEntryInput {
  id?: string;
  schema: string;
  name: string;
  aliases: string[];
  birthDate?: string | null;
  nationality?: string | null;
  idNumber?: string | null;
  passportNumber?: string | null;
  registrationNumber?: string | null;
  address?: string | null;
  topics: string[];
  notes?: string | null;
}

export function listWatchlist(status = "active", q = ""): Promise<WatchlistEntry[]> {
  const params = new URLSearchParams({ status });
  if (q) params.set("q", q);
  return apiFetch<WatchlistEntry[]>(`/watchlist?${params.toString()}`);
}

export function createWatchlistEntry(body: WatchlistEntryInput): Promise<WatchlistEntry> {
  return apiFetch<WatchlistEntry>("/watchlist", { method: "POST", body: JSON.stringify(body) });
}

export function updateWatchlistEntry(
  id: string,
  patch: Partial<WatchlistEntryInput>,
): Promise<WatchlistEntry> {
  return apiFetch<WatchlistEntry>(`/watchlist/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deactivateWatchlistEntry(id: string): Promise<WatchlistEntry> {
  return apiFetch<WatchlistEntry>(`/watchlist/${encodeURIComponent(id)}/deactivate`, {
    method: "POST",
  });
}

export function listWatchlistImports(): Promise<WatchlistImport[]> {
  return apiFetch<WatchlistImport[]>("/watchlist/imports");
}

// --- customers / onboarding (ADR 0007) --------------------------------------

export interface OnboardCustomerInput {
  name: string;
  schema?: string;
  nationality?: string | null;
  branch?: string;
  birthDate?: string | null;
  idNumber?: string | null;
  passportNumber?: string | null;
  registrationNumber?: string | null;
  address?: string | null;
}

export function listCustomers(
  params: { status?: string; q?: string; risk?: string } = {},
): Promise<CustomerRecord[]> {
  const sp = new URLSearchParams();
  if (params.status && params.status !== "all") sp.set("status", params.status);
  if (params.q) sp.set("q", params.q);
  if (params.risk) sp.set("risk", params.risk);
  const qs = sp.toString();
  return apiFetch<CustomerRecord[]>(`/customers${qs ? `?${qs}` : ""}`);
}

export function getCustomer(id: string): Promise<CustomerRecord> {
  return apiFetch<CustomerRecord>(`/customers/${encodeURIComponent(id)}`);
}

export function onboardCustomer(body: OnboardCustomerInput): Promise<CustomerRecord> {
  return apiFetch<CustomerRecord>("/customers", { method: "POST", body: JSON.stringify(body) });
}

export function decideCustomer(
  id: string,
  decision: "activate" | "reject",
  note?: string,
): Promise<CustomerRecord> {
  return apiFetch<CustomerRecord>(`/customers/${encodeURIComponent(id)}/decision`, {
    method: "POST",
    body: JSON.stringify({ decision, note }),
  });
}

/** Update a customer's KYC / EDD fields (issue #269). Only the supplied fields
 * change; display/context only — does not affect risk band or status. */
export function updateCustomerKyc(
  id: string,
  body: CustomerKycUpdate,
): Promise<CustomerRecord> {
  return apiFetch<CustomerRecord>(`/customers/${encodeURIComponent(id)}/kyc`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/** Manager override of a customer's risk band (issue #290, R1; maker-checker).
 * A non-empty rationale is required (the gateway 422s otherwise). */
export function overrideCustomerRiskRating(
  id: string,
  band: RiskLevel,
  rationale: string,
): Promise<CustomerRecord> {
  return apiFetch<CustomerRecord>(`/customers/${encodeURIComponent(id)}/risk-rating`, {
    method: "POST",
    body: JSON.stringify({ band, rationale }),
  });
}

/** The customer's effective-dated rating history (computed + overrides),
 * newest first — append-only (issue #290). */
export function listCustomerRiskRatings(id: string): Promise<RiskRating[]> {
  return apiFetch<RiskRating[]>(`/customers/${encodeURIComponent(id)}/risk-ratings`);
}

// --- alerts (ADR 0007) ------------------------------------------------------

export function listAlerts(
  params: {
    status?: string;
    severity?: string;
    typology?: string;
    source?: string;
    customerId?: string;
    q?: string;
    /** Targeted source-alert lookup for a case (issue #105). */
    caseId?: string;
  } = {},
): Promise<AlertRecord[]> {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) sp.set(k, v);
  const qs = sp.toString();
  return apiFetch<AlertRecord[]>(`/alerts${qs ? `?${qs}` : ""}`);
}

export function getAlert(id: string): Promise<AlertRecord> {
  return apiFetch<AlertRecord>(`/alerts/${encodeURIComponent(id)}`);
}

/** Open (or reuse) a Case from an alert; the gateway returns the Case. */
export function escalateAlert(id: string): Promise<CaseRecord> {
  return apiFetch<CaseRecord>(`/alerts/${encodeURIComponent(id)}/escalate`, { method: "POST" });
}

export function dismissAlert(id: string, reason: string): Promise<AlertRecord> {
  return apiFetch<AlertRecord>(`/alerts/${encodeURIComponent(id)}/dismiss`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

// interdiction (#295) — hold/release a flagged payment on a sanctions-counterparty
// alert (manager-gated). Hold marks the payment held; release requires a
// false-positive rationale (match adjudication).
export function holdAlert(id: string): Promise<AlertRecord> {
  return apiFetch<AlertRecord>(`/alerts/${encodeURIComponent(id)}/hold`, { method: "POST" });
}

export function releaseAlert(id: string, rationale: string): Promise<AlertRecord> {
  return apiFetch<AlertRecord>(`/alerts/${encodeURIComponent(id)}/release`, {
    method: "POST",
    body: JSON.stringify({ rationale }),
  });
}

// --- transactions + monitoring (ADR 0007) -----------------------------------

export interface TransactionInput {
  ref: string;
  customerId?: string | null;
  ts?: number | null;
  amount: number;
  currency?: string;
  direction?: string;
  channel?: string;
  counterpartyName?: string | null;
  counterpartyCountry?: string | null;
  description?: string | null;
}

export interface TransactionListParams {
  customerId?: string;
  dateFrom?: number;
  dateTo?: number;
  direction?: string;
  channel?: string;
  minAmount?: number;
  country?: string;
  limit?: number;
  offset?: number;
}

export function listTransactions(
  params: string | TransactionListParams = {},
  limit = 200,
): Promise<TransactionRecord[]> {
  const p = typeof params === "string" ? { customerId: params, limit } : params;
  const sp = new URLSearchParams({ limit: String(p.limit ?? limit) });
  if (p.customerId) sp.set("customerId", p.customerId);
  if (p.dateFrom != null) sp.set("date_from", String(p.dateFrom));
  if (p.dateTo != null) sp.set("date_to", String(p.dateTo));
  if (p.direction) sp.set("direction", p.direction);
  if (p.channel) sp.set("channel", p.channel);
  if (p.minAmount != null) sp.set("min_amount", String(p.minAmount));
  if (p.country) sp.set("country", p.country);
  if (p.offset != null) sp.set("offset", String(p.offset));
  return apiFetch<TransactionRecord[]>(`/transactions?${sp.toString()}`);
}

export function ingestTransactions(batch: TransactionInput[]): Promise<IngestResult> {
  return apiFetch<IngestResult>("/transactions", { method: "POST", body: JSON.stringify(batch) });
}

// --- admin: user lifecycle (ADR 0008) ----------------------------------------

/** A realm user as the admin console sees it (never carries credentials). */
export interface AdminUser {
  id: string;
  username: string;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  enabled: boolean;
  roles: string[];
  createdTs?: number | null;
}

export interface AdminUserInput {
  username: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  /** Must be changed at first sign-in (Keycloak required action). */
  temporaryPassword: string;
  roles: string[];
}

/** Immutable user-lifecycle audit entry. */
export interface AdminEvent {
  id: number;
  ts: number;
  actor: string;
  action: string;
  targetUsername: string;
  detail: Record<string, unknown>;
}

export function listUsers(q = ""): Promise<AdminUser[]> {
  const sp = new URLSearchParams();
  if (q) sp.set("q", q);
  const qs = sp.toString();
  return apiFetch<AdminUser[]>(`/admin/users${qs ? `?${qs}` : ""}`);
}

export function createUser(body: AdminUserInput): Promise<AdminUser> {
  return apiFetch<AdminUser>("/admin/users", { method: "POST", body: JSON.stringify(body) });
}

export function setUserEnabled(id: string, enabled: boolean): Promise<AdminUser> {
  return apiFetch<AdminUser>(
    `/admin/users/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`,
    { method: "POST" },
  );
}

export function setUserRoles(id: string, roles: string[]): Promise<AdminUser> {
  return apiFetch<AdminUser>(`/admin/users/${encodeURIComponent(id)}/roles`, {
    method: "PUT",
    body: JSON.stringify({ roles }),
  });
}

export function listAdminEvents(limit = 50): Promise<AdminEvent[]> {
  return apiFetch<AdminEvent[]>(`/admin/events?limit=${limit}`);
}

// --- conversational assistant (ADR 0012) --------------------------------------

/** Runtime assistant state (gateway GET /assistant/config). Never carries the
 *  provider API key — that is env-only on the gateway by design. */
export interface AssistantConfig {
  model: string;
  enabled: boolean;
  available: boolean;
  updatedTs?: number | null;
  updatedBy?: string | null;
}

export function getAssistantConfig(): Promise<AssistantConfig> {
  return apiFetch<AssistantConfig>("/assistant/config");
}

/** Admin-only: set the runtime model id / enabled flag. */
export function setAssistantConfig(body: {
  model: string;
  enabled: boolean;
}): Promise<AssistantConfig> {
  return apiFetch<AssistantConfig>("/admin/assistant/config", {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

/** Outcome of the admin "test model" diagnostic (#151) — never carries the key. */
export interface AssistantTestResult {
  ok: boolean;
  model: string;
  latencyMs?: number | null;
  error?: string | null;
}

/** Admin-only: ping the LLM provider with a model id to verify it reaches the
 *  configured endpoint, so a typo is caught before a user opens the chat. */
export function testAssistantModel(model: string): Promise<AssistantTestResult> {
  return apiFetch<AssistantTestResult>("/admin/assistant/test", {
    method: "POST",
    body: JSON.stringify({ model }),
  });
}

// --- assistant ops (#272) -----------------------------------------------------

/** Operational health of the assistant (gateway GET /admin/assistant/status).
 *  Availability + a 24h ok/refused/error breakdown + the last successful call —
 *  counts and timestamps only, never chat content. (CamelModel uppercases the
 *  trailing `24h` token, so the keys are `ok24H`/`refused24H`/`error24H`/`total24H`.) */
export interface AssistantHealth {
  available: boolean;
  enabled: boolean;
  model: string;
  ok24H: number;
  refused24H: number;
  error24H: number;
  total24H: number;
  lastOkTs?: number | null;
  lastActionTs?: number | null;
}

/** One audited assistant tool action, privacy-safe projection (#272): tool /
 *  status / error class / ts / actor only — never the tool args or chat content. */
export interface AssistantAction {
  id: number;
  ts: number;
  actor: string;
  tool: string;
  status: "ok" | "refused" | "error";
  errorClass?: string | null;
}

/** Admin-only: assistant operational health summary. */
export function getAssistantHealth(): Promise<AssistantHealth> {
  return apiFetch<AssistantHealth>("/admin/assistant/status");
}

/** Admin-only: recent assistant tool actions, newest-first (no PII). */
export function listAssistantActions(limit = 50): Promise<AssistantAction[]> {
  return apiFetch<AssistantAction[]>(`/admin/assistant/actions?limit=${limit}`);
}

/** One of the caller's saved chat threads (gateway GET /assistant/conversations). */
export interface AssistantConversation {
  id: string;
  title: string;
  createdTs: number;
  updatedTs: number;
}

/** A replayable conversation item. `user`/`assistant` carry `content`; a `tool`
 *  item carries the activity the live UI rendered as a chip + per-record "Open"
 *  cards — status, the call's audit `summary`, the server-derived `links`, and
 *  the proposing call's `args` — so a resumed thread reconstructs it (issue #197). */
export interface AssistantMessage {
  id: number;
  ts: number;
  role: string; // "user" | "assistant" | "tool"
  content: string;
  toolName?: string | null;
  toolStatus?: "ok" | "refused" | "error" | null;
  summary?: Record<string, unknown> | null;
  links?: AssistantLink[] | null;
  args?: Record<string, unknown> | null;
}

/** The caller's own chat threads, most recently active first (owner-scoped). */
export function listAssistantConversations(): Promise<AssistantConversation[]> {
  return apiFetch<AssistantConversation[]>("/assistant/conversations");
}

/** Messages of one of the caller's conversations (404 for another user's id). */
export function getAssistantConversationMessages(id: string): Promise<AssistantMessage[]> {
  return apiFetch<AssistantMessage[]>(
    `/assistant/conversations/${encodeURIComponent(id)}/messages`,
  );
}

/** A deep-link descriptor for a record the assistant looked up (issue #197/#137).
 *  `type` reuses the unified-search vocabulary the UI maps to pages. The gateway
 *  derives these from the tool's real output, so a link always points at a record
 *  that was actually returned — never a model-invented id. */
export interface AssistantLink {
  type: SearchHitType;
  id: string;
  ref?: string | null;
  label?: string | null;
}

/** Frames the assistant socket sends (the subset the UI consumes). */
export type AssistantServerFrame =
  | { type: "auth_ok"; username: string; roles: string[]; model: string }
  | { type: "conversation"; conversationId: string }
  | { type: "delta"; text: string }
  | { type: "tool_call"; tool: string; args: Record<string, unknown> }
  | {
      type: "tool_result";
      tool: string;
      status: "ok" | "refused" | "error";
      summary?: Record<string, unknown>;
      /** Records this tool returned, ready to jump to (issue #197/#137). */
      links?: AssistantLink[];
    }
  | { type: "message_end"; messageId: number; conversationId: string; truncated?: boolean }
  | { type: "error"; code: string; message: string }
  | { type: "pong" };

/** Open the assistant chat WebSocket (ADR 0012). Browsers cannot set an
 *  Authorization header on a WebSocket, so the gateway authenticates the
 *  FIRST frame — sent automatically here with a fresh Keycloak token. */
export function openAssistantSocket(): WebSocket {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${window.location.host}/api/assistant/ws`);
  ws.addEventListener("open", () => {
    void freshToken()
      .then((token) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "auth", token: token ?? "dev" }));
        }
      })
      .catch(() => {
        if (ws.readyState === WebSocket.OPEN) ws.close(1008, "Authentication required");
      });
  });
  return ws;
}

/** Upload a CSV for bulk import. `commit=false` is a validation dry-run.
 *  Uses multipart/form-data, so it bypasses the JSON `apiFetch` wrapper. */
export async function importWatchlistCsv(file: File, commit: boolean): Promise<ImportResult> {
  const headers: Record<string, string> = {};
  const token = await freshToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const form = new FormData();
  form.append("file", file);

  const res = await fetch(`/api/watchlist/import?commit=${commit}`, {
    method: "POST",
    headers, // no Content-Type: the browser sets the multipart boundary
    body: form,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Gateway ${res.status}: ${detail.slice(0, 200)}`);
  }
  return res.json() as Promise<ImportResult>;
}

// --- client / KYC documents (ADR 0014) --------------------------------------
// Attached to a customer OR a case. Upload posts multipart and download fetches
// the bytes WITH the bearer token (a plain <a href> can't set Authorization, so
// it would 401) — same reason the CSV import bypasses apiFetch.

/** List a customer's or case's documents (metadata only). */
export function listDocuments(owner: DocumentOwner, id: string): Promise<DocumentRecord[]> {
  return apiFetch<DocumentRecord[]>(`/${owner}/${encodeURIComponent(id)}/documents`);
}

/** Upload a KYC / evidence document; returns the stored metadata. */
export async function uploadDocument(
  owner: DocumentOwner,
  id: string,
  file: File,
  docType: string,
): Promise<DocumentRecord> {
  const headers: Record<string, string> = {};
  const token = await freshToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const form = new FormData();
  form.append("file", file);
  form.append("doc_type", docType);

  const res = await fetch(`/api/${owner}/${encodeURIComponent(id)}/documents`, {
    method: "POST",
    headers, // no Content-Type: the browser sets the multipart boundary
    body: form,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Gateway ${res.status}: ${detail.slice(0, 200)}`);
  }
  return res.json() as Promise<DocumentRecord>;
}

/** Fetch a document's bytes (bearer-authenticated) as an object URL for inline
 *  preview/download. Callers must URL.revokeObjectURL(url) when done. */
export async function fetchDocumentBlobUrl(
  owner: DocumentOwner,
  id: string,
  docId: string,
): Promise<{ url: string; type: string }> {
  const headers: Record<string, string> = {};
  const token = await freshToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(
    `/api/${owner}/${encodeURIComponent(id)}/documents/${encodeURIComponent(docId)}`,
    { headers },
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Gateway ${res.status}: ${detail.slice(0, 200)}`);
  }
  const blob = await res.blob();
  return { url: URL.createObjectURL(blob), type: blob.type };
}

/** Record a review decision (accept/reject/expire) + expiry on a document
 *  (issue #238). `rejectionReason` is required by the gateway when rejecting. */
export function reviewDocument(
  owner: DocumentOwner,
  id: string,
  docId: string,
  body: DocumentReviewUpdate,
): Promise<DocumentRecord> {
  return apiFetch<DocumentRecord>(
    `/${owner}/${encodeURIComponent(id)}/documents/${encodeURIComponent(docId)}/review`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

// --- admin: sanctions data sources (#271) -------------------------------------

/** Read-only metadata for one yente screening dataset (gateway GET /catalog). */
export interface SanctionsDataset {
  name: string;
  title: string;
  entityCount?: number | null;
  lastExport?: number | null; // epoch-ms
  sourceUrl?: string | null;
  composedOf: string[];
}

/** Admin sanctions data-source status (GET /admin/sanctions/status). The
 *  lastRefreshRequested* fields reflect the most recent refresh request (#271). */
export interface SanctionsStatus {
  datasets: SanctionsDataset[];
  activeDataset: string;
  indexStatus: string; // ok | degraded | unavailable
  yenteVersion?: string | null;
  managedWatchlistCount: number;
  managedWatchlistPendingPublish: number;
  lastRefreshRequestedTs?: number | null;
  lastRefreshRequestedBy?: string | null;
  // Managed-watchlist publication state (#291, A5 / M2 bridge). Null until a
  // first publish. `pendingPublish` = active entries changed since that snapshot.
  lastPublishedTs?: number | null;
  lastPublishedBy?: string | null;
  lastPublishedVersion?: number | null;
  publishedEntryCount?: number | null;
  pendingPublish: number;
}

/** Result of POST /admin/sanctions/refresh — the request is recorded, not a
 *  live re-pull (yente reindexes on restart/auto-reindex). */
export interface SanctionsRefreshResult {
  status: string; // "requested"
  message: string;
  requestedTs: number;
  requestedBy: string;
}

/** Result of POST /admin/sanctions/publish — the managed list is snapshotted to a
 *  versioned MinIO object + an audit event; yente picks it up on its next
 *  reindex/restart (no live HTTP reindex in yente 5.3.0). (#291) */
export interface WatchlistPublishResult {
  status: string; // "published"
  message: string;
  version: number; // epoch-ms snapshot version
  key: string;
  entryCount: number;
  publishedTs: number;
  publishedBy: string;
}

/** A sanctions-list category (issue #307). The UI tones key off these exact
 *  strings (`cat-<category>` CSS classes). */
export type ListCategory =
  | "sanctions"
  | "pep"
  | "adverse_media"
  | "wanted"
  | "regulatory"
  | "other";

/** One constituent screening list for the explorer (GET /sanctions/lists, #307).
 *  Joins yente catalog metadata (title/entityCount/lastExport/sourceUrl) with the
 *  curated dictionary (category/description/meaning/authority). `meaning` is what
 *  a subject being ON the list implies for AML diligence. Shape is shared with
 *  UI issue #308 — keep it stable. */
export interface ListInfo {
  name: string;
  title: string;
  category: ListCategory;
  entityCount?: number | null;
  lastExport?: number | null; // epoch-ms
  sourceUrl?: string | null;
  description: string;
  meaning: string;
  authority: string;
}

/** The constituent lists for the explorer (GET /sanctions/lists). */
export interface ListsResponse {
  lists: ListInfo[];
  total: number;
  /** AML honesty flag (#307 review P1): `true` only when the live yente catalog
   *  PROVED the composite membership, so every row is in the active corpus.
   *  `false` = the catalog was reachable but too thin to prove membership — only
   *  the lists that could be proven are returned and the UI must say coverage
   *  could not be verified (unknown != present). */
  coverageVerified: boolean;
}

/** Role-floor (analysts allowed): the searchable list explorer's constituent
 *  lists, each with curated category/meaning/authority joined onto the live
 *  yente catalog metadata (#307). */
export function listSanctionsLists(): Promise<ListsResponse> {
  return apiFetch<ListsResponse>("/sanctions/lists");
}

/** Admin-only: load the sanctions data-source sync status. */
export function getSanctionsStatus(): Promise<SanctionsStatus> {
  return apiFetch<SanctionsStatus>("/admin/sanctions/status");
}

// --- sanctions-list metadata (#308; consumes sister issue #307) ---------------
// Human-readable context for a list/dataset code wherever it surfaces (screening
// hits, cases, alerts, the entity drawer): what the list IS and — critically for
// a non-expert analyst — WHAT BEING ON IT MEANS for AML (escalate vs EDD vs
// informational). Read-only, cached client-side (see lib/listMeta.ts). The
// `ListCategory`/`ListInfo`/`listSanctionsLists` contract is the canonical one
// defined above (sister issue #307, GET /sanctions/lists → ListsResponse).

/** Admin-only: request a sanctions-data refresh. Records an audit event and
 *  returns a status; the actual reindex happens on a yente restart/auto-reindex. */
export function triggerSanctionsRefresh(): Promise<SanctionsRefreshResult> {
  return apiFetch<SanctionsRefreshResult>("/admin/sanctions/refresh", { method: "POST" });
}

/** Admin-only: publish the managed watchlist as a yente FtM snapshot (#291).
 *  Snapshots the active list to MinIO + records an audit event; yente screens it
 *  on its next reindex/restart — entries are not instantly screenable. */
export function publishWatchlist(): Promise<WatchlistPublishResult> {
  return apiFetch<WatchlistPublishResult>("/admin/sanctions/publish", { method: "POST" });
}

// system health (#38)

/** Health of one runtime dependency on the admin system board (GET
 *  /admin/system/health). `status` is ok | degraded | down; `detail` is a short
 *  operational note (no secrets/PII); `latencyMs` is null for checks doing no I/O. */
export interface DependencyHealth {
  name: string;
  status: string; // ok | degraded | down
  detail: string;
  latencyMs?: number | null;
}

/** Aggregate dependency health (GET /admin/system/health). `overall` is the
 *  worst dependency status; `checkedTs` is when the board was assembled. */
export interface SystemHealth {
  overall: string; // ok | degraded | down
  dependencies: DependencyHealth[];
  checkedTs: number; // epoch-ms
}

/** Admin-only: load the system & dependency health board. */
export function getSystemHealth(): Promise<SystemHealth> {
  return apiFetch<SystemHealth>("/admin/system/health");
}

// --- cross-entity structured query (issue #301) ------------------------------

/** A structured predicate over transactions JOINED to their owning customer.
 *  Every field optional; the supplied ones are AND-ed by the gateway. Mirrors
 *  the gateway's `QueryRequest` (camelCase over the wire). */
export interface QueryRequest {
  // transaction predicates
  amountOp?: "gte" | "lte" | "eq" | "between";
  amount?: number;
  amountMax?: number;
  currency?: string;
  direction?: "credit" | "debit";
  channel?: "cash" | "wire" | "transfer" | "atm" | "card";
  counterpartyCountries?: string[];
  dateFrom?: number; // epoch-ms
  dateTo?: number; // epoch-ms
  // customer predicates (the join)
  customerRisk?: string[]; // high | medium | low | unscored
  customerNationalities?: string[];
  customerStatus?: "pending" | "active" | "rejected" | "inactive";
  // PEP / sanctions screening flags — distinct from the risk band (a PEP can be
  // medium; a high-risk customer need not be a PEP). When true, keep only
  // customers carrying that onboarding-screening flag.
  customerPep?: boolean;
  customerSanctions?: boolean;
  // paging
  limit?: number;
  offset?: number;
}

/** One matched payment + the joined customer summary (the risk/nationality the
 *  transaction itself never carries — the whole reason the join exists). */
export interface QueryResultRow {
  id: string;
  ref: string;
  ts: number;
  amount: number;
  currency: string;
  direction: string;
  channel: string;
  counterpartyName?: string | null;
  counterpartyCountry?: string | null;
  description?: string | null;
  customerId: string;
  customerRef: string;
  customerName: string;
  customerRisk: string;
  customerNationality?: string | null;
  customerStatus: string;
}

/** A paged result set: the rows for this page + the true matching total. */
export interface QueryResultOut {
  rows: QueryResultRow[];
  total: number;
  limit: number;
  offset: number;
}

/** Run a cross-entity structured query (gateway POST /query, issue #301). The
 *  predicate is a body, not a query string, so subject-shaped filters never hit
 *  access logs. */
export function runQuery(req: QueryRequest): Promise<QueryResultOut> {
  return apiFetch<QueryResultOut>("/query", {
    method: "POST",
    body: JSON.stringify(req),
  });
}

// notifications (#303)

/** Deep-link descriptor for the record a notification points at — the
 *  `{type,id,ref,label}` shape the assistant `links` / GlobalSearch use, mapped
 *  onto `lib/jump` by the bell popover. `type` is `case` | `alert`. */
export interface NotificationTarget {
  type: string;
  id: string;
  ref?: string | null;
  label?: string | null;
}

/** One item in the derived per-caller notification feed (GET /notifications).
 *  The gateway owns *which* notification (`titleKey` + `titleArgs` are an i18n
 *  key + its interpolation values) and the UI owns the localized copy, so no
 *  English string is baked into the API. `severity` drives the dot/colour;
 *  `ts` is the relevant timestamp (a deadline for due/overdue items). */
export interface NotificationItem {
  type: string; // case_overdue | case_due_soon | sar_due_soon | sar_overdue |
  //               interdiction_hold | case_escalated | critical_alert
  severity: string; // critical | high | medium | low
  titleKey: string;
  titleArgs: Record<string, string | number>;
  detail: string;
  ts: number;
  target: NotificationTarget;
}

/** The caller's notification feed + a count for the bell badge. */
export interface NotificationsResult {
  items: NotificationItem[];
  count: number;
}

/** Load the caller's derived notification feed. Anti-tipping-off scoping is
 *  enforced server-side — SAR-subject items only reach the owner/managers. */
export function listNotifications(): Promise<NotificationsResult> {
  return apiFetch<NotificationsResult>("/notifications");
}

// --- graph / network link analysis (issue #315, ADR 0016) --------------------
// The proposal's monitoring "graph" promise: surface hidden links between
// accounts. Read-only over the shared-counterparty graph (customers + their
// transactions). A `customer` node deep-links to its profile; a `counterparty`
// node is an external party. Mirrors the gateway's NetworkGraphOut (camelCase).

/** One vertex — an internal customer account or an external counterparty. */
export interface GraphNode {
  id: string;
  kind: "customer" | "counterparty";
  label: string;
  degree: number;
  // customer-only (null on counterparty nodes)
  ref?: string | null;
  risk?: string | null;
  nationality?: string | null;
  status?: string | null;
  flags: string[]; // pep | sanctions
  // counterparty-only (null on customer nodes)
  country?: string | null;
  sanctioned: boolean;
}

/** One relationship — a customer ⇄ counterparty link aggregating payments. */
export interface GraphEdge {
  source: string;
  target: string;
  txnCount: number;
  totalAmount: number;
  currencies: string[];
  txnRefs: string[];
  flagged: boolean;
  lastTs: number;
}

/** A counterparty linking several customers — the hidden-link evidence. */
export interface SharedCounterparty {
  id: string;
  name: string;
  country?: string | null;
  customerCount: number;
  sanctioned: boolean;
}

/** A customer member of a network (the deep-linkable account). */
export interface NetworkCustomer {
  id: string;
  ref: string;
  name: string;
  risk: string;
}

/** A connected-component network: its risk, size and the links behind it. */
export interface NetworkSummary {
  id: string;
  risk: string; // high | medium | low
  reasons: string[];
  size: number;
  customerCount: number;
  counterpartyCount: number;
  flagged: boolean;
  customers: NetworkCustomer[];
  sharedCounterparties: SharedCounterparty[];
}

/** A renderable subgraph (an ego network or a whole component) + its summary. */
export interface NetworkGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  center?: string | null;
  truncated: boolean;
  summary?: NetworkSummary | null;
}

/** Graph-wide counts + the highest-risk networks (the landing view). */
export interface NetworkOverview {
  entityCount: number;
  customerCount: number;
  counterpartyCount: number;
  linkCount: number;
  networkCount: number;
  funnelCount: number;
  networks: NetworkSummary[];
}

/** A shortest connection path between two entities (BFS). */
export interface NetworkPath {
  found: boolean;
  hops: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** Graph-wide counts + the highest-risk networks (gateway GET /network/overview). */
export function getNetworkOverview(): Promise<NetworkOverview> {
  return apiFetch<NetworkOverview>("/network/overview");
}

/** A customer's ego network (BFS subgraph) + its whole-network risk summary.
 *  404 only when the customer id is unknown to the graph. */
export function getCustomerNetwork(id: string, depth?: number): Promise<NetworkGraph> {
  const qs = depth != null ? `?depth=${depth}` : "";
  return apiFetch<NetworkGraph>(`/network/customers/${encodeURIComponent(id)}${qs}`);
}

/** A whole network (connected component) by its stable id. */
export function getNetworkDetail(id: string): Promise<NetworkGraph> {
  return apiFetch<NetworkGraph>(`/network/${encodeURIComponent(id)}`);
}

/** Shortest connection path between two entities (node ids: a customer id, or a
 *  `cp:<key>` counterparty id). `found=false` when they are in different
 *  networks. POST-not-needed: node ids are opaque, not subject-shaped. */
export function findNetworkPath(from: string, to: string): Promise<NetworkPath> {
  const sp = new URLSearchParams({ from, to });
  return apiFetch<NetworkPath>(`/network/path?${sp.toString()}`);
}
