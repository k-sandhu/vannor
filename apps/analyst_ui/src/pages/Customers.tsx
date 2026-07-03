import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  decideCustomer,
  getCustomer,
  listAlerts,
  listCases,
  listCustomerCtr,
  listCustomers,
  listDocuments,
  listTransactions,
  onboardCustomer,
  overrideCustomerRiskRating,
} from "../api";
import { roles } from "../auth";
import { DataState } from "../components/DataState";
import { DocumentsPanel } from "../components/DocumentsPanel";
import { ReadinessBadge, ReadinessChecklist } from "../components/Readiness";
import { FilterBar, type ActiveFilter } from "../components/FilterBar";
import { FilterToolbar } from "../components/FilterToolbar";
import { SavedViews } from "../components/SavedViews";
import { IconCheck, IconClose, IconPlus, IconSearch, IconUsers } from "../components/icons";
import { useToast } from "../components/Toast";
import {
  AgeBadge,
  Button,
  Card,
  Drawer,
  EmptyState,
  Field,
  FreshnessStamp,
  GroupHeader,
  RowCheckbox,
  SectionHeader,
  Segmented,
  SelectAllHeader,
  SelectionBar,
  SortableTh,
  StatusPill,
  TableScroll,
  fieldClass,
} from "../components/ui";
import { download, toCSV } from "../lib/csv";
import { pct } from "../lib/format";
import { groupRows } from "../lib/group";
import {
  computeDocCompleteness,
  deriveReadiness,
  screeningFreshness,
  type ReadinessItem,
} from "../lib/readiness";
import {
  groupCollapseKey,
  initialGroupBy,
  persistGroupBy,
  readCollapsedGroupKeys,
  writeCollapsedGroupKeys,
} from "../lib/groupState";
import { jumpTo, setJump, takeJump } from "../lib/jump";
import { setLeafLabel } from "../lib/trail";
import { setPrefill } from "../lib/prefill";
import { hashParam, setHashParams } from "../lib/route";
import { useSelection } from "../lib/selection";
import { clickableRowProps } from "../lib/rowProps";
import { nextSort, sortRows, type SortDir, type SortState } from "../lib/sort";
import { useRouter } from "../router";
import {
  ENTITY_TYPES,
  type AlertRecord,
  type CaseRecord,
  type CtrReport,
  type CustomerRecord,
  type CustomerStatus,
  type DocumentRecord,
  type RatingFactor,
  type RiskLevel,
  type TransactionRecord,
} from "../types";

// Required KYC document types for a customer to be activation-ready (#268).
// Order is the order they render in the header checklist.
const REQUIRED_CUSTOMER_DOCS = ["passport", "id", "proof_of_address"];

const STATUS_PILL: Record<CustomerStatus, string> = {
  pending: "amber",
  active: "green",
  rejected: "red",
  inactive: "gray",
};

// CTR obligation status pill tone (issue #302): draft = outstanding (amber),
// filed (green), exempt (settled gray).
const CTR_STATUS_PILL: Record<CtrReport["status"], string> = {
  draft: "amber",
  filed: "green",
  exempt: "gray",
};

// Left-border / tint accent for high-risk customers (issue #101 / A5). Risk
// bands are high/medium/low, so the top band gets the (amber) urgency accent.
const RISK_URGENCY: Record<string, string> = { high: "row-urgent-high" };

// Profile "Alerts" tab rows accent by severity (issue #101).
const ALERT_SEVERITY_URGENCY: Record<string, string> = {
  critical: "row-urgent-critical",
  high: "row-urgent-high",
};

const STATUS_FILTERS = ["all", "pending", "active", "rejected"] as const;

// Risk sorts by band weight (unscored last), not alphabetically.
const RISK_RANK: Record<string, number> = { high: 3, medium: 2, low: 1, unscored: 0 };

type SortKey = "ref" | "name" | "risk" | "branch" | "status" | "alerts" | "created";
type GroupMode = "none" | "branch" | "risk" | "status";

const GROUP_OPTIONS: GroupMode[] = ["none", "branch", "risk", "status"];

const SORT_ACCESSORS: Record<SortKey, (c: CustomerRecord) => string | number | null> = {
  ref: (c) => c.ref,
  name: (c) => c.name,
  risk: (c) => RISK_RANK[c.risk] ?? 0,
  branch: (c) => c.branch || null,
  status: (c) => c.status,
  alerts: (c) => c.openAlerts,
  created: (c) => c.createdTs,
};

const SORT_DEFAULT: Record<SortKey, SortDir> = {
  ref: "asc",
  name: "asc",
  risk: "desc",
  branch: "asc",
  status: "asc",
  alerts: "desc",
  created: "desc",
};

function isManager(): boolean {
  return roles().some((r) => r === "manager_l2" || r === "admin");
}

function CustomerRiskPill({ risk }: { risk: CustomerRecord["risk"] }) {
  const { t } = useTranslation();
  if (risk === "unscored") return <span className="pill gray">{t("custRiskUnscored")}</span>;
  const cls = risk === "high" ? "red" : risk === "medium" ? "amber" : "green";
  return <span className={`pill ${cls}`}>{t(`risk_${risk}`)}</span>;
}

export function Customers() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { navigate } = useRouter();
  const manager = isManager();

  const [status, setStatus] = useState<string>(() => {
    const s = hashParam("status");
    return STATUS_FILTERS.includes(s as (typeof STATUS_FILTERS)[number]) ? s : "all";
  });
  const [risk, setRisk] = useState<string>(() => hashParam("risk"));
  const [q, setQ] = useState(() => hashParam("q"));
  const [rows, setRows] = useState<CustomerRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastLoaded, setLastLoaded] = useState<number | null>(null);
  const [selected, setSelected] = useState<CustomerRecord | null>(null);
  const [showOnboard, setShowOnboard] = useState(false);
  const [sort, setSort] = useState<SortState<SortKey> | null>(null);
  const [groupBy, setGroupBy] = useState<GroupMode>(() => initialGroupBy("customers", GROUP_OPTIONS, "none"));
  const [collapsedGroups, setCollapsedGroups] = useState(() => readCollapsedGroupKeys("customers"));
  // Bulk multi-select (issue #102): selection by customer id → CSV export of the
  // selection (reuses lib/csv; no gateway round-trip, no manager gate).
  const selection = useSelection();

  const visible = useMemo(() => sortRows(rows, sort, SORT_ACCESSORS), [rows, sort]);
  // Grouped list view (issue #100) with collapsible safety-rollup headers.
  const grouped = useMemo(() => {
    if (groupBy === "none") return [];
    const dimension = customerGroupDimension(groupBy, t);
    return groupRows(visible, (c) => customerGroupKey(c, groupBy), {
      labelFn: (key) => `${dimension} · ${customerGroupLabel(key, groupBy, t)}`,
      riskFn: (c) => c.risk,
      openCountFn: (c) => c.openAlerts,
      timestampFn: (c) => c.updatedTs,
      activeTimestampFn: (c) => (c.status === "pending" ? c.createdTs : null),
    });
  }, [visible, groupBy, t]);

  function changeGroupBy(next: GroupMode) {
    setGroupBy(next);
    persistGroupBy("customers", next);
  }

  function toggleGroup(key: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeCollapsedGroupKeys("customers", next);
      return next;
    });
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await listCustomers({ status, risk, q });
      setRows(data);
      setLastLoaded(Date.now());
      selection.prune(data.map((c) => c.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load customers");
    } finally {
      setLoading(false);
    }
    // selection.prune is stable; excluded to keep load identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, risk, q]);

  // Selection clears on filter change so an export never spans hidden rows.
  useEffect(() => {
    selection.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, risk, q]);

  // Export the selected customers to CSV (issue #102; reuses lib/csv).
  function exportSelectedCsv() {
    const chosen = rows.filter((c) => selection.isSelected(c.id));
    if (chosen.length === 0) return;
    const csv = toCSV(
      chosen.map((c) => ({
        ref: c.ref,
        name: c.name,
        schema: c.schema,
        nationality: c.nationality ?? "",
        risk: c.risk,
        status: c.status,
        branch: c.branch ?? "",
        openAlerts: c.openAlerts,
        createdTs: new Date(c.createdTs).toISOString(),
      })),
      [
        { key: "ref", header: t("custColRef") },
        { key: "name", header: t("custColName") },
        { key: "schema", header: t("entityType") },
        { key: "nationality", header: t("nationality") },
        { key: "risk", header: t("custColRisk") },
        { key: "status", header: t("custColStatus") },
        { key: "branch", header: t("custColBranch") },
        { key: "openAlerts", header: t("custColAlerts") },
        { key: "createdTs", header: t("custColCreated") },
      ],
    );
    download(`customers-${new Date().toISOString().slice(0, 10)}.csv`, csv);
    toast(t("bulkExportedToast", { n: chosen.length }));
    selection.clear();
  }

  // Refetch when the server-side filters change (search is submit-driven).
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, risk]);

  // Latest load(), so applying a saved view can refetch with the restored q
  // (which the submit-driven effect above wouldn't pick up on its own).
  const loadRef = useRef(load);
  loadRef.current = load;

  // Clearing the search chip resets `q` and re-runs the (otherwise submit-
  // driven) query. A nonce-effect refetches after the state commits, so the
  // request sees the cleared value rather than the stale closure.
  const [reloadNonce, setReloadNonce] = useState(0);
  const reloadArmed = useRef(false);
  useEffect(() => {
    if (!reloadArmed.current) {
      reloadArmed.current = true;
      return;
    }
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadNonce]);

  // Open a record handed off by the topbar search (one-shot).
  useEffect(() => {
    const id = takeJump("customers");
    if (id) void select(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function select(id: string) {
    try {
      setSelected(await getCustomer(id));
    } catch (e) {
      toast(e instanceof Error ? e.message : "Error", "error");
    }
  }

  async function decide(decision: "activate" | "reject") {
    if (!selected) return;
    try {
      const updated = await decideCustomer(selected.id, decision);
      setSelected(updated);
      setRows((rs) => rs.map((r) => (r.id === updated.id ? updated : r)));
      toast(t(decision === "activate" ? "custActivated" : "custRejected"));
    } catch (e) {
      toast(e instanceof Error ? e.message : "Error", "error");
    }
  }

  // Mirror the filter set into the URL hash (shareable, survives refresh; #103).
  // Idempotent; leaves params other code owns (e.g. `group`) untouched.
  useEffect(() => {
    setHashParams({ status: status === "all" ? null : status, risk, q: q.trim() });
  }, [status, risk, q]);

  // Per-tab counts on the status filter, over the loaded rows (Batch's
  // "Flagged (3)" semantics — fully accurate on the default "all" view).
  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = { all: rows.length };
    for (const s of STATUS_FILTERS) if (s !== "all") counts[s] = 0;
    for (const c of rows) counts[c.status] = (counts[c.status] ?? 0) + 1;
    return counts;
  }, [rows]);

  function clearAllFilters() {
    setStatus("all");
    setRisk("");
    setQ("");
  }

  // Saved views (issue #103): the current filterset, and how to restore one.
  const viewParams = { status: status === "all" ? "" : status, risk, q: q.trim() };
  function applyView(params: Record<string, string>) {
    const s = params.status ?? "";
    setStatus(STATUS_FILTERS.includes(s as (typeof STATUS_FILTERS)[number]) ? s : "all");
    setRisk(params.risk ?? "");
    setQ(params.q ?? "");
    // Refetch with the restored search on the next tick (state is async).
    setTimeout(() => void loadRef.current(), 0);
  }

  // Active-filter chips: each non-default filter, with a one-click clear.
  const activeFilters: ActiveFilter[] = [];
  if (status !== "all")
    activeFilters.push({
      key: "status",
      label: t("filterChipStatus", { value: t(`custStatus_${status}` as const, status) }),
      onClear: () => setStatus("all"),
    });
  if (risk)
    activeFilters.push({
      key: "risk",
      label: t("filterChipRisk", { value: risk === "unscored" ? t("custRiskUnscored") : t(`risk_${risk}` as const, risk) }),
      onClear: () => setRisk(""),
    });
  if (q.trim())
    activeFilters.push({
      key: "q",
      label: t("filterChipSearch", { value: q.trim() }),
      onClear: () => {
        setQ("");
        setReloadNonce((n) => n + 1);
      },
    });

  return (
    <div className="fill-host">
      <SectionHeader
        title={t("customersTitle")}
        subtitle={t("customersSubtitle")}
        action={
          <div className="row" style={{ gap: 12, alignItems: "center" }}>
            <FreshnessStamp ts={lastLoaded} busy={loading} onRefresh={() => void load()} />
            <Button variant="primary" onClick={() => setShowOnboard((v) => !v)}>
              <IconPlus />
              {t("custOnboard")}
            </Button>
          </div>
        }
      />

      {showOnboard && (
        <OnboardForm
          onClose={() => setShowOnboard(false)}
          onDone={(c) => {
            setShowOnboard(false);
            toast(t(c.status === "active" ? "custOutcomeActive" : "custOutcomePending"), c.status === "active" ? "success" : "info");
            void load();
            void select(c.id);
          }}
        />
      )}

      {selected ? (
        /* Full-width profile hub — the customer's whole story on one screen
           (transactions, alerts, cases, screening, audit; issue #104). */
        <CustomerProfile
          customer={selected}
          manager={manager}
          onBack={() => setSelected(null)}
          onDecide={(d) => void decide(d)}
          onUpdate={(updated) => {
            setSelected(updated);
            setRows((rs) => rs.map((r) => (r.id === updated.id ? updated : r)));
          }}
        />
      ) : (
        <>
          <div className="note blue" style={{ marginBottom: 16 }}>
            <IconCheck />
            <div>{t("custGateNote")}</div>
          </div>

          {/* Filters */}
          <FilterToolbar
            className="sticky"
            filters={
              <>
                <div className="seg" role="group" aria-label={t("filterStatus")}>
                  {STATUS_FILTERS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={status === s ? "on" : ""}
                      aria-pressed={status === s}
                      onClick={() => setStatus(s)}
                    >
                      {s === "all" ? t("all") : t(`custStatus_${s}` as const)}
                      <span className="seg-count">({statusCounts[s] ?? 0})</span>
                    </button>
                  ))}
                </div>
                <span style={{ color: "var(--ink-2)", fontSize: 12.5, alignSelf: "center" }}>
                  {t("filterRisk")}
                </span>
                <Segmented
                  value={risk === "" ? "all" : risk}
                  onChange={(v) => setRisk(v === "all" ? "" : v)}
                  ariaLabel={t("filterRisk")}
                  options={[
                    { value: "all", label: t("all") },
                    { value: "high", label: t("risk_high") },
                    { value: "medium", label: t("risk_medium") },
                    { value: "low", label: t("risk_low") },
                    // The dashboard risk-mix rollup drills through with risk=unscored
                    // (issue #108); the option here keeps that filter visible/clearable.
                    { value: "unscored", label: t("custRiskUnscored") },
                  ]}
                />
                <form
                  style={{ display: "flex", gap: 8 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void load();
                  }}
                >
                  <input
                    className={fieldClass}
                    style={{ width: 220 }}
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    placeholder={t("wlSearchPlaceholder")}
                    aria-label={t("search")}
                  />
                  <Button variant="secondary" type="submit">
                    <IconSearch />
                  </Button>
                </form>
              </>
            }
            viewControls={
              <>
                <Segmented<GroupMode>
                  value={groupBy}
                  onChange={changeGroupBy}
                  ariaLabel={t("groupBy")}
                  options={[
                    { value: "none", label: t("groupNone") },
                    { value: "branch", label: t("custColBranch") },
                    { value: "risk", label: t("custColRisk") },
                    { value: "status", label: t("custColStatus") },
                  ]}
                />
                <SavedViews
                  page="customers"
                  current={viewParams}
                  canSave={activeFilters.length > 0}
                  onApply={applyView}
                  onSaved={(name) => toast(t("saveViewToast", { name }))}
                />
              </>
            }
          />

          <FilterBar filters={activeFilters} onClearAll={clearAllFilters} />

          <SelectionBar count={selection.count} onClear={selection.clear}>
            <Button variant="secondary" className="sm" onClick={exportSelectedCsv}>
              {t("bulkExportCsv")}
            </Button>
          </SelectionBar>

          <Card className="fill-shell">
            <DataState loading={loading} error={error} onRetry={load} empty={rows.length === 0}>
              {rows.length === 0 ? (
                <div className="card-b">
                  <EmptyState icon={<IconUsers className="h-8 w-8" />} message={t("custNoCustomers")} />
                </div>
              ) : (
                <TableScroll>
                  <table className="tbl">
                  <thead>
                    <tr>
                      <SelectAllHeader
                        state={selection.headerStateFor(visible.map((c) => c.id))}
                        onToggle={() => selection.toggleVisible(visible.map((c) => c.id))}
                        label={t("selectAllRows")}
                      />
                      {(
                        [
                          ["ref", t("custColRef")],
                          ["name", t("custColName")],
                          ["risk", t("custColRisk")],
                          ["branch", t("custColBranch")],
                          ["status", t("custColStatus")],
                          ["alerts", t("custColAlerts")],
                          ["created", t("custColCreated")],
                        ] as [SortKey, string][]
                      ).map(([key, label]) => (
                        <SortableTh
                          key={key}
                          label={label}
                          sortKey={key}
                          sort={sort}
                          onSort={(k) => setSort(nextSort(sort, k, SORT_DEFAULT[k]))}
                        />
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {groupBy === "none"
                      ? visible.map((c) => renderCustomerRow(c, select, navigate, t, selection, visible))
                      : grouped.map((g) => {
                          const collapseKey = groupCollapseKey(groupBy, g.key);
                          const expanded = !collapsedGroups.has(collapseKey);
                          return (
                            <Fragment key={collapseKey}>
                              <tr className="group-row">
                                <td colSpan={8}>
                                  <GroupHeader
                                    label={g.label}
                                    aggregate={g.aggregate}
                                    expanded={expanded}
                                    onToggle={() => toggleGroup(collapseKey)}
                                    openText={t("groupOpenAlerts", { count: g.aggregate.openCount ?? 0 })}
                                  />
                                </td>
                              </tr>
                              {expanded && g.rows.map((c) => renderCustomerRow(c, select, navigate, t, selection, visible))}
                            </Fragment>
                          );
                        })}
                  </tbody>
                  </table>
                </TableScroll>
              )}
            </DataState>
          </Card>
        </>
      )}
    </div>
  );
}

// --- customer profile hub (issue #104) ---------------------------------------

type ProfileTab = "transactions" | "alerts" | "cases" | "ctr" | "documents" | "screening" | "audit";

const ALERT_SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
const ALERT_PILL: Record<string, string> = {
  critical: "red",
  high: "amber",
  medium: "blue",
  low: "gray",
};

const OVERRIDE_BANDS: RiskLevel[] = ["high", "medium", "low"];

/** The factor-based CDD risk rating + its transparent rationale + the manager
 *  override control (issue #290, audit R1). The rating is decoupled from the
 *  sanctions-match score: the band comes from a weighted multi-factor engine and
 *  this card shows *why* (the contributing factors) and, for managers, lets them
 *  override the band with a recorded rationale (maker-checker, server-enforced). */
function RiskRatingCard({
  customer,
  manager,
  onOverride,
}: {
  customer: CustomerRecord;
  manager: boolean;
  onOverride: (updated: CustomerRecord) => void;
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [showFactors, setShowFactors] = useState(false);
  const [band, setBand] = useState<RiskLevel>(
    customer.risk === "unscored" ? "medium" : (customer.risk as RiskLevel),
  );
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);

  const overridden = customer.riskOverrideBand != null;
  // Only the factors that actually moved the score, worst-first.
  const contributing = [...(customer.riskFactors ?? [])]
    .filter((f) => f.contribution > 0)
    .sort((a, b) => b.contribution - a.contribution);

  async function submit() {
    if (!rationale.trim()) {
      toast(t("custRiskOverrideRationaleRequired"), "error");
      return;
    }
    setBusy(true);
    try {
      const updated = await overrideCustomerRiskRating(customer.id, band, rationale.trim());
      onOverride(updated);
      toast(t("custRiskOverrideDone"));
      setOpen(false);
      setRationale("");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Error", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="note" style={{ marginBottom: 12 }}>
      <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
        <strong>{t("custRiskRatingTitle")}</strong>
        <CustomerRiskPill risk={customer.risk} />
        <span className="pill gray">
          {overridden ? t("custRiskRatingOverridden") : t("custRiskRatingComputed")}
        </span>
        <span className="sub mono">{t("custRiskScore", { score: Math.round(customer.riskScore) })}</span>
        {contributing.length > 0 && (
          <button type="button" className="lnk" onClick={() => setShowFactors((v) => !v)}>
            {t("custRiskWhy")} {showFactors ? "▾" : "▸"}
          </button>
        )}
        {manager ? (
          <button
            type="button"
            className="lnk"
            style={{ marginInlineStart: "auto" }}
            onClick={() => setOpen(true)}
          >
            {t("custRiskOverrideButton")}
          </button>
        ) : null}
      </div>

      {overridden && (
        <div className="sub" style={{ marginTop: 6 }}>
          {t("custRiskOverrideBy", { actor: customer.riskOverrideBy ?? "" })}
          {customer.riskOverrideRationale ? ` — ${customer.riskOverrideRationale}` : ""}
        </div>
      )}

      {showFactors && (
        <ul className="kv-list" style={{ marginTop: 8 }} aria-label={t("custRiskWhy")}>
          {contributing.length === 0 ? (
            <li className="sub">{t("custRiskNoFactors")}</li>
          ) : (
            contributing.map((f: RatingFactor) => (
              <li key={f.key} className="row" style={{ gap: 8, alignItems: "baseline" }}>
                <span className="pill amber mono">
                  {t("custRiskFactorContribution", { points: Math.round(f.contribution) })}
                </span>
                <span>
                  <strong>{f.label}</strong>
                  <span className="sub" style={{ marginInlineStart: 6 }}>
                    {f.detail}
                  </span>
                </span>
              </li>
            ))
          )}
        </ul>
      )}

      {manager && open && (
        <Drawer
          onClose={() => setOpen(false)}
          title={t("custRiskOverrideTitle")}
          subtitle={customer.name}
          width={420}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOpen(false)}>
                {t("close")}
              </Button>
              <Button
                variant="primary"
                onClick={() => void submit()}
                disabled={busy || !rationale.trim()}
              >
                {t("custRiskOverrideSubmit")}
              </Button>
            </>
          }
        >
          <div className="field">
            <span className="lbl">{t("custRiskOverrideBand")}</span>
            <Segmented
              value={band}
              onChange={(v) => setBand(v)}
              ariaLabel={t("custRiskOverrideBand")}
              options={OVERRIDE_BANDS.map((b) => ({ value: b, label: t(`risk_${b}`) }))}
            />
          </div>
          <Field label={t("custRiskOverrideRationale")}>
            <textarea
              className={fieldClass}
              rows={4}
              value={rationale}
              onChange={(e) => setRationale(e.target.value)}
              placeholder={t("custRiskOverrideRationalePlaceholder")}
            />
          </Field>
          <div className="note" style={{ marginTop: 4 }}>
            {t("custRiskOverrideComputedNote", {
              band:
                customer.risk === "unscored"
                  ? t("custRiskUnscored")
                  : t(`risk_${customer.risk}` as const),
            })}
          </div>
        </Drawer>
      )}
    </div>
  );
}

/** One customer's full story — summary header, then the linked records in
 *  tabbed sections. Each section deep-links to its full page pre-filtered. */
function CustomerProfile({
  customer,
  manager,
  onBack,
  onDecide,
  onUpdate,
}: {
  customer: CustomerRecord;
  manager: boolean;
  onBack: () => void;
  onDecide: (decision: "activate" | "reject") => void;
  onUpdate: (updated: CustomerRecord) => void;
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { navigate } = useRouter();

  const [tab, setTab] = useState<ProfileTab>("transactions");
  // The DocumentsPanel still loads its own list lazily and reports its count for
  // the tab badge; the header readiness needs the doc *types* up front, so we
  // also load a lightweight copy here (best-effort — a failure just degrades the
  // KYC completeness rows to "missing", never blocks the header).
  const [docsCount, setDocsCount] = useState<number | null>(null);
  const [headerDocs, setHeaderDocs] = useState<DocumentRecord[] | null>(null);
  // null = loading; [] = loaded empty. Sections degrade independently.
  const [txns, setTxns] = useState<TransactionRecord[] | null>(null);
  const [alerts, setAlerts] = useState<AlertRecord[] | null>(null);
  const [cases, setCases] = useState<CaseRecord[] | null>(null);
  const [ctrs, setCtrs] = useState<CtrReport[] | null>(null);
  const [sectionErr, setSectionErr] = useState<Partial<Record<"txns" | "alerts" | "cases" | "ctr", string>>>({});

  useEffect(() => {
    let active = true;
    setTxns(null);
    setAlerts(null);
    setCases(null);
    setCtrs(null);
    setHeaderDocs(null);
    setSectionErr({});
    const grab = <T,>(p: Promise<T[]>, set: (v: T[]) => void, key: "txns" | "alerts" | "cases" | "ctr") =>
      p
        .then((v) => {
          if (active) set(v);
        })
        .catch((e) => {
          if (!active) return;
          set([]);
          setSectionErr((m) => ({ ...m, [key]: e instanceof Error ? e.message : t("gatewayError") }));
        });
    void grab(listTransactions(customer.id), setTxns, "txns");
    void grab(listAlerts({ customerId: customer.id, status: "all" }), setAlerts, "alerts");
    void grab(listCases({ customerId: customer.id }), setCases, "cases");
    void grab(listCustomerCtr(customer.id), setCtrs, "ctr");
    // Best-effort: header readiness needs document types. A failure (or a build
    // where the call is absent) degrades the KYC rows to "missing", never throws.
    Promise.resolve(listDocuments?.("customers", customer.id))
      .then((d) => {
        if (active) setHeaderDocs(d ?? []);
      })
      .catch(() => {
        if (active) setHeaderDocs([]);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customer.id]);

  const sortedAlerts = useMemo(
    () =>
      [...(alerts ?? [])].sort(
        (a, b) =>
          (ALERT_SEVERITY_RANK[b.severity] ?? 0) - (ALERT_SEVERITY_RANK[a.severity] ?? 0) ||
          b.createdTs - a.createdTs,
      ),
    [alerts],
  );

  // Per-currency credit/debit roll-up for the transactions totals row.
  const txnTotals = useMemo(() => {
    const m = new Map<string, { credit: number; debit: number }>();
    for (const x of txns ?? []) {
      const cur = m.get(x.currency) ?? { credit: 0, debit: 0 };
      cur[x.direction === "debit" ? "debit" : "credit"] += x.amount;
      m.set(x.currency, cur);
    }
    return [...m.entries()];
  }, [txns]);

  const screenEvents = customer.events.filter((e) => e.type === "screened");

  // Suitability / readiness for the header (#268). Demo-first: composed from data
  // the profile already has — KYC document completeness, screening currency, and
  // open critical alerts. Feature-detected fields (KYC review dates, source of
  // funds/wealth) can append rows here later without touching the primitive.
  const readiness = useMemo(() => {
    const items: ReadinessItem[] = [];
    // KYC document completeness. While the docs load (headerDocs == null) treat
    // the list as empty so we don't flash a false "ready" — the rows recompute
    // when the fetch resolves.
    items.push(
      ...computeDocCompleteness(headerDocs ?? [], REQUIRED_CUSTOMER_DOCS),
    );
    // Screening currency (never screened → missing; stale → warn).
    items.push(screeningFreshness(customer.screenedTs ?? undefined));
    // Open critical alerts. Prefer the loaded alert severities; if the alerts
    // section hasn't resolved yet, fall back to the customer's open-alert count
    // as a soft signal so the row never silently disappears.
    const criticalOpen = (alerts ?? []).filter(
      (a) => a.severity === "critical" && a.status !== "dismissed",
    ).length;
    if (criticalOpen > 0) {
      items.push({
        key: "critical-alerts",
        label: t("custReadinessAlertsCritical", { n: criticalOpen }),
        state: "missing",
      });
    } else if (alerts == null && customer.openAlerts > 0) {
      // Alerts still loading and the count says there's open work — flag a soft
      // "review" until we know the severities.
      items.push({
        key: "critical-alerts",
        label: t("custReadinessAlertsCritical", { n: customer.openAlerts }),
        state: "warn",
      });
    } else {
      items.push({
        key: "critical-alerts",
        label: t("custReadinessAlertsClear"),
        state: "ok",
      });
    }
    return deriveReadiness(items);
  }, [headerDocs, alerts, customer.screenedTs, customer.openAlerts, t]);

  // The blocker line resolves each blocker label (an i18n key for the known
  // rows, raw text for the alert row) and joins them for the decision line.
  const blockerText = readiness.blockers.map((b) => t(b, b)).join(", ");

  function copyValue(value: string) {
    if (!navigator.clipboard?.writeText) return;
    navigator.clipboard.writeText(value).then(
      () => toast(t("copied")),
      () => undefined,
    );
  }

  function rescreen() {
    setPrefill({
      name: customer.name,
      birth_date: customer.birthDate ?? undefined,
      nationality: customer.nationality ?? undefined,
      entity_schema: customer.schema,
    });
    navigate("screening");
  }

  const identifiers: [string, string][] = [
    [t("custColRef"), customer.ref],
    ...(customer.idNumber ? [[t("fldIdNumber"), customer.idNumber] as [string, string]] : []),
    ...(customer.passportNumber ? [[t("fldPassport"), customer.passportNumber] as [string, string]] : []),
    ...(customer.registrationNumber
      ? [[t("fldRegistration"), customer.registrationNumber] as [string, string]]
      : []),
  ];

  const tabs: { key: ProfileTab; label: string; count: number | null }[] = [
    { key: "transactions", label: t("custTabTransactions"), count: txns?.length ?? null },
    { key: "alerts", label: t("custTabAlerts"), count: alerts?.length ?? null },
    { key: "cases", label: t("custTabCases"), count: cases?.length ?? null },
    { key: "ctr", label: t("ctrCustomerSection"), count: ctrs?.length ?? null },
    { key: "documents", label: t("custTabDocuments"), count: docsCount },
    { key: "screening", label: t("custTabScreening"), count: screenEvents.length },
    { key: "audit", label: t("custTabAudit"), count: customer.events.length },
  ];

  const deepLink = (target: "transactionsCustomer" | "alertsCustomer" | "casesCustomer", page: "transactions" | "alerts" | "cases") => {
    setJump(target, customer.id, customer.name);
    navigate(page);
  };
  const openTransaction = (txn: TransactionRecord) => {
    jumpTo(navigate, "transactions", txn.id, { label: txn.ref });
  };

  return (
    <div>
      <div style={{ marginBottom: 12 }}>
        <Button variant="ghost" onClick={onBack}>
          {t("custBackToList")}
        </Button>
      </div>

      {/* Summary header */}
      <Card className="mb-4">
        <div className="card-h">
          <IconUsers />
          <span className="ct">{customer.name}</span>
          <span className="cs">
            {t(`entity_${customer.schema}` as const, customer.schema)}
            {customer.nationality ? ` · ${customer.nationality.toUpperCase()}` : ""}
          </span>
          <div className="ch-r">
            <span className={`pill ${STATUS_PILL[customer.status]}`}>{t(`custStatus_${customer.status}`)}</span>
            <CustomerRiskPill risk={customer.risk} />
            {/* Suitability / readiness verdict (#268) — sits beside status/risk. */}
            <ReadinessBadge summary={readiness} />
            <button type="button" className="iconbtn" onClick={onBack} aria-label={t("close")}>
              <IconClose />
            </button>
          </div>
        </div>
        <div className="card-b">
          {/* Factor-based CDD risk rating + rationale + manager override (#290,
              audit R1) — the rating is decoupled from the sanctions-match score. */}
          <RiskRatingCard customer={customer} manager={manager} onOverride={onUpdate} />

          {/* Suitability / readiness checklist (#268) — what's complete and what
              blocks activation, before the identifiers and the decision controls. */}
          <div style={{ marginBottom: 12 }}>
            <ReadinessChecklist items={readiness.items} title={t("custReadinessTitle")} />
          </div>

          {/* Copyable identifiers */}
          <div className="row wrap" style={{ gap: 6, marginBottom: 12 }}>
            {identifiers.map(([label, value]) => (
              <button
                key={label}
                type="button"
                className="pill gray mono"
                style={{ cursor: "copy" }}
                title={t("copyValue")}
                onClick={() => copyValue(value)}
              >
                {label} · {value}
              </button>
            ))}
          </div>

          <dl className="kv-list">
            <dt>{t("custBranch")}</dt>
            <dd>{customer.branch || "—"}</dd>
            <dt>{t("birthDate")}</dt>
            <dd>{customer.birthDate || "—"}</dd>
            {customer.address && (
              <>
                <dt>{t("fldAddress")}</dt>
                <dd>{customer.address}</dd>
              </>
            )}
            <dt>{t("custColCreated")}</dt>
            <dd>
              <AgeBadge ts={customer.createdTs} active={customer.status === "pending"} />
            </dd>
            <dt>{t("custScreenedAt")}</dt>
            <dd>
              {customer.screenedTs ? <AgeBadge ts={customer.screenedTs} /> : t("custNotScreened")}
              {customer.screeningRunId && (
                <button
                  type="button"
                  className="lnk"
                  style={{ marginInlineStart: 8, fontSize: 12 }}
                  onClick={() => jumpTo(navigate, "history", customer.screeningRunId!)}
                >
                  {t("custViewScreening")} →
                </button>
              )}
            </dd>
            <dt>{t("custOpenAlerts")}</dt>
            <dd className="mono">
              {customer.openAlerts > 0 ? (
                <button
                  type="button"
                  className="lnk mono"
                  aria-label={`${customer.openAlerts} ${t("custOpenAlerts")}`}
                  onClick={() => deepLink("alertsCustomer", "alerts")}
                >
                  {customer.openAlerts}
                </button>
              ) : (
                <span className="muted">0</span>
              )}
            </dd>
          </dl>

          {/* Onboarding decision (maker-checker) */}
          {customer.status === "pending" && (
            <div style={{ marginTop: 14 }}>
              {/* Decision-blocker line (#268) — guidance only. Activate/Reject stay
                  manager-gated and server-enforced; this just tells the reviewer
                  what's missing or warrants a second look before they decide. */}
              {readiness.state === "blocked" && blockerText && (
                <div className="note red" style={{ marginBottom: 10 }}>
                  {t("custReadinessBlocked", { items: blockerText })}
                </div>
              )}
              {readiness.state === "review" && (
                <div className="note" style={{ marginBottom: 10 }}>
                  {t("custReadinessReviewNote", {
                    items: readiness.items
                      .filter((i) => i.state === "warn")
                      .map((i) => t(i.label, i.label))
                      .join(", "),
                  })}
                </div>
              )}
              {manager ? (
                <div style={{ display: "flex", gap: 8 }}>
                  <Button variant="success" onClick={() => onDecide("activate")}>
                    <IconCheck />
                    {t("custDecisionActivate")}
                  </Button>
                  <Button variant="danger" onClick={() => onDecide("reject")}>
                    {t("custDecisionReject")}
                  </Button>
                </div>
              ) : (
                <div className="note">{t("custManagerOnly")}</div>
              )}
            </div>
          )}
        </div>
      </Card>

      {/* Linked records, one tab per relationship */}
      <Card>
        <div className="tabbar" role="tablist" aria-label={t("custDetailTitle")}>
          {tabs.map(({ key, label, count }) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`tab ${tab === key ? "on" : ""}`}
              onClick={() => setTab(key)}
            >
              {label}
              {count != null ? ` (${count})` : ""}
            </button>
          ))}
        </div>
        <div className="card-b">
          {tab === "transactions" && (
            <ProfileSection
              error={sectionErr.txns}
              loading={txns == null}
              empty={txns?.length === 0}
              emptyMessage={t("custTxnEmpty")}
              linkLabel={`${t("openInTransactions")} →`}
              onLink={() => deepLink("transactionsCustomer", "transactions")}
              summary={
                txns && txns.length > 0 ? (
                  <span>
                    {t("custTxnTotals", { count: txns.length })}
                    {txnTotals.map(([cur, v]) => (
                      <span key={cur} className="mono" style={{ marginInlineStart: 10 }}>
                        {cur} {t("txnDir_credit")} {v.credit.toLocaleString()} / {t("txnDir_debit")}{" "}
                        {v.debit.toLocaleString()}
                      </span>
                    ))}
                  </span>
                ) : null
              }
            >
              <TableScroll>
                <table className="tbl">
                <thead>
                  <tr>
                    <th>{t("txnColRef")}</th>
                    <th>{t("txnColWhen")}</th>
                    <th>{t("txnColAmount")}</th>
                    <th>{t("txnColDirection")}</th>
                    <th>{t("txnColChannel")}</th>
                    <th>{t("txnColCounterparty")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(txns ?? []).map((x) => (
                    <tr
                      key={x.id}
                      tabIndex={0}
                      onClick={() => openTransaction(x)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openTransaction(x);
                        }
                      }}
                      style={{ cursor: "pointer" }}
                    >
                      <td className="miniid">{x.ref}</td>
                      <td className="sub">
                        <AgeBadge ts={x.ts} />
                      </td>
                      <td className="mono">
                        {x.amount.toLocaleString()} {x.currency}
                      </td>
                      <td>
                        <span className={`pill ${x.direction === "credit" ? "green" : "gray"}`}>
                          {t(`txnDir_${x.direction}` as const, x.direction)}
                        </span>
                      </td>
                      <td className="sub">{x.channel}</td>
                      <td className="sub">{x.counterpartyName || "—"}</td>
                    </tr>
                  ))}
                </tbody>
                </table>
              </TableScroll>
            </ProfileSection>
          )}

          {tab === "alerts" && (
            <ProfileSection
              error={sectionErr.alerts}
              loading={alerts == null}
              empty={alerts?.length === 0}
              emptyMessage={t("custAlertsEmpty")}
              linkLabel={`${t("openInAlerts")} →`}
              onLink={() => deepLink("alertsCustomer", "alerts")}
            >
              <TableScroll>
                <table className="tbl">
                <thead>
                  <tr>
                    <th>{t("alColRef")}</th>
                    <th>{t("alColSeverity")}</th>
                    <th>{t("alColTypology")}</th>
                    <th>{t("alColStatus")}</th>
                    <th>{t("alColAge")}</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedAlerts.map((a) => (
                    <tr
                      key={a.id}
                      {...clickableRowProps(
                        () => jumpTo(navigate, "alerts", a.id, { label: a.ref }),
                        { className: ALERT_SEVERITY_URGENCY[a.severity] },
                      )}
                    >
                      <td className="miniid">{a.ref}</td>
                      <td>
                        <span className={`pill ${ALERT_PILL[a.severity] ?? "gray"}`}>
                          {t(`alSeverity_${a.severity}` as const, a.severity)}
                        </span>
                      </td>
                      <td className="sub">{t(`alTypology_${a.typology}` as const, a.typology)}</td>
                      <td className="sub">{t(`alStatus_${a.status}` as const, a.status)}</td>
                      <td className="sub">
                        <AgeBadge ts={a.createdTs} active={a.status !== "dismissed"} />
                      </td>
                    </tr>
                  ))}
                </tbody>
                </table>
              </TableScroll>
            </ProfileSection>
          )}

          {tab === "cases" && (
            <ProfileSection
              error={sectionErr.cases}
              loading={cases == null}
              empty={cases?.length === 0}
              emptyMessage={t("custCasesEmpty")}
              linkLabel={`${t("openInCases")} →`}
              onLink={() => deepLink("casesCustomer", "cases")}
            >
              <TableScroll>
                <table className="tbl">
                <thead>
                  <tr>
                    <th>{t("custColRef")}</th>
                    <th>{t("custColStatus")}</th>
                    <th>{t("custColRisk")}</th>
                    <th>{t("colScore")}</th>
                    <th>{t("updated")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(cases ?? []).map((c) => (
                    <tr
                      key={c.id}
                      {...clickableRowProps(
                        () => jumpTo(navigate, "cases", c.id, { label: c.ref }),
                        { className: RISK_URGENCY[c.risk] },
                      )}
                    >
                      <td className="miniid">{c.ref}</td>
                      <td>
                        <StatusPill status={c.status} />
                      </td>
                      <td className="sub">{t(`risk_${c.risk}` as const, c.risk)}</td>
                      <td className="mono">{pct(c.score)}</td>
                      <td className="sub">
                        <AgeBadge ts={c.updatedTs} />
                      </td>
                    </tr>
                  ))}
                </tbody>
                </table>
              </TableScroll>
            </ProfileSection>
          )}

          {tab === "ctr" && (
            <ProfileSection
              error={sectionErr.ctr}
              loading={ctrs == null}
              empty={ctrs?.length === 0}
              emptyMessage={t("ctrCustomerNone")}
              linkLabel={`${t("navCtr")} →`}
              onLink={() => navigate("ctr")}
              summary={
                ctrs && ctrs.length > 0 ? (
                  <span>{t("ctrCustomerCount", { n: ctrs.length })}</span>
                ) : null
              }
            >
              <TableScroll>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>{t("ctrColBusinessDay")}</th>
                      <th>{t("ctrColAmount")}</th>
                      <th>{t("ctrColTxns")}</th>
                      <th>{t("ctrColStatus")}</th>
                      <th>{t("ctrColDeadline")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(ctrs ?? []).map((r) => (
                      <tr
                        key={r.id}
                        {...clickableRowProps(() => navigate("ctr"))}
                      >
                        <td className="miniid mono">{r.businessDay}</td>
                        <td className="mono">
                          {r.amount.toLocaleString()} {r.currency}
                        </td>
                        <td className="sub mono">{r.txnRefs.length}</td>
                        <td>
                          <span className={`pill ${CTR_STATUS_PILL[r.status]}`}>
                            {t(`ctrStatus_${r.status}` as const)}
                          </span>
                        </td>
                        <td className="sub">
                          {r.filingDueTs != null ? <AgeBadge ts={r.filingDueTs} /> : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            </ProfileSection>
          )}

          {tab === "documents" && (
            <DocumentsPanel owner="customers" id={customer.id} onCountChange={setDocsCount} />
          )}

          {tab === "screening" && (
            <div>
              <div className="between" style={{ marginBottom: 10 }}>
                <span className="muted" style={{ fontSize: 12.5 }}>
                  {t("custScreeningIntro")}
                </span>
                <Button variant="ghost" onClick={rescreen}>
                  {t("rescreen")}
                </Button>
              </div>
              {customer.screeningRunId == null && screenEvents.length === 0 ? (
                <EmptyState
                  message={t("custScreenEmpty")}
                  action={
                    <Button variant="primary" onClick={rescreen}>
                      {t("runScreeningCta")}
                    </Button>
                  }
                />
              ) : (
                <div className="tl">
                  {customer.screeningRunId && (
                    <div className="tl-item done">
                      <div className="tl-t">{t("custGateScreen")}</div>
                      <div className="tl-d">
                        {customer.screenedTs ? <AgeBadge ts={customer.screenedTs} /> : null}{" "}
                        <button
                          type="button"
                          className="lnk"
                          style={{ fontSize: 12 }}
                          onClick={() => jumpTo(navigate, "history", customer.screeningRunId!)}
                        >
                          {t("custViewScreening")} →
                        </button>
                      </div>
                    </div>
                  )}
                  {screenEvents.map((e, i) => (
                    <div key={i} className="tl-item done">
                      <div className="tl-t">{t("custScreenEvent")}</div>
                      {e.text && <div className="tl-m">{e.text}</div>}
                      <div className="tl-d">
                        {e.actor || "system"} · <AgeBadge ts={e.ts} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === "audit" && (
            <div className="tl">
              {customer.events.map((e, i) => (
                <div key={i} className="tl-item done">
                  <div className="tl-t">
                    {e.type === "decision" && e.toStatus
                      ? t(`custStatus_${e.toStatus}` as const, e.toStatus)
                      : e.type}
                  </div>
                  {e.text && <div className="tl-m">{e.text}</div>}
                  <div className="tl-d">
                    {e.actor || "system"} · <AgeBadge ts={e.ts} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}

/** Shared frame for the relationship sections: loading / error / intentional
 *  empty copy, plus the "open the full page pre-filtered" deep link. */
function ProfileSection({
  loading,
  error,
  empty,
  emptyMessage,
  linkLabel,
  onLink,
  summary,
  children,
}: {
  loading: boolean;
  error?: string;
  empty?: boolean;
  emptyMessage: string;
  linkLabel: string;
  onLink: () => void;
  summary?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  if (loading) {
    return (
      <p className="muted" style={{ fontSize: 13 }}>
        {t("loading")}
      </p>
    );
  }
  return (
    <div>
      {error && (
        <div className="note red" style={{ marginBottom: 10 }}>
          <div>{error}</div>
        </div>
      )}
      {empty ? (
        <EmptyState
          message={emptyMessage}
          action={
            <Button variant="secondary" onClick={onLink}>
              {linkLabel}
            </Button>
          }
        />
      ) : (
        <>
          <div className="between" style={{ marginBottom: 10 }}>
            <span className="muted" style={{ fontSize: 12.5 }}>
              {summary}
            </span>
            <Button variant="ghost" onClick={onLink}>
              {linkLabel}
            </Button>
          </div>
          {children}
        </>
      )}
    </div>
  );
}

function renderCustomerRow(
  c: CustomerRecord,
  select: (id: string) => Promise<void>,
  navigate: ReturnType<typeof useRouter>["navigate"],
  t: ReturnType<typeof useTranslation>["t"],
  selection: ReturnType<typeof useSelection>,
  ordered: CustomerRecord[],
) {
  return (
    <tr key={c.id} {...clickableRowProps(() => { setLeafLabel(c.name, c.id); void select(c.id); }, { className: RISK_URGENCY[c.risk] })}>
      <RowCheckbox
        checked={selection.isSelected(c.id)}
        label={t("selectRow", { name: c.name })}
        onToggle={(shiftKey) => selection.toggle(c.id, { ordered: ordered.map((r) => r.id), shiftKey })}
      />
      <td className="miniid">{c.ref}</td>
      <td>
        <div className="name">{c.name}</div>
        <div className="sub">
          {t(`entity_${c.schema}` as const, c.schema)}
          {c.nationality ? ` · ${c.nationality.toUpperCase()}` : ""}
        </div>
      </td>
      <td>
        <CustomerRiskPill risk={c.risk} />
      </td>
      <td className="sub">{c.branch || "—"}</td>
      <td>
        <span className={`pill ${STATUS_PILL[c.status]}`}>{t(`custStatus_${c.status}`)}</span>
      </td>
      <td>
        {c.openAlerts > 0 ? (
          // A navigation affordance, not a state pill: `.chip-nav` gives it the
          // hover lift + a trailing `›`, and an explicit verb label. It still
          // jumps to this customer's pre-filtered alert inbox (issue #101).
          <button
            type="button"
            className="pill red chip-nav"
            title={t("custViewOpenAlerts", { n: c.openAlerts })}
            aria-label={t("custViewOpenAlerts", { n: c.openAlerts })}
            onClick={(e) => {
              e.stopPropagation();
              setJump("alertsCustomer", c.id, c.name);
              navigate("alerts");
            }}
          >
            {c.openAlerts}
            <span aria-hidden="true" className="chip-nav-arrow">
              ›
            </span>
          </button>
        ) : (
          <span className="mono muted">0</span>
        )}
      </td>
      <td className="sub">
        <AgeBadge ts={c.createdTs} active={c.status === "pending"} />
      </td>
    </tr>
  );
}

function customerGroupDimension(groupBy: Exclude<GroupMode, "none">, t: ReturnType<typeof useTranslation>["t"]): string {
  if (groupBy === "branch") return t("custColBranch");
  if (groupBy === "risk") return t("custColRisk");
  return t("custColStatus");
}

function customerGroupKey(c: CustomerRecord, groupBy: Exclude<GroupMode, "none">): string {
  if (groupBy === "branch") return c.branch || "unknown";
  if (groupBy === "risk") return c.risk;
  return c.status;
}

function customerGroupLabel(
  key: string,
  groupBy: Exclude<GroupMode, "none">,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (key === "unknown") return t("groupUnknown");
  if (groupBy === "risk") return key === "unscored" ? t("custRiskUnscored") : t(`risk_${key}` as const, key);
  if (groupBy === "status") return t(`custStatus_${key}` as const, key);
  return key;
}

/** Onboarding form — screens the subject, then shows the gate outcome. */
function OnboardForm({ onClose, onDone }: { onClose: () => void; onDone: (c: CustomerRecord) => void }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [schema, setSchema] = useState<string>("Person");
  const [birthDate, setBirthDate] = useState("");
  const [nationality, setNationality] = useState("");
  const [branch, setBranch] = useState("");
  const [idNumber, setIdNumber] = useState("");
  const [passportNumber, setPassportNumber] = useState("");
  const [registrationNumber, setRegistrationNumber] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const person = schema === "Person";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      const c = await onboardCustomer({
        name: name.trim(),
        schema,
        birthDate: birthDate.trim() || null,
        nationality: nationality.trim() || null,
        branch: branch.trim(),
        idNumber: (person && idNumber.trim()) || null,
        passportNumber: (person && passportNumber.trim()) || null,
        registrationNumber: (!person && registrationNumber.trim()) || null,
        address: address.trim() || null,
      });
      onDone(c);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Onboarding failed", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer title={t("custOnboardTitle")} width={480} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label={t("name")}>
          <input className={fieldClass} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("namePlaceholder")} required />
        </Field>
        <div className="field">
          <span className="lbl">{t("entityType")}</span>
          <Segmented
            value={schema}
            onChange={setSchema}
            ariaLabel={t("entityType")}
            options={ENTITY_TYPES.map((x) => ({ value: x as string, label: t(`entity_${x}` as const) }))}
          />
        </div>
        <div className="row wrap">
          <div style={{ flex: 1, minWidth: 140 }}>
            <Field label={t("birthDate")}>
              <input className={fieldClass} value={birthDate} onChange={(e) => setBirthDate(e.target.value)} placeholder={t("birthDatePlaceholder")} />
            </Field>
          </div>
          <div style={{ flex: 1, minWidth: 140 }}>
            <Field label={t("nationality")}>
              <input className={fieldClass} value={nationality} onChange={(e) => setNationality(e.target.value)} placeholder={t("nationalityPlaceholder")} />
            </Field>
          </div>
        </div>
        <div className="row wrap">
          {person ? (
            <>
              <div style={{ flex: 1, minWidth: 140 }}>
                <Field label={`${t("fldIdNumber")} (${t("optional")})`}>
                  <input
                    className={fieldClass}
                    value={idNumber}
                    onChange={(e) => setIdNumber(e.target.value)}
                    placeholder={t("fldIdNumberPlaceholder")}
                  />
                </Field>
              </div>
              <div style={{ flex: 1, minWidth: 140 }}>
                <Field label={`${t("fldPassport")} (${t("optional")})`}>
                  <input
                    className={fieldClass}
                    value={passportNumber}
                    onChange={(e) => setPassportNumber(e.target.value)}
                    placeholder={t("fldPassportPlaceholder")}
                  />
                </Field>
              </div>
            </>
          ) : (
            <div style={{ flex: 1, minWidth: 140 }}>
              <Field label={`${t("fldRegistration")} (${t("optional")})`}>
                <input
                  className={fieldClass}
                  value={registrationNumber}
                  onChange={(e) => setRegistrationNumber(e.target.value)}
                  placeholder={t("fldRegistrationPlaceholder")}
                />
              </Field>
            </div>
          )}
        </div>
        <Field label={`${t("fldAddress")} (${t("optional")})`}>
          <input
            className={fieldClass}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={t("fldAddressPlaceholder")}
          />
        </Field>
        <Field label={t("custBranch")}>
          <input className={fieldClass} value={branch} onChange={(e) => setBranch(e.target.value)} placeholder={t("custBranchPlaceholder")} />
        </Field>
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
          <Button variant="ghost" type="button" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" type="submit" disabled={busy || !name.trim()}>
            {busy ? t("screening") : t("custOnboard")}
          </Button>
        </div>
      </form>
    </Drawer>
  );
}
