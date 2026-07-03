import { Fragment, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { listCustomers, listHistory, type ScreenHit } from "../api";
import { EntityDetailDrawer } from "../components/EntityDetailDrawer";
import { FilterToolbar } from "../components/FilterToolbar";
import { HitsTable } from "../components/HitsTable";
import { DataState } from "../components/DataState";
import { IconClock, IconChevron } from "../components/icons";
import { useToast } from "../components/Toast";
import {
  AgeBadge,
  Button,
  EmptyState,
  GroupHeader,
  RiskBadge,
  RiskColumnLabel,
  SectionHeader,
  Segmented,
  SortableTh,
  TableScroll,
  fieldClass,
} from "../components/ui";
import { humanizeKey } from "../lib/format";
import { groupRows, type RiskBand } from "../lib/group";
import {
  groupCollapseKey,
  initialGroupBy,
  persistGroupBy,
  readCollapsedGroupKeys,
  writeCollapsedGroupKeys,
} from "../lib/groupState";
import { clearJump, jumpTo, peekJump } from "../lib/jump";
import { setPrefill } from "../lib/prefill";
import { hashParam } from "../lib/route";
import { clickableRowProps } from "../lib/rowProps";
import { nextSort, sortRows, type SortDir, type SortState } from "../lib/sort";
import { riskLevel, riskWeight } from "../lib/risk";
import { useRouter } from "../router";
import { useStore } from "../store";
import type { CaseRecord, CustomerRecord, HistoryEntry, RiskLevel } from "../types";

const KNOWN_SOURCES = ["adhoc", "batch", "onboarding"] as const;

type SortKey = "when" | "subject" | "hits" | "risk";

/** Group-by dimensions for the investigation timeline (#107). "object" clusters
 *  by the screened subject; "day" clusters by calendar day. Batch runs (one bulk
 *  action) fold into a single cluster in either mode (there is no batch id on a
 *  screening run — see types.ts — so the fold key is the day the batch ran). */
type GroupMode = "none" | "object" | "day";

const GROUP_OPTIONS: GroupMode[] = ["none", "object", "day"];

function dayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function historyGroupKey(h: HistoryEntry, groupBy: Exclude<GroupMode, "none">): string {
  if (groupBy === "day") return dayKey(h.ts);
  // "object": ad-hoc / onboarding runs cluster by subject; a batch (one bulk
  // action) folds into one cluster per day so 50 rows read as one group.
  if (h.source === "batch") return `batch:${dayKey(h.ts)}`;
  return h.query.name || "unknown";
}

function historyGroupLabel(
  key: string,
  groupBy: Exclude<GroupMode, "none">,
  sample: HistoryEntry,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (groupBy === "day") return key;
  if (key.startsWith("batch:")) return `${t("historyBatchCluster")} · ${key.slice("batch:".length)}`;
  if (key === "unknown") return t("groupUnknown");
  return sample.query.name || key;
}

const SORT_ACCESSORS: Record<SortKey, (h: HistoryEntry) => string | number | null> = {
  when: (h) => h.ts,
  subject: (h) => h.query.name,
  hits: (h) => h.total,
  risk: (h) => (h.total > 0 ? riskWeight(h.topRisk) : null),
};

const SORT_DEFAULT: Record<SortKey, SortDir> = {
  when: "desc",
  subject: "asc",
  hits: "desc",
  risk: "desc",
};

function linkedCasesForRun(run: HistoryEntry, cases: CaseRecord[]): CaseRecord[] {
  const hitIds = new Set(run.hits.map((hit) => hit.id));
  const seen = new Set<string>();
  return cases.filter((c) => {
    if (seen.has(c.id)) return false;
    const linked = c.screeningRunId === run.id || hitIds.has(c.entityId);
    if (linked) seen.add(c.id);
    return linked;
  });
}

type CustomerLinkedHistoryEntry = HistoryEntry & {
  customerId?: string | null;
  customer_id?: string | null;
};

type CustomerLinkedQuery = HistoryEntry["query"] & {
  customerId?: string | null;
  customer_id?: string | null;
};

function normalName(value: string): string {
  return value.trim().toLowerCase();
}

function explicitCustomerId(run: HistoryEntry): string | null {
  const linkedRun = run as CustomerLinkedHistoryEntry;
  const linkedQuery = run.query as CustomerLinkedQuery;
  return (
    linkedRun.customerId ||
    linkedRun.customer_id ||
    linkedQuery.customerId ||
    linkedQuery.customer_id ||
    null
  );
}

function customerIdForRun(run: HistoryEntry, customers: CustomerRecord[]): string | null {
  const explicit = explicitCustomerId(run);
  if (explicit) {
    return customers.find((c) => c.id === explicit || c.ref === explicit)?.id ?? explicit;
  }

  const byRun = customers.find((c) => c.screeningRunId === run.id);
  if (byRun) return byRun.id;

  const subject = normalName(run.query.name);
  const exact = customers.filter((c) => normalName(c.name) === subject);
  return exact.length === 1 ? exact[0].id : null;
}

export function History() {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const { history, settings, loading, error, refresh, openCase, caseForEntity, cases } = useStore();
  const { navigate } = useRouter();
  // A dashboard row hands off its run id (one-shot) so it starts expanded;
  // the screening prior-screens strip hands off a subject name to pre-filter
  // (peek + clear-in-effect so StrictMode keeps the values).
  const [expanded, setExpanded] = useState<string | null>(() => peekJump("history")?.id ?? null);
  const [q, setQ] = useState(() => peekJump("historySubject")?.id ?? "");
  useEffect(() => {
    clearJump("history");
    clearJump("historySubject");
  }, []);
  const [source, setSource] = useState<string>(() => hashParam("source") || "all");
  const [outcome, setOutcome] = useState<"all" | "hits" | "clear">(() => {
    const o = hashParam("outcome");
    return o === "hits" || o === "clear" ? o : "all";
  });
  const [risk, setRisk] = useState<"all" | RiskLevel>(() => {
    const r = hashParam("risk");
    return r === "high" || r === "medium" || r === "low" ? r : "all";
  });
  const [sort, setSort] = useState<SortState<SortKey> | null>(null);
  const [groupBy, setGroupBy] = useState<GroupMode>(() =>
    initialGroupBy("history", GROUP_OPTIONS, "none"),
  );
  const [collapsedGroups, setCollapsedGroups] = useState(() => readCollapsedGroupKeys("history"));
  const [selected, setSelected] = useState<ScreenHit | null>(null);
  const [subjectRows, setSubjectRows] = useState<HistoryEntry[] | null>(null);
  const [subjectLoading, setSubjectLoading] = useState(false);
  const [subjectError, setSubjectError] = useState<string | null>(null);
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);

  useEffect(() => {
    let active = true;
    listCustomers()
      .then((rows) => {
        if (active) setCustomers(rows);
      })
      .catch(() => {
        if (active) setCustomers([]);
      });
    return () => {
      active = false;
    };
  }, []);

  // The gateway records more sources than the UI runs itself (e.g.
  // onboarding screens) — translate the known ones, humanize the rest.
  const sourceLabel = (s: string) =>
    i18n.exists(`source_${s}`) ? t(`source_${s}` as "source_adhoc") : humanizeKey(s);

  const serverQ = q.trim();
  useEffect(() => {
    if (!serverQ) {
      setSubjectRows(null);
      setSubjectError(null);
      setSubjectLoading(false);
      return;
    }
    let active = true;
    setSubjectLoading(true);
    setSubjectError(null);
    listHistory({ q: serverQ })
      .then((rows) => {
        if (active) setSubjectRows(rows);
      })
      .catch((e) => {
        if (active) setSubjectError(e instanceof Error ? e.message : t("gatewayError"));
      })
      .finally(() => {
        if (active) setSubjectLoading(false);
      });
    return () => {
      active = false;
    };
  }, [serverQ, t]);

  const baseHistory = serverQ ? (subjectRows ?? []) : history;
  const visible = useMemo(() => {
    let list = baseHistory;
    if (source !== "all") list = list.filter((h) => h.source === source);
    if (outcome !== "all") list = list.filter((h) => (outcome === "hits" ? h.total > 0 : h.total === 0));
    if (risk !== "all") list = list.filter((h) => h.total > 0 && h.topRisk === risk);
    const f = q.trim().toLowerCase();
    if (f) list = list.filter((h) => h.query.name.toLowerCase().includes(f));
    return sortRows(list, sort, SORT_ACCESSORS);
  }, [baseHistory, source, outcome, risk, q, sort]);

  // Grouped timeline (#107): an additive layer over `visible`. Group headers
  // carry count / worst-risk / oldest age and sort worst-first so a collapsed
  // group never hides urgency (A1 grouping-safety rule). Risk only counts for
  // runs that produced hits — a clear run has no meaningful risk band.
  const grouped = useMemo(() => {
    if (groupBy === "none") return [];
    return groupRows(visible, (h) => historyGroupKey(h, groupBy), {
      labelFn: (key, rows) => historyGroupLabel(key, groupBy, rows[0], t),
      riskFn: (h) => (h.total > 0 ? (h.topRisk as RiskBand) : undefined),
      flaggedFn: (h) => h.total > 0,
      timestampFn: (h) => h.ts,
    });
  }, [visible, groupBy, t]);

  function changeGroupBy(next: GroupMode) {
    setGroupBy(next);
    persistGroupBy("history", next);
  }

  function toggleGroup(key: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeCollapsedGroupKeys("history", next);
      return next;
    });
  }

  async function handleOpenCase(hit: ScreenHit, run: HistoryEntry) {
    const existing = caseForEntity(hit.id);
    if (existing) {
      toast(t("caseExists", { ref: existing.ref }), "info");
      return;
    }
    try {
      const c = await openCase({ hit, query: run.query, screeningRunId: run.id });
      toast(t("caseOpenedToast", { ref: c.ref }));
    } catch (err) {
      toast(err instanceof Error ? err.message : t("gatewayError"), "error");
    }
  }

  function jumpToCase(caseId: string) {
    jumpTo(navigate, "cases", caseId);
  }

  function jumpToCaseForHit(hit: ScreenHit) {
    const existing = caseForEntity(hit.id);
    if (existing) jumpToCase(existing.id);
  }

  function jumpToCustomer(customerId: string) {
    jumpTo(navigate, "customers", customerId);
  }

  // The per-row renderer is the timeline entry: actor/when, action, subject,
  // outcome, linked case + the re-screen / expand affordances. Grouping reuses
  // this verbatim, so an additive grouping layer changes no row behaviour.
  function renderRow(h: HistoryEntry) {
    const open = expanded === h.id;
    const linkedCases = linkedCasesForRun(h, cases);
    const singleLinkedCase = linkedCases.length === 1 ? linkedCases[0] : null;
    const linkedCustomerId = customerIdForRun(h, customers);
    const hasHits = h.hits.length > 0;
    // A run that produced high-risk hits leads with the critical accent (#101).
    const urgency = h.total > 0 && h.topRisk === "high" ? "row-urgent-critical" : undefined;
    return (
      <Fragment key={h.id}>
        <tr
          {...(hasHits
            ? clickableRowProps(() => setExpanded(open ? null : h.id), {
                expanded: open,
                className: urgency,
              })
            : { className: urgency })}
          title={hasHits ? t("clickForDetails") : undefined}
        >
          <td className="muted mono" style={{ fontSize: 12 }}>
            <AgeBadge ts={h.ts} />
          </td>
          <td>
            {linkedCustomerId ? (
              <button
                type="button"
                className="lnk name"
                title={t("viewCustomer")}
                aria-label={`${h.query.name} - ${t("viewCustomer")}`}
                style={{ background: "none", border: 0, padding: 0 }}
                onClick={(e) => {
                  e.stopPropagation();
                  jumpToCustomer(linkedCustomerId);
                }}
              >
                {h.query.name}
              </button>
            ) : (
              <span className="name">{h.query.name}</span>
            )}
          </td>
          <td className="muted">{h.query.entity_schema ?? "Person"}</td>
          <td>
            <span className="pill gray mono" style={{ fontSize: 11 }}>
              {h.query.dataset ?? "all"}
            </span>
          </td>
          <td>
            <span className="pill blue">{sourceLabel(h.source)}</span>
          </td>
          <td className="tabular-nums">{h.total}</td>
          <td>
            {h.total > 0 ? <RiskBadge level={h.topRisk} /> : <span className="muted">—</span>}
          </td>
          <td className="text-end whitespace-nowrap">
            {singleLinkedCase && (
              <Button
                variant="secondary"
                className="sm"
                onClick={(e) => {
                  e.stopPropagation();
                  jumpToCase(singleLinkedCase.id);
                }}
              >
                {t("viewCase")} →
              </Button>
            )}
            {linkedCases.length > 1 && (
              <span
                className="row wrap"
                style={{ gap: 6, justifyContent: "flex-end", display: "inline-flex" }}
              >
                <span className="pill gray">{t("relatedCases", { count: linkedCases.length })}</span>
                {linkedCases.map((c) => (
                  <Button
                    key={c.id}
                    variant="secondary"
                    className="sm mono"
                    title={t("viewCase")}
                    onClick={(e) => {
                      e.stopPropagation();
                      jumpToCase(c.id);
                    }}
                  >
                    {c.ref} {"->"}
                  </Button>
                ))}
              </span>
            )}
            <Button
              variant="ghost"
              className="sm"
              onClick={(e) => {
                e.stopPropagation();
                setPrefill(h.query);
                navigate("screening");
              }}
            >
              {t("rescreen")}
            </Button>
            {h.hits.length > 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setExpanded(open ? null : h.id);
                }}
                className="btn ghost sm ms-1"
                style={{ width: 30, padding: 0 }}
                aria-label={t("viewAll")}
                aria-expanded={open}
              >
                <IconChevron
                  className={`h-4 w-4 transition ${open ? "rotate-90" : "rtl:rotate-180"}`}
                />
              </button>
            )}
          </td>
        </tr>
        {open && (
          <tr>
            <td colSpan={8} style={{ background: "var(--surface-2)", padding: "16px 18px" }}>
              <HitsTable
                hits={h.hits}
                settings={settings}
                onSelect={setSelected}
                onOpenCase={(hit) => void handleOpenCase(hit, h)}
                onViewCase={jumpToCaseForHit}
                caseRefFor={(id) => caseForEntity(id)?.ref}
              />
            </td>
          </tr>
        )}
      </Fragment>
    );
  }

  if (!serverQ && history.length === 0) {
    return (
      <div>
        <SectionHeader title={t("historyTitle")} subtitle={t("historySubtitle")} />
        <DataState loading={loading} error={error} onRetry={refresh} empty>
          <EmptyState
            icon={<IconClock className="h-8 w-8" />}
            message={t("noHistory")}
            action={
              <Button variant="primary" onClick={() => navigate("screening")}>
                {t("runScreeningCta")}
              </Button>
            }
          />
        </DataState>
      </div>
    );
  }

  return (
    <div className="fill-host">
      <SectionHeader title={t("historyTitle")} subtitle={t("historySubtitle")} />

      <div className="note blue" style={{ marginBottom: 12 }}>
        <span>{t("riskSourceHistoryHint")}</span>
      </div>

      <FilterToolbar
        filters={
          <>
            <Segmented
              value={source}
              onChange={setSource}
              ariaLabel={t("colSource")}
              options={[
                { value: "all", label: t("all") },
                ...KNOWN_SOURCES.map((s) => ({ value: s as string, label: sourceLabel(s) })),
              ]}
            />
            <Segmented<"all" | "hits" | "clear">
              value={outcome}
              onChange={setOutcome}
              ariaLabel={t("colResult")}
              options={[
                { value: "all", label: t("all") },
                { value: "hits", label: t("withHits") },
                { value: "clear", label: t("clearResult") },
              ]}
            />
            <Segmented<"all" | RiskLevel>
              value={risk}
              onChange={setRisk}
              ariaLabel={t("filterRisk")}
              options={[
                { value: "all", label: t("all") },
                { value: "high", label: t("risk_high") },
                { value: "medium", label: t("risk_medium") },
                { value: "low", label: t("risk_low") },
              ]}
            />
            <input
              className={fieldClass}
              style={{ width: 210 }}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("filterBySubject")}
              aria-label={t("search")}
            />
            <span className="muted" style={{ fontSize: 12.5, alignSelf: "center" }}>
              {t("showingOf", { shown: visible.length, total: baseHistory.length })}
            </span>
          </>
        }
        viewControls={
          <Segmented<GroupMode>
            value={groupBy}
            onChange={changeGroupBy}
            ariaLabel={t("groupBy")}
            options={[
              { value: "none", label: t("groupNone") },
              { value: "object", label: t("historyGroupObject") },
              { value: "day", label: t("historyGroupDay") },
            ]}
          />
        }
      />

      {subjectError && (
        <div className="note red" style={{ marginBottom: 12 }}>
          {subjectError}
        </div>
      )}
      {subjectLoading && (
        <p className="muted" style={{ fontSize: 13, marginBottom: 12 }}>
          {t("loading")}
        </p>
      )}

      <div className="card fill-shell">
        <TableScroll>
          <table className="tbl">
          <thead>
            <tr>
              <SortableTh
                label={t("colWhen")}
                sortKey="when"
                sort={sort}
                onSort={(k) => setSort(nextSort(sort, k, SORT_DEFAULT[k]))}
              />
              <SortableTh
                label={t("subject")}
                sortKey="subject"
                sort={sort}
                onSort={(k) => setSort(nextSort(sort, k, SORT_DEFAULT[k]))}
              />
              <th>{t("colSchema")}</th>
              <th>{t("dataset")}</th>
              <th>{t("colSource")}</th>
              <SortableTh
                label={t("hits")}
                sortKey="hits"
                sort={sort}
                onSort={(k) => setSort(nextSort(sort, k, SORT_DEFAULT[k]))}
              />
              <SortableTh
                label={<RiskColumnLabel source="server" />}
                sortKey="risk"
                sort={sort}
                onSort={(k) => setSort(nextSort(sort, k, SORT_DEFAULT[k]))}
              />
              <th />
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 && (
              <tr>
                <td colSpan={8} className="muted" style={{ textAlign: "center", padding: "24px 8px" }}>
                  {t("searchNoResults", { q })}
                </td>
              </tr>
            )}
            {groupBy === "none"
              ? visible.map(renderRow)
              : grouped.map((g) => {
                  const collapseKey = groupCollapseKey(groupBy, g.key);
                  const groupOpen = !collapsedGroups.has(collapseKey);
                  return (
                    <Fragment key={collapseKey}>
                      <tr className="group-row">
                        <td colSpan={8}>
                          <GroupHeader
                            label={g.label}
                            aggregate={g.aggregate}
                            expanded={groupOpen}
                            onToggle={() => toggleGroup(collapseKey)}
                            flaggedText={t("groupFlagged", { count: g.aggregate.flaggedCount ?? 0 })}
                          />
                        </td>
                      </tr>
                      {groupOpen && g.rows.map(renderRow)}
                    </Fragment>
                  );
                })}
          </tbody>
          </table>
        </TableScroll>
      </div>
      <EntityDetailDrawer
        hit={selected}
        level={selected ? riskLevel(selected.score, settings) : "low"}
        existingCaseRef={selected ? caseForEntity(selected.id)?.ref : undefined}
        onClose={() => setSelected(null)}
        onOpenCase={(hit) => {
          const run = history.find((h) => h.hits.some((stored) => stored.id === hit.id));
          if (run) void handleOpenCase(hit, run);
          setSelected(null);
        }}
        onViewCase={(hit) => {
          jumpToCaseForHit(hit);
          setSelected(null);
        }}
      />
    </div>
  );
}
