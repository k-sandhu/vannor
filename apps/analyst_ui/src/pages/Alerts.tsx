import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { dismissAlert, escalateAlert, getCustomer, holdAlert, listAlerts, releaseAlert } from "../api";
import { roles } from "../auth";
import { DataState } from "../components/DataState";
import { FilterBar, type ActiveFilter } from "../components/FilterBar";
import { FilterToolbar } from "../components/FilterToolbar";
import { SavedViews } from "../components/SavedViews";
import { IconAlert, IconCheck, IconClose, IconFolder } from "../components/icons";
import { ListBadges } from "../components/ListInfo";
import { useToast } from "../components/Toast";
import {
  AgeBadge,
  BulkReport,
  Button,
  Card,
  Drawer,
  EmptyState,
  FreshnessStamp,
  GroupHeader,
  PermissionNote,
  PillList,
  RiskBadge,
  RowCheckbox,
  SectionHeader,
  Segmented,
  SelectAllHeader,
  SelectionBar,
  SortableTh,
  TableScroll,
  fieldClass,
} from "../components/ui";
import { humanizeKey, pct } from "../lib/format";
import { groupRows } from "../lib/group";
import { groupCollapseKey, initialGroupBy, persistGroupBy, readCollapsedGroupKeys, writeCollapsedGroupKeys } from "../lib/groupState";
import { clearJump, jumpTo, peekJump } from "../lib/jump";
import { lineageOf } from "../lib/lineage";
import { setLeafLabel } from "../lib/trail";
import { hashParam, setHashParams } from "../lib/route";
import {
  runBulk,
  summarizeOutcomes,
  useSelection,
  type BulkOutcome,
  type BulkProgress,
} from "../lib/selection";
import { clickableRowProps } from "../lib/rowProps";
import { nextSort, sortRows, type SortDir, type SortState } from "../lib/sort";
import { useMediaQuery } from "../lib/useMediaQuery";
import { useRouter } from "../router";
import {
  ALERT_SEVERITIES,
  ALERT_TYPOLOGIES,
  type AlertRecord,
  type AlertSeverity,
  type AlertSource,
  type AlertStatus,
  type CustomerRecord,
  type RiskLevel,
} from "../types";

const SEVERITY_PILL: Record<AlertSeverity, string> = {
  critical: "red",
  high: "amber",
  medium: "blue",
  low: "gray",
};

// Left-border / tint accent for the hot rows (issue #101 / A5).
const SEVERITY_URGENCY: Partial<Record<AlertSeverity, string>> = {
  critical: "row-urgent-critical",
  high: "row-urgent-high",
};

const STATUS_PILL: Record<AlertStatus, string> = {
  new: "blue",
  in_review: "purple",
  escalated: "amber",
  dismissed: "gray",
  // interdiction (#295): held = a payment under hold (urgent amber); released =
  // adjudicated false positive (settled gray).
  held: "red",
  released: "gray",
};

// The interdiction typology — its detail panel surfaces the matched sanctioned
// entity and the manager-gated hold/release controls (issue #295).
const INTERDICTION_TYPOLOGY = "sanctions_counterparty";

const SOURCE_PILL: Record<AlertSource, string> = {
  screening: "blue",
  onboarding: "purple",
  monitoring: "amber",
};

// Customer status → pill tone, mirroring the Cases brief's customer-standing chip.
const CUST_STATUS_PILL: Record<string, string> = {
  pending: "amber",
  active: "green",
  rejected: "red",
  inactive: "gray",
};

const STATUS_FILTERS = ["open", "dismissed", "all"] as const;
const SOURCES: AlertSource[] = ["screening", "onboarding", "monitoring"];

// Severity sorts by rank, not alphabetically (critical > high > medium > low).
const SEVERITY_RANK: Record<AlertSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 };

type SortKey = "ref" | "subject" | "source" | "typology" | "severity" | "score" | "status" | "age";
type GroupMode = "none" | "customer" | "typology" | "severity" | "source";

const GROUP_OPTIONS: GroupMode[] = ["none", "customer", "typology", "severity", "source"];

const SORT_ACCESSORS: Record<SortKey, (a: AlertRecord) => string | number | null> = {
  ref: (a) => a.ref,
  subject: (a) => a.subjectName,
  source: (a) => a.source,
  typology: (a) => a.typology,
  severity: (a) => SEVERITY_RANK[a.severity] ?? 0,
  score: (a) => a.score,
  status: (a) => a.status,
  age: (a) => a.createdTs,
};

// Rank/number columns open at "worst first"; text columns open A→Z.
const SORT_DEFAULT: Record<SortKey, SortDir> = {
  ref: "asc",
  subject: "asc",
  source: "asc",
  typology: "asc",
  severity: "desc",
  score: "desc",
  status: "asc",
  age: "desc",
};

function isManager(): boolean {
  return roles().some((r) => r === "manager_l2" || r === "admin");
}

// Open = anything not finally resolved. `held` is open (a payment under hold is
// still live work); `dismissed`/`released` are the terminal dispositions. Mirrors
// the gateway's _OPEN_STATUSES so the inbox tab counts match the server filter.
function isOpenStatus(status: AlertStatus): boolean {
  return status === "new" || status === "in_review" || status === "escalated" || status === "held";
}

export function Alerts() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { navigate } = useRouter();
  const manager = isManager();

  // One-shot hand-offs: a case's "source alert" selects one alert; a customer
  // record opens the inbox pre-filtered to that customer. Either starts at
  // status "all" so the target rows can't be filtered away. Peek + clear-in-
  // effect (not take) so StrictMode's doubled initializers don't lose it.
  const [jumpSelect] = useState(() => peekJump("alerts")?.id ?? null);
  const [custFilter, setCustFilter] = useState(() => peekJump("alertsCustomer"));
  const pendingSelect = useRef<string | null>(jumpSelect);
  useEffect(() => {
    clearJump("alerts");
    clearJump("alertsCustomer");
  }, []);

  const [status, setStatus] = useState<string>(() => hashParam("status") || (jumpSelect || custFilter ? "all" : "open"));
  const [severity, setSeverity] = useState<string>(() => hashParam("severity"));
  const [typology, setTypology] = useState<string>(() => hashParam("typology"));
  const [source, setSource] = useState<string>(() => hashParam("source"));
  const [subjectFilter, setSubjectFilter] = useState(() => hashParam("q"));
  const [sort, setSort] = useState<SortState<SortKey> | null>(null);
  const [groupBy, setGroupBy] = useState<GroupMode>(() => initialGroupBy("alerts", GROUP_OPTIONS, "none"));
  const [collapsedGroups, setCollapsedGroups] = useState(() => readCollapsedGroupKeys("alerts"));
  const [rows, setRows] = useState<AlertRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastLoaded, setLastLoaded] = useState<number | null>(null);
  const [selected, setSelected] = useState<AlertRecord | null>(null);
  const collapsedSplit = useMediaQuery("(max-width: 1180px)");
  const [detailDrawerOpen, setDetailDrawerOpen] = useState(false);
  const [reason, setReason] = useState("");
  // Interdiction (#295): the false-positive rationale captured on release.
  const [releaseRationale, setReleaseRationale] = useState("");

  // Bulk multi-select (issue #102): selection by alert id, a shared bulk reason
  // for dismiss, and the client-side run report (gateway has per-id endpoints
  // only — v1 loops and reports each outcome).
  const selection = useSelection();
  const [bulkReason, setBulkReason] = useState("");
  const [bulkTitle, setBulkTitle] = useState("");
  const [bulkProgress, setBulkProgress] = useState<BulkProgress | null>(null);
  const [bulkOutcomes, setBulkOutcomes] = useState<BulkOutcome[] | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const q = subjectFilter.trim();
      const data = await listAlerts({
        status,
        severity,
        typology,
        source,
        customerId: custFilter?.id,
        ...(q ? { q } : {}),
      });
      setRows(data);
      setLastLoaded(Date.now());
      // Drop selected ids that no longer exist after the refetch.
      selection.prune(data.map((r) => r.id));
      if (pendingSelect.current) {
        const hit = data.find((r) => r.id === pendingSelect.current);
        if (hit) setSelected(hit);
        pendingSelect.current = null;
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load alerts");
    } finally {
      setLoading(false);
    }
    // selection.prune is stable (useCallback); excluded to keep load identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, severity, typology, source, custFilter, subjectFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const visible = useMemo(() => {
    const f = subjectFilter.trim().toLowerCase();
    const filtered = f
      ? rows.filter(
          (a) => (a.subjectName ?? "").toLowerCase().includes(f) || a.ref.toLowerCase().includes(f),
        )
      : rows;
    return sortRows(filtered, sort, SORT_ACCESSORS);
  }, [rows, subjectFilter, sort]);

  // Auto-select the first visible alert (like the Cases worklist, `?? filtered[0]`)
  // so the detail pane is never an empty void on load. A manual click still
  // wins; if the manual pick scrolls out of the filtered set we fall back to
  // the new first row (issue #109).
  const activeAlert = useMemo(
    () => visible.find((a) => a.id === selected?.id) ?? visible[0] ?? null,
    [visible, selected],
  );

  // Data-derived ownership lineage for the active alert (#215): customer ›
  // alert, reconstructed from the alert's own customer link (independent of the
  // path the analyst walked here).
  const lineage = useMemo(
    () => (activeAlert ? lineageOf({ route: "alerts", id: activeAlert.id }, { alerts: [activeAlert] }) : []),
    [activeAlert],
  );

  // Customer context for the active alert's evidence packet (#267). Fetched once
  // per customer id and cached in a ref — switching between alerts that share a
  // customer (or re-selecting the same alert) never re-hits the gateway, so the
  // packet has no refetch storm. The cache survives re-renders; only a genuinely
  // new customer id triggers a load.
  const custId = activeAlert?.customerId ?? null;
  const custCache = useRef<Map<string, CustomerRecord>>(new Map());
  const [custCtx, setCustCtx] = useState<CustomerRecord | null>(null);
  const [custLoading, setCustLoading] = useState(false);
  const [custError, setCustError] = useState(false);
  useEffect(() => {
    if (!custId) {
      setCustCtx(null);
      setCustError(false);
      setCustLoading(false);
      return;
    }
    const cached = custCache.current.get(custId);
    if (cached) {
      setCustCtx(cached);
      setCustError(false);
      setCustLoading(false);
      return;
    }
    let alive = true;
    setCustLoading(true);
    setCustError(false);
    getCustomer(custId)
      .then((c) => {
        custCache.current.set(custId, c);
        if (alive) {
          setCustCtx(c);
          setCustLoading(false);
        }
      })
      .catch(() => {
        if (alive) {
          setCustCtx(null);
          setCustError(true);
          setCustLoading(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [custId]);

  const grouped = useMemo(() => {
    if (groupBy === "none") return [];
    const dimension = alertGroupDimension(groupBy, t);
    return groupRows(visible, (a) => alertGroupKey(a, groupBy), {
      labelFn: (key, groupRows) => `${dimension} · ${alertGroupLabel(key, groupBy, groupRows[0], t)}`,
      severityFn: (a) => a.severity,
      openFn: (a) => isOpenStatus(a.status),
      timestampFn: (a) => a.createdTs,
      activeTimestampFn: (a) => (isOpenStatus(a.status) ? a.createdTs : null),
    });
  }, [visible, groupBy, t]);

  function changeGroupBy(next: GroupMode) {
    setGroupBy(next);
    persistGroupBy("alerts", next);
  }

  function toggleGroup(key: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeCollapsedGroupKeys("alerts", next);
      return next;
    });
  }

  function patch(updated: AlertRecord) {
    setSelected(updated);
    setRows((rs) => rs.map((r) => (r.id === updated.id ? updated : r)));
  }

  function selectAlert(alert: AlertRecord) {
    setSelected(alert);
    setReason("");
    setReleaseRationale("");
    setLeafLabel(alert.ref, alert.id); // label the trail leaf with the alert (#199 P2)
    if (collapsedSplit) setDetailDrawerOpen(true);
  }

  // Close (✕) the detail: drop the explicit selection AND shut the mobile
  // drawer. In the desktop split-pane `activeAlert` falls back to the first
  // row (#109 auto-select), so this reverts to that default instead of leaving
  // the ✕ inert — the drawer-only close was a no-op in the wide layout.
  function closeDetail() {
    setSelected(null);
    setDetailDrawerOpen(false);
  }

  useEffect(() => {
    if (!collapsedSplit) setDetailDrawerOpen(false);
  }, [collapsedSplit]);

  async function escalate() {
    if (!activeAlert) return;
    try {
      const caseRec = await escalateAlert(activeAlert.id);
      patch({ ...activeAlert, status: "escalated", caseId: caseRec.id });
      toast(t("alEscalatedToast", { ref: caseRec.ref }));
    } catch (e) {
      toast(e instanceof Error ? e.message : "Error", "error");
    }
  }

  async function dismiss() {
    if (!activeAlert || !reason.trim()) return;
    try {
      patch(await dismissAlert(activeAlert.id, reason.trim()));
      setReason("");
      toast(t("alDismissedToast"));
    } catch (e) {
      toast(e instanceof Error ? e.message : "Error", "error");
    }
  }

  // Interdiction dispositions (#295): hold a flagged payment, then release it as
  // a false positive (rationale required) — both manager-gated server-side.
  async function hold() {
    if (!activeAlert) return;
    try {
      patch(await holdAlert(activeAlert.id));
      toast(t("alHeldToast"));
    } catch (e) {
      toast(e instanceof Error ? e.message : "Error", "error");
    }
  }

  async function release() {
    if (!activeAlert || !releaseRationale.trim()) return;
    try {
      patch(await releaseAlert(activeAlert.id, releaseRationale.trim()));
      setReleaseRationale("");
      toast(t("alReleasedToast"));
    } catch (e) {
      toast(e instanceof Error ? e.message : "Error", "error");
    }
  }

  // Selected rows that are still actionable. Uses the page's own open/closed
  // semantics (isOpenStatus): `released` is terminal like `dismissed`, so a
  // bulk action never re-hits an adjudicated row (issue #361).
  const bulkTargets = useMemo(
    () => rows.filter((r) => selection.isSelected(r.id) && isOpenStatus(r.status)),
    [rows, selection],
  );

  async function runBulkAction(
    titleKey: "bulkDismissTitle" | "bulkEscalateTitle",
    action: (id: string) => Promise<unknown>,
  ) {
    if (bulkTargets.length === 0) return;
    setBulkTitle(t(titleKey, { n: bulkTargets.length }));
    setBulkOutcomes(null);
    setBulkProgress({ done: 0, total: bulkTargets.length, outcomes: [], running: true });
    const outcomes = await runBulk(
      bulkTargets.map((a) => ({ id: a.id, label: a.ref })),
      action,
      setBulkProgress,
    );
    setBulkOutcomes(outcomes);
    const { ok, failed } = summarizeOutcomes(outcomes);
    toast(
      failed === 0 ? t("bulkOk", { n: ok }) : `${t("bulkOk", { n: ok })} · ${t("bulkFailed", { n: failed })}`,
      failed === 0 ? "success" : "error",
    );
    selection.clear();
    await load();
  }

  function bulkDismiss() {
    if (!manager) return;
    if (!bulkReason.trim()) {
      toast(t("bulkNeedReason"), "error");
      return;
    }
    void runBulkAction("bulkDismissTitle", (id) => dismissAlert(id, bulkReason.trim())).then(() =>
      setBulkReason(""),
    );
  }

  function bulkEscalate() {
    void runBulkAction("bulkEscalateTitle", (id) => escalateAlert(id));
  }

  const jumpToTransaction = useCallback(
    (ref: string) => {
      jumpTo(navigate, "transactions", ref, { label: ref });
    },
    [navigate],
  );

  // Mirror the filter set into the URL hash so a filtered inbox is shareable
  // and survives refresh. Idempotent (setHashParams no-ops when unchanged) and
  // it leaves params other code owns (e.g. `group`) untouched. The status param
  // is only written when it differs from the natural "open" landing default.
  useEffect(() => {
    setHashParams({
      status: status === "open" ? null : status,
      severity,
      typology,
      source,
      q: subjectFilter.trim(),
    });
  }, [status, severity, typology, source, subjectFilter]);

  // Per-tab counts over the loaded rows (same semantics as Batch's "Flagged (3)").
  const statusCounts = useMemo(() => {
    const open = rows.filter((a) => isOpenStatus(a.status)).length;
    return { open, dismissed: rows.filter((a) => a.status === "dismissed").length, all: rows.length };
  }, [rows]);

  function clearAll() {
    setStatus("open");
    setSeverity("");
    setTypology("");
    setSource("");
    setCustFilter(null);
    setSubjectFilter("");
  }

  // Selection clears on any filter change (issue #102 acceptance): a bulk action
  // should never silently span rows the analyst can no longer see. Sorting is
  // exempt — selection is keyed by id, so re-sorting keeps it intact.
  useEffect(() => {
    selection.clear();
    // selection.clear is stable; we intentionally key only on the filter set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, severity, typology, source, custFilter, subjectFilter]);

  // Saved views (issue #103): the current filterset, and how to restore one.
  const viewParams = {
    status: status === "open" ? "" : status,
    severity,
    typology,
    source,
    q: subjectFilter.trim(),
  };
  function applyView(params: Record<string, string>) {
    setStatus(params.status || "open");
    setSeverity(params.severity ?? "");
    setTypology(params.typology ?? "");
    setSource(params.source ?? "");
    setSubjectFilter(params.q ?? "");
  }

  // Active-filter chips: each non-default filter, with a one-click clear.
  const activeFilters: ActiveFilter[] = [];
  if (status !== "open")
    activeFilters.push({
      key: "status",
      label: t("filterChipStatus", {
        value: status === "all" ? t("all") : status === "dismissed" ? t("alStatus_dismissed") : t("alStatusOpen"),
      }),
      onClear: () => setStatus("open"),
    });
  if (severity)
    activeFilters.push({
      key: "severity",
      label: t("filterChipSeverity", { value: t(`alSeverity_${severity}` as const, severity) }),
      onClear: () => setSeverity(""),
    });
  if (typology)
    activeFilters.push({
      key: "typology",
      label: t("filterChipTypology", { value: t(`alTypology_${typology}` as const, typology) }),
      onClear: () => setTypology(""),
    });
  if (source)
    activeFilters.push({
      key: "source",
      label: t("filterChipSource", { value: t(`alSource_${source}` as const, source) }),
      onClear: () => setSource(""),
    });
  if (custFilter)
    activeFilters.push({
      key: "customer",
      label: t("filteredByCustomer", { name: custFilter.label ?? custFilter.id.slice(0, 8) }),
      onClear: () => setCustFilter(null),
    });
  if (subjectFilter.trim())
    activeFilters.push({
      key: "subject",
      label: t("filterChipSearch", { value: subjectFilter.trim() }),
      onClear: () => setSubjectFilter(""),
    });

  const alertDetail = activeAlert ? (
    <Card>
      <div className="card-h">
        <IconAlert />
        <span className="ct">{activeAlert.ref}</span>
        <div className="ch-r">
          <span className={`pill ${SEVERITY_PILL[activeAlert.severity]}`}>{t(`alSeverity_${activeAlert.severity}` as const)}</span>
          <button
            type="button"
            className="iconbtn"
            onClick={closeDetail}
            aria-label={t("close")}
          >
            <IconClose />
          </button>
        </div>
      </div>
      <div className="card-b">
        <dl className="kv-list">
          <dt>{t("alColSubject")}</dt>
          <dd>
            {activeAlert.customerId ? (
              <button
                type="button"
                className="lnk"
                title={t("viewCustomer")}
                onClick={() =>
                  jumpTo(navigate, "customers", activeAlert.customerId!, {
                    label: custCtx?.name ?? activeAlert.subjectName ?? undefined,
                  })
                }
              >
                {activeAlert.subjectName || "—"}
              </button>
            ) : (
              activeAlert.subjectName || "—"
            )}
          </dd>
          <dt>{t("alColSource")}</dt>
          <dd>{t(`alSource_${activeAlert.source}` as const)}</dd>
          <dt>{t("alColTypology")}</dt>
          <dd>{t(`alTypology_${activeAlert.typology}` as const, activeAlert.typology)}</dd>
          <dt>{t("alColScore")}</dt>
          <dd className="mono">{pct(activeAlert.score)}</dd>
          <dt>{t("alColStatus")}</dt>
          <dd>
            <span className={`pill ${STATUS_PILL[activeAlert.status]}`}>{t(`alStatus_${activeAlert.status}` as const)}</span>
          </dd>
        </dl>

        {/* Interdiction (#295): for a sanctions-counterparty alert, the matched
            sanctioned entity (name/score/datasets/topics) reads prominently at
            the top of the evidence — this is the payment-party hit. */}
        {activeAlert.typology === INTERDICTION_TYPOLOGY && (
          <InterdictionMatch detail={activeAlert.detail} />
        )}

        {/* Customer context (#267): identity + standing + KYC recency + open
            work, inline so the analyst triages without leaving the pane. Falls
            back to the existing "Find customer" path when there's no link. */}
        {activeAlert.customerId ? (
          <CustomerContext
            customer={custCtx}
            loading={custLoading}
            error={custError}
            onOpenCustomer={() =>
              jumpTo(navigate, "customers", activeAlert.customerId!, {
                label: custCtx?.name ?? activeAlert.subjectName ?? undefined,
              })
            }
            onOpenCases={() =>
              jumpTo(navigate, "casesCustomer", activeAlert.customerId!, {
                label: custCtx?.name ?? activeAlert.subjectName ?? undefined,
              })
            }
          />
        ) : activeAlert.subjectName ? (
          <div style={{ marginTop: 14 }}>
            <div className="navgroup" style={{ padding: "0 0 8px" }}>
              {t("alCustomerContext")}
            </div>
            <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
              <span>{activeAlert.subjectName}</span>
              <button
                type="button"
                className="lnk"
                onClick={() => navigate("customers", { q: activeAlert.subjectName ?? undefined })}
              >
                {t("findCustomer")}
              </button>
            </div>
          </div>
        ) : null}

        {/* Why it fired (#267): a one-line rule-trigger summary above the raw
            detail dump, so the breached threshold reads at a glance. */}
        <WhyItFired detail={activeAlert.detail} typology={activeAlert.typology} />

        {/* Linked transactions (#267): the clickable txnRefs pills, grouped
            under their own subheading and jumping to the txn ledger. */}
        {transactionRefsOf((activeAlert.detail || {}).txnRefs).length > 0 && (
          <div style={{ marginTop: 14 }}>
            <div className="navgroup" style={{ padding: "0 0 8px" }}>
              {t("alLinkedTransactions")}
            </div>
            <TransactionRefList
              refs={transactionRefsOf((activeAlert.detail || {}).txnRefs)}
              onOpen={jumpToTransaction}
              title={t("caseViewTxn")}
            />
          </div>
        )}

        {/* Raw rule/screening detail (everything except txnRefs, now grouped
            above). Kept as the auditable key/value dump. */}
        {Object.keys(activeAlert.detail || {}).filter((k) => k !== "txnRefs").length > 0 && (
          <div style={{ marginTop: 14 }}>
            <div className="navgroup" style={{ padding: "0 0 8px" }}>
              {t("alContext")}
            </div>
            <dl className="kv-list">
              {Object.entries(activeAlert.detail)
                .filter(([k]) => k !== "txnRefs")
                .map(([k, v]) => (
                  <DetailRow
                    key={k}
                    fieldKey={k}
                    label={humanizeKey(k)}
                    value={v}
                    onTransactionRef={jumpToTransaction}
                    transactionTitle={t("caseViewTxn")}
                  />
                ))}
            </dl>
          </div>
        )}

        {(activeAlert.status === "dismissed" || activeAlert.status === "released") && (
          <div className="note" style={{ marginTop: 14 }}>
            <div>
              {activeAlert.status === "released" && (
                <>
                  {t("alReleasedNote")}
                  <br />
                </>
              )}
              <b>{t("alResolution")}:</b> {activeAlert.resolution || "—"}
              <br />
              <span className="muted">
                {t("alResolvedBy")}: {activeAlert.resolvedBy || "—"}
              </span>
            </div>
          </div>
        )}

        {/* One obvious primary next action by state (#267): escalated → View
            case is primary; otherwise Escalate is primary; dismiss (manager)
            stays a secondary, reason-gated affordance. Interdiction (#295) adds
            manager-gated hold/release on a sanctions-counterparty alert. */}
        <div style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="navgroup" style={{ padding: "0 0 2px" }}>
            {t("alNextAction")}
          </div>
          {activeAlert.status === "escalated" && activeAlert.caseId ? (
            <Button variant="primary" onClick={() => jumpTo(navigate, "cases", activeAlert.caseId!)}>
              <IconFolder />
              {t("alViewCase")}
            </Button>
          ) : activeAlert.status !== "dismissed" && activeAlert.status !== "released" ? (
            <>
              {/* Interdiction hold/release controls precede escalate so the
                  payment disposition reads first on a counterparty hit. */}
              {activeAlert.typology === INTERDICTION_TYPOLOGY && (
                <InterdictionActions
                  status={activeAlert.status}
                  manager={manager}
                  rationale={releaseRationale}
                  onRationaleChange={setReleaseRationale}
                  onHold={() => void hold()}
                  onRelease={() => void release()}
                />
              )}
              <Button variant="primary" onClick={() => void escalate()}>
                <IconFolder />
                {t("alEscalate")}
              </Button>
              {manager ? (
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    className={fieldClass}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder={t("alDismissReasonPlaceholder")}
                    aria-label={t("alDismissReason")}
                  />
                  <Button variant="secondary" onClick={() => void dismiss()} disabled={!reason.trim()}>
                    {t("alDismiss")}
                  </Button>
                </div>
              ) : (
                <div className="note">{t("alManagerOnlyDismiss")}</div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </Card>
  ) : (
    <Card className="card-b">
      <EmptyState icon={<IconCheck className="h-8 w-8" />} message={t("alDetailTitle")} />
    </Card>
  );

  return (
    <div className="fill-host">
      <SectionHeader
        title={t("alertsTitle")}
        subtitle={t("alertsSubtitle")}
        lineage={lineage}
        action={<FreshnessStamp ts={lastLoaded} busy={loading} onRefresh={() => void load()} />}
      />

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
                  {s === "all" ? t("all") : s === "open" ? t("alStatusOpen") : t("alStatus_dismissed")}
                  <span className="seg-count">({statusCounts[s]})</span>
                </button>
              ))}
            </div>
            {/* Segmented over <select> (house convention #101): severity (4),
                typology (5) and source (3) are all short, bounded option sets, so
                inline buttons beat open/scan/pick. "" maps to the "all" segment.
                The filter values + URL-hash wiring are unchanged. */}
            <Segmented
              value={severity === "" ? "all" : severity}
              onChange={(v) => setSeverity(v === "all" ? "" : v)}
              ariaLabel={t("alFilterSeverity")}
              options={[
                { value: "all", label: t("alFilterAllSeverities") },
                ...ALERT_SEVERITIES.map((s) => ({ value: s as string, label: t(`alSeverity_${s}` as const) })),
              ]}
            />
            <Segmented
              value={typology === "" ? "all" : typology}
              onChange={(v) => setTypology(v === "all" ? "" : v)}
              ariaLabel={t("alFilterTypology")}
              options={[
                { value: "all", label: t("alFilterAllTypologies") },
                ...ALERT_TYPOLOGIES.map((x) => ({ value: x as string, label: t(`alTypology_${x}` as const) })),
              ]}
            />
            <Segmented
              value={source === "" ? "all" : source}
              onChange={(v) => setSource(v === "all" ? "" : v)}
              ariaLabel={t("alFilterSource")}
              options={[
                { value: "all", label: t("alFilterAllSources") },
                ...SOURCES.map((s) => ({ value: s as string, label: t(`alSource_${s}` as const) })),
              ]}
            />
            <input
              className={fieldClass}
              style={{ width: 210 }}
              value={subjectFilter}
              onChange={(e) => setSubjectFilter(e.target.value)}
              placeholder={t("filterBySubject")}
              aria-label={t("alColSubject")}
            />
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
                { value: "customer", label: t("txnColCustomer") },
                { value: "typology", label: t("alColTypology") },
                { value: "severity", label: t("alColSeverity") },
                { value: "source", label: t("alColSource") },
              ]}
            />
            <SavedViews
              page="alerts"
              current={viewParams}
              canSave={activeFilters.length > 0}
              onApply={applyView}
              onSaved={(name) => toast(t("saveViewToast", { name }))}
            />
          </>
        }
      />

      <FilterBar filters={activeFilters} onClearAll={clearAll} />

      <SelectionBar count={selection.count} onClear={selection.clear}>
        <Button variant="primary" className="sm" onClick={bulkEscalate}>
          <IconFolder /> {t("bulkEscalate")}
        </Button>
        {manager ? (
          <span className="row" style={{ gap: 6, alignItems: "center" }}>
            <input
              className={fieldClass}
              style={{ width: 200 }}
              value={bulkReason}
              onChange={(e) => setBulkReason(e.target.value)}
              placeholder={t("bulkDismissReasonPlaceholder")}
              aria-label={t("alDismissReason")}
            />
            <Button variant="danger" className="sm" onClick={bulkDismiss} disabled={!bulkReason.trim()}>
              {t("bulkDismiss")}
            </Button>
          </span>
        ) : (
          <PermissionNote />
        )}
      </SelectionBar>

      <div className="split fill-shell">
        <Card>
          <DataState loading={loading} error={error} onRetry={load} empty={rows.length === 0}>
            {rows.length === 0 ? (
              <div className="card-b">
                <EmptyState
                  icon={<IconAlert className="h-8 w-8" />}
                  message={subjectFilter.trim() ? t("searchNoResults", { q: subjectFilter }) : t("alNoAlerts")}
                />
              </div>
            ) : visible.length === 0 ? (
              <div className="card-b">
                <EmptyState icon={<IconAlert className="h-8 w-8" />} message={t("searchNoResults", { q: subjectFilter })} />
              </div>
            ) : (
              <TableScroll>
                <table className="tbl">
                <thead>
                  <tr>
                    <SelectAllHeader
                      state={selection.headerStateFor(visible.map((a) => a.id))}
                      onToggle={() => selection.toggleVisible(visible.map((a) => a.id))}
                      label={t("selectAllRows")}
                    />
                    {(
                      [
                        ["ref", t("alColRef")],
                        ["subject", t("alColSubject")],
                        ["source", t("alColSource")],
                        ["typology", t("alColTypology")],
                        ["severity", t("alColSeverity")],
                        ["score", t("alColScore")],
                        ["status", t("alColStatus")],
                        ["age", t("alColAge")],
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
                    ? visible.map((a) => renderAlertRow(a, activeAlert, selectAlert, t, selection, visible))
                    : grouped.map((g) => {
                        const collapseKey = groupCollapseKey(groupBy, g.key);
                        const expanded = !collapsedGroups.has(collapseKey);
                        return (
                          <Fragment key={collapseKey}>
                            <tr className="group-row">
                              <td colSpan={9}>
                                <GroupHeader
                                  label={g.label}
                                  aggregate={g.aggregate}
                                  expanded={expanded}
                                  onToggle={() => toggleGroup(collapseKey)}
                                  openText={t("groupOpenAlerts", { count: g.aggregate.openCount ?? 0 })}
                                />
                              </td>
                            </tr>
                            {expanded && g.rows.map((a) => renderAlertRow(a, activeAlert, selectAlert, t, selection, visible))}
                          </Fragment>
                        );
                      })}
                </tbody>
                </table>
              </TableScroll>
            )}
          </DataState>
        </Card>

        {!collapsedSplit && <div className="col split-detail">{alertDetail}</div>}
      </div>

      {collapsedSplit && detailDrawerOpen && activeAlert && (
        <Drawer
          title={activeAlert.ref}
          subtitle={activeAlert.subjectName || undefined}
          width={520}
          onClose={() => setDetailDrawerOpen(false)}
        >
          {alertDetail}
        </Drawer>
      )}

      {(bulkProgress || bulkOutcomes) && (
        <BulkReport
          title={bulkTitle}
          progress={bulkProgress}
          outcomes={bulkOutcomes}
          onClose={() => {
            setBulkProgress(null);
            setBulkOutcomes(null);
          }}
        />
      )}
    </div>
  );
}

function renderAlertRow(
  a: AlertRecord,
  selected: AlertRecord | null,
  onSelect: (alert: AlertRecord) => void,
  t: ReturnType<typeof useTranslation>["t"],
  selection: ReturnType<typeof useSelection>,
  ordered: AlertRecord[],
) {
  return (
    <tr
      key={a.id}
      {...clickableRowProps(
        () => {
          onSelect(a);
        },
        { selected: selected?.id === a.id, className: SEVERITY_URGENCY[a.severity] },
      )}
    >
      <RowCheckbox
        checked={selection.isSelected(a.id)}
        label={t("selectRow", { name: a.ref })}
        onToggle={(shiftKey) => selection.toggle(a.id, { ordered: ordered.map((r) => r.id), shiftKey })}
      />
      <td className="miniid">{a.ref}</td>
      <td>
        <div className="name">{a.subjectName || "—"}</div>
      </td>
      <td>
        <span className={`pill ${SOURCE_PILL[a.source]}`}>{t(`alSource_${a.source}` as const)}</span>
      </td>
      <td className="sub">{t(`alTypology_${a.typology}` as const, a.typology)}</td>
      <td>
        <span className={`pill ${SEVERITY_PILL[a.severity]}`}>{t(`alSeverity_${a.severity}` as const)}</span>
      </td>
      <td className="mono">{pct(a.score)}</td>
      <td>
        <span className={`pill ${STATUS_PILL[a.status]}`}>{t(`alStatus_${a.status}` as const)}</span>
      </td>
      <td className="sub">
        <AgeBadge ts={a.createdTs} active={a.status === "new" || a.status === "in_review"} />
      </td>
    </tr>
  );
}

function alertGroupDimension(groupBy: Exclude<GroupMode, "none">, t: ReturnType<typeof useTranslation>["t"]): string {
  if (groupBy === "customer") return t("txnColCustomer");
  if (groupBy === "typology") return t("alColTypology");
  if (groupBy === "severity") return t("alColSeverity");
  return t("alColSource");
}

function alertGroupKey(a: AlertRecord, groupBy: Exclude<GroupMode, "none">): string {
  if (groupBy === "customer") return a.customerId || a.subjectName || "unknown";
  if (groupBy === "typology") return a.typology || "unknown";
  if (groupBy === "severity") return a.severity;
  return a.source;
}

function alertGroupLabel(
  key: string,
  groupBy: Exclude<GroupMode, "none">,
  sample: AlertRecord | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (groupBy === "customer") return sample?.subjectName || t("groupUnknown");
  if (groupBy === "typology") return t(`alTypology_${key}` as const, key);
  if (groupBy === "severity") return t(`alSeverity_${key}` as const, key);
  return t(`alSource_${key}` as const, key);
}

/** Inline customer-context block for the alert evidence packet (#267): identity
 *  + standing + KYC/screening recency + open work, with deep-links into the
 *  customer hub and that customer's open cases. The fetch is owned by the page
 *  (cached per id); this is pure presentation. */
function CustomerContext({
  customer,
  loading,
  error,
  onOpenCustomer,
  onOpenCases,
}: {
  customer: CustomerRecord | null;
  loading: boolean;
  error: boolean;
  onOpenCustomer: () => void;
  onOpenCases: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div style={{ marginTop: 14 }}>
      <div className="navgroup" style={{ padding: "0 0 8px" }}>
        {t("alCustomerContext")}
      </div>
      {error ? (
        <div className="note">{t("alCustomerLoadError")}</div>
      ) : loading || !customer ? (
        <div className="muted">{t("loading")}</div>
      ) : (
        <dl className="kv-list">
          <dt>{t("alCustomerName")}</dt>
          <dd>
            <button type="button" className="lnk" onClick={onOpenCustomer}>
              {customer.name}
            </button>
          </dd>
          <dt>{t("alCustomerRef")}</dt>
          <dd className="mono">{customer.ref}</dd>
          <dt>{t("alCustomerStatus")}</dt>
          <dd>
            <span className={`pill ${CUST_STATUS_PILL[customer.status] ?? "gray"}`}>
              {t(`custStatus_${customer.status}` as const, customer.status)}
            </span>
          </dd>
          <dt>{t("alCustomerRisk")}</dt>
          <dd>
            {customer.risk === "unscored" ? (
              <span className="pill gray">{t("custRiskUnscored")}</span>
            ) : (
              <RiskBadge level={customer.risk as RiskLevel} />
            )}
          </dd>
          <dt>{t("alCustomerScreened")}</dt>
          <dd>
            {customer.screenedTs ? (
              <AgeBadge ts={customer.screenedTs} />
            ) : (
              <span className="muted">{t("alCustomerNotScreened")}</span>
            )}
          </dd>
          <dt>{t("alCustomerOpenAlerts")}</dt>
          <dd className="mono">{customer.openAlerts}</dd>
          <dt>{t("alOpenCases")}</dt>
          <dd>
            <button type="button" className="lnk" onClick={onOpenCases}>
              {t("alOpenCases")} →
            </button>
          </dd>
        </dl>
      )}
    </div>
  );
}

/** A one-line "why it fired" summary derived from `alert.detail` (#267): a
 *  human typology sentence with the breached threshold/figures, shown above the
 *  raw detail dump. Falls back to a generic line when the figures are absent. */
function WhyItFired({ detail, typology }: { detail: Record<string, unknown>; typology: string }) {
  const { t } = useTranslation();
  const d = detail || {};
  const count = numOf(d.count);
  const total = numOf(d.total) ?? numOf(d.sum);
  const threshold = numOf(d.threshold);
  const window = numOf(d.windowHours);
  const countries = Array.isArray(d.countries)
    ? d.countries.map(primitiveText).filter((c) => c !== "—")
    : [];
  const typologyLabel = t(`alTypology_${typology}` as const, typology);

  let summary: string;
  if (typology === "structuring" && count != null && threshold != null) {
    summary = t("alWhySummaryStructuring", {
      count,
      total: numText(total),
      window: numText(window),
      threshold: numText(threshold),
    });
  } else if (typology === "velocity" && count != null && threshold != null) {
    summary = t("alWhySummaryVelocity", {
      count,
      total: numText(total),
      window: numText(window),
      threshold: numText(threshold),
    });
  } else if (typology === "high_risk_country" && countries.length > 0) {
    summary = t("alWhySummaryCountry", { count: count ?? countries.length, countries: countries.join(", ") });
  } else {
    summary = t("alWhySummaryGeneric", { typology: typologyLabel });
  }

  return (
    <div style={{ marginTop: 14 }}>
      <div className="navgroup" style={{ padding: "0 0 8px" }}>
        {t("alWhyFired")}
      </div>
      <div className="note">{summary}</div>
    </div>
  );
}

/** The matched sanctioned entity for a payment-party interdiction alert (#295):
 *  name, match score, datasets and topics, read prominently above the rest of
 *  the evidence. The values come from the gateway's alert `detail`. */
function InterdictionMatch({ detail }: { detail: Record<string, unknown> }) {
  const { t } = useTranslation();
  const d = detail || {};
  // Fail-closed review alert (issue #295): the counterparty could NOT be
  // screened (yente errored), so there is no matched entity — surface a clear
  // "not screened, flagged for mandatory review" banner instead of an empty match.
  if (d.screeningFailed === true || d.interdiction_unscreened === true) {
    return (
      <div style={{ marginTop: 14 }}>
        <div className="navgroup" style={{ padding: "0 0 8px" }}>
          {t("alUnscreenedTitle")}
        </div>
        <div className="note">{t("alUnscreenedIntro")}</div>
      </div>
    );
  }
  const matched = typeof d.matchedEntity === "string" && d.matchedEntity ? d.matchedEntity : "—";
  const score = numOf(d.score);
  const datasets = Array.isArray(d.datasets) ? d.datasets.map(primitiveText).filter((x) => x !== "—") : [];
  const topics = Array.isArray(d.topics) ? d.topics.map(primitiveText).filter((x) => x !== "—") : [];
  return (
    <div style={{ marginTop: 14 }}>
      <div className="navgroup" style={{ padding: "0 0 8px" }}>
        {t("alInterdictionTitle")}
      </div>
      <div className="note" style={{ marginBottom: 10 }}>
        {t("alInterdictionIntro")}
      </div>
      <dl className="kv-list">
        <dt>{t("alMatchedEntity")}</dt>
        <dd>
          <b>{matched}</b>
        </dd>
        <dt>{t("alMatchScore")}</dt>
        <dd className="mono">{score != null ? pct(score) : "—"}</dd>
        {datasets.length > 0 && (
          <>
            <dt>{t("alMatchDatasets")}</dt>
            <dd>
              <ListBadges codes={datasets} max={MAX_CONTEXT_ITEMS} />
            </dd>
          </>
        )}
        {topics.length > 0 && (
          <>
            <dt>{t("alMatchTopics")}</dt>
            <dd>
              <PillList items={topics} max={MAX_CONTEXT_ITEMS} />
            </dd>
          </>
        )}
      </dl>
    </div>
  );
}

/** Manager-gated hold/release controls for an interdiction alert (#295). A
 *  non-manager sees a permission note. Hold is offered while the payment is not
 *  yet held; once held, the release control (with the required false-positive
 *  rationale) appears. Held alerts can still be escalated (the parent renders
 *  Escalate alongside). */
function InterdictionActions({
  status,
  manager,
  rationale,
  onRationaleChange,
  onHold,
  onRelease,
}: {
  status: AlertStatus;
  manager: boolean;
  rationale: string;
  onRationaleChange: (v: string) => void;
  onHold: () => void;
  onRelease: () => void;
}) {
  const { t } = useTranslation();
  if (!manager) {
    return <div className="note">{t("alManagerOnlyInterdiction")}</div>;
  }
  if (status === "held") {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="note">{t("alHeldNote")}</div>
        <div style={{ display: "flex", gap: 8 }}>
          <input
            className={fieldClass}
            value={rationale}
            onChange={(e) => onRationaleChange(e.target.value)}
            placeholder={t("alReleaseRationalePlaceholder")}
            aria-label={t("alReleaseRationale")}
          />
          <Button variant="secondary" onClick={onRelease} disabled={!rationale.trim()}>
            {t("alRelease")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <Button variant="danger" onClick={onHold}>
      {t("alHold")}
    </Button>
  );
}

/** Coerce a detail value to a finite number, or null. */
function numOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Locale-grouped numeric text, or "—" when absent. */
function numText(v: number | null): string {
  return v == null ? "—" : v.toLocaleString();
}

const MAX_CONTEXT_ITEMS = 8;

/** Renders one rule/screening context entry — arrays as pills, nested objects
 *  as key/value lines, primitives as text. No raw JSON blobs. */
function DetailRow({
  fieldKey,
  label,
  value,
  onTransactionRef,
  transactionTitle,
}: {
  fieldKey: string;
  label: string;
  value: unknown;
  onTransactionRef: (ref: string) => void;
  transactionTitle: string;
}) {
  const txnRefs = fieldKey === "txnRefs" ? transactionRefsOf(value) : [];
  // Screening-source alerts carry a `datasets` array of list codes — render them
  // as context-bearing ListBadges (what being on each list means), not bare pills.
  const listCodes =
    fieldKey === "datasets" && Array.isArray(value)
      ? value.map(primitiveText).filter((x) => x !== "—")
      : [];
  return (
    <>
      <dt>{label}</dt>
      <dd style={{ wordBreak: "break-word" }}>
        {txnRefs.length > 0 ? (
          <TransactionRefList refs={txnRefs} onOpen={onTransactionRef} title={transactionTitle} />
        ) : listCodes.length > 0 ? (
          <ListBadges codes={listCodes} max={MAX_CONTEXT_ITEMS} />
        ) : (
          <DetailValue value={value} />
        )}
      </dd>
    </>
  );
}

function DetailValue({ value }: { value: unknown }) {
  if (Array.isArray(value)) {
    return <PillList items={value.map(primitiveText)} max={MAX_CONTEXT_ITEMS} />;
  }
  if (value && typeof value === "object") {
    return (
      <span style={{ display: "grid", gap: 2 }}>
        {Object.entries(value as Record<string, unknown>).map(([k, v]) => (
          <span key={k}>
            <span className="muted">{humanizeKey(k)}: </span>
            {primitiveText(v)}
          </span>
        ))}
      </span>
    );
  }
  return <span className="mono">{primitiveText(value)}</span>;
}

function TransactionRefList({
  refs,
  onOpen,
  title,
}: {
  refs: string[];
  onOpen: (ref: string) => void;
  title: string;
}) {
  const { t } = useTranslation();
  const shown = refs.slice(0, MAX_CONTEXT_ITEMS);
  return (
    <span className="row wrap" style={{ gap: 4 }}>
      {shown.map((ref) => (
        <button
          key={ref}
          type="button"
          className="pill gray mono"
          style={{ cursor: "pointer", fontSize: 11 }}
          title={title}
          onClick={() => onOpen(ref)}
        >
          {ref}
        </button>
      ))}
      {refs.length > shown.length && (
        <span className="muted" style={{ fontSize: 11 }}>
          {t("moreLists", { count: refs.length - shown.length })}
        </span>
      )}
    </span>
  );
}

function transactionRefsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((ref): ref is string => typeof ref === "string" && ref.trim().length > 0)
        .map((ref) => ref.trim())
    : [];
}

function primitiveText(v: unknown): string {
  if (v == null || v === "") return "—";
  if (typeof v === "number") return Number.isInteger(v) ? v.toLocaleString() : String(v);
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
