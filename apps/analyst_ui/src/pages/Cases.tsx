import { Fragment, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  createSar,
  decideSar,
  getCustomer,
  getSar,
  listAlerts,
  listCaseAssignees,
  listCases,
  listDocuments,
  updateSarNarrative,
  type CaseAssignee,
} from "../api";
import { roles, username } from "../auth";
import { FilterBar, type ActiveFilter } from "../components/FilterBar";
import { FilterToolbar } from "../components/FilterToolbar";
import { SavedViews } from "../components/SavedViews";
import { IconAlert, IconCheck, IconFolder } from "../components/icons";
import {
  AgeBadge,
  Button,
  Card,
  Drawer,
  EmptyState,
  FreshnessStamp,
  GroupHeader,
  RiskBadge,
  RiskSourcePill,
  ScoreBar,
  SectionHeader,
  Segmented,
  StatusPill,
  TopicPills,
  fieldClass,
} from "../components/ui";
import { DataState } from "../components/DataState";
import { DocumentsPanel } from "../components/DocumentsPanel";
import { ListBadges } from "../components/ListInfo";
import { ReadinessBadge, ReadinessChecklist } from "../components/Readiness";
import { useToast } from "../components/Toast";
import {
  ACTIVE_CASE_FILTER,
  caseStatusFilterFromParam,
  isActiveCaseStatus,
  matchesCaseStatusFilter,
  type CaseStatusFilter,
} from "../lib/cases";
import { clearJump, jumpTo, peekJump } from "../lib/jump";
import { lineageOf } from "../lib/lineage";
import { setLeafLabel } from "../lib/trail";
import { hashParam, setHashParams } from "../lib/route";
import { setPrefill } from "../lib/prefill";
import { formatDateTime, pct } from "../lib/format";
import { groupRows } from "../lib/group";
import {
  computeDocCompleteness,
  deriveReadiness,
  screeningFreshness,
  type ReadinessItem,
  type ReadinessSummary,
} from "../lib/readiness";
import {
  groupCollapseKey,
  initialGroupBy,
  persistGroupBy,
  readCollapsedGroupKeys,
  writeCollapsedGroupKeys,
} from "../lib/groupState";
import { useRouter } from "../router";
import { useStore } from "../store";
import { useMediaQuery } from "../lib/useMediaQuery";
import {
  CASE_STATUSES,
  type AlertRecord,
  type CaseRecord,
  type CaseStatus,
  type CustomerRecord,
  type DocumentRecord,
  type SarReport,
} from "../types";

// Required KYC document types for a decision-ready case (#266). The readiness
// primitive (W0) maps these to localised labels (passport / ID / proof of address).
const REQUIRED_CASE_DOCS = ["passport", "id", "proof_of_address"];

// Alert statuses that count as "reviewed" for decision readiness — an alert
// still `new` is an un-triaged input, so it warns rather than blocks (#266).
const REVIEWED_ALERT_STATUSES = new Set(["in_review", "escalated", "dismissed"]);

// Transitions that require a manager (manager_l2 / admin) — the maker-checker gate.
// The gateway enforces this; the UI mirrors it to disable the buttons up front.
const MANAGER_ONLY: CaseStatus[] = ["confirmed", "cleared"];

function isManager(): boolean {
  const r = roles();
  return r.includes("manager_l2") || r.includes("admin");
}

// Pill tones reused from the Alerts / Customers pages for consistency.
const SEVERITY_PILL: Record<string, string> = {
  critical: "red",
  high: "amber",
  medium: "blue",
  low: "gray",
};
const CUST_STATUS_PILL: Record<string, string> = {
  pending: "amber",
  active: "green",
  rejected: "red",
  inactive: "gray",
};

type SortMode = "newest" | "oldest" | "score";

// Ownership scope on the worklist (#297 review). "mine" is **owner-based**
// (the case is assigned to me right now); "openedByMe" is the separate history
// affordance (I originally opened it, regardless of who owns it now). These two
// were conflated into one filter before — a case reassigned away from its opener
// still showed in that opener's "Mine".
type MineFilter = "all" | "mine" | "openedByMe";

function mineFilterFromParam(v: string | null): MineFilter {
  return v === "mine" || v === "openedByMe" ? v : "all";
}

// Group-by dimensions (issue #100). With "none" selected, the "All" worklist
// falls back to the #105 status queues below.
type GroupMode = "none" | "status" | "assignee" | "customer";

const GROUP_OPTIONS: GroupMode[] = ["none", "status", "assignee", "customer"];

function caseGroupDimension(groupBy: Exclude<GroupMode, "none">, t: ReturnType<typeof useTranslation>["t"]): string {
  if (groupBy === "status") return t("filterStatus");
  if (groupBy === "assignee") return t("assignee");
  return t("txnColCustomer");
}

function caseGroupKey(c: CaseRecord, groupBy: Exclude<GroupMode, "none">): string {
  if (groupBy === "status") return c.status;
  if (groupBy === "assignee") return c.assignee || "unassigned";
  return c.subjectName || "unknown";
}

function caseGroupLabel(
  key: string,
  groupBy: Exclude<GroupMode, "none">,
  sample: CaseRecord | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (key === "unassigned") return t("groupUnassigned");
  if (key === "unknown") return t("groupUnknown");
  if (groupBy === "status") return t(`status_${key}` as const, key);
  if (groupBy === "customer") return sample?.subjectName || key;
  return key;
}

// --- status queues (issue #105) ----------------------------------------------
// The "All" worklist renders as prioritised queues instead of one flat list.
// A case lands in its first matching queue (top to bottom), so the counts
// always sum to the filtered total:
//   overdue          — still active and past its SERVER-owned, tiered SLA (#297)
//   unassigned       — active with no owner
//   awaitingManager  — escalated: explicitly waiting on a manager decision
//   ready            — in_review: worked and ready for a disposition
//   recent           — everything else (fresh open work + decided cases)

// Fallback SLA window when the gateway didn't send `overdue` (older payloads).
// The server is authoritative (#297); this flat constant is only a degraded
// fallback and is slated for removal once every case carries server SLA fields.
const SLA_LATE_MS = 72 * 3_600_000;

// True when the case is late: prefer the server-owned `overdue` flag (#297),
// fall back to the flat client window only when the server didn't send one.
function isCaseOverdue(c: CaseRecord, now: number): boolean {
  if (typeof c.overdue === "boolean") return c.overdue;
  return isActiveCaseStatus(c.status) && now - c.createdTs > SLA_LATE_MS;
}

type QueueKey = "overdue" | "unassigned" | "awaitingManager" | "ready" | "recent";

const QUEUE_ORDER: QueueKey[] = ["overdue", "unassigned", "awaitingManager", "ready", "recent"];

const QUEUE_LABEL_KEY: Record<QueueKey, string> = {
  overdue: "queueOverdue",
  unassigned: "queueUnassigned",
  awaitingManager: "queueAwaitingManager",
  ready: "queueReady",
  recent: "queueRecent",
};

function queueOf(c: CaseRecord, now: number): QueueKey {
  const active = isActiveCaseStatus(c.status);
  if (active && isCaseOverdue(c, now)) return "overdue";
  if (active && !c.assignee) return "unassigned";
  if (c.status === "escalated") return "awaitingManager";
  if (c.status === "in_review") return "ready";
  return "recent";
}

// Tone for the SLA tier pill — tighter tier = hotter colour.
const SLA_TIER_PILL: Record<string, string> = {
  critical: "red",
  high: "amber",
  medium: "blue",
  low: "gray",
};

/** The source alert's transaction refs, when the typology carries them. */
function txnRefsOf(alert: AlertRecord | null | undefined): string[] {
  const refs = alert?.detail?.txnRefs;
  return Array.isArray(refs) ? refs.filter((r): r is string => typeof r === "string") : [];
}

export function Cases() {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const { cases, setCaseStatus, addCaseNote, assignCase, loading, error, lastLoaded, refresh } =
    useStore();
  const { navigate } = useRouter();

  // Seed filters from the URL hash (shareable, survives refresh; #103).
  const [statusFilter, setStatusFilter] = useState<CaseStatusFilter>(() =>
    caseStatusFilterFromParam(hashParam("status")),
  );
  // Ownership scope. "mine" is **owner-based** (assignee === me) — a case
  // reassigned away from me leaves my queue. "openedByMe" is the separate
  // "Opened by me" history affordance (the case I originally opened, regardless
  // of who owns it now); the two were conflated before (#297 review).
  const [mine, setMine] = useState<MineFilter>(() => mineFilterFromParam(hashParam("mine")));
  const [sortMode, setSortMode] = useState<SortMode>(() => {
    const s = hashParam("sort");
    return s === "oldest" || s === "score" ? s : "newest";
  });
  const [groupBy, setGroupBy] = useState<GroupMode>(() => initialGroupBy("cases", GROUP_OPTIONS, "none"));
  const [collapsedGroups, setCollapsedGroups] = useState(() => readCollapsedGroupKeys("cases"));
  const [q, setQ] = useState(() => hashParam("q"));
  // Initial selection may be handed off by the topbar search or an alert
  // (one-shot; peek + clear-in-effect so StrictMode keeps the value).
  const [selectedId, setSelectedId] = useState<string | null>(() => peekJump("cases")?.id ?? null);
  const [customerFilter, setCustomerFilter] = useState(() => peekJump("casesCustomer"));
  const [scopedCases, setScopedCases] = useState<CaseRecord[]>([]);
  const [scopedLoading, setScopedLoading] = useState(false);
  const [scopedError, setScopedError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  // Assign/reassign target a manager types in (analysts only ever claim).
  // Cleared whenever the case shown in the detail pane changes (the reset effect
  // after `selected` below), so it never bleeds across cases.
  const [assignTo, setAssignTo] = useState("");
  // Optional handoff context the assigner passes to the new owner (#297).
  const [assignNote, setAssignNote] = useState("");
  // Eligible assignees for the manager's autocomplete; empty for analysts and
  // when the admin adapter is unconfigured (then the input is a free-text box).
  const [assignees, setAssignees] = useState<CaseAssignee[]>([]);
  const [printing, setPrinting] = useState(false);
  const collapsedSplit = useMediaQuery("(max-width: 1180px)");
  const [detailDrawerOpen, setDetailDrawerOpen] = useState(false);
  useEffect(() => {
    clearJump("cases");
    clearJump("casesCustomer");
  }, []);

  const serverQ = q.trim();
  const serverStatus =
    statusFilter === "all" || statusFilter === ACTIVE_CASE_FILTER ? undefined : statusFilter;
  const needsServerCases = Boolean(customerFilter || serverQ);
  useEffect(() => {
    if (!needsServerCases) {
      setScopedCases([]);
      return;
    }
    let active = true;
    setScopedLoading(true);
    setScopedError(null);
    const params = {
      ...(customerFilter ? { customerId: customerFilter.id } : {}),
      ...(serverStatus ? { status: serverStatus } : {}),
      ...(serverQ ? { q: serverQ } : {}),
    };
    listCases(params)
      .then((rows) => {
        if (active) setScopedCases(rows);
      })
      .catch((e) => {
        if (active) setScopedError(e instanceof Error ? e.message : t("gatewayError"));
      })
      .finally(() => {
        if (active) setScopedLoading(false);
      });
    return () => {
      active = false;
    };
  }, [customerFilter, needsServerCases, serverQ, serverStatus, t]);

  const me = username();
  const activeCases = needsServerCases ? scopedCases : cases;
  const filtered = useMemo(() => {
    let list = activeCases.filter((c) => matchesCaseStatusFilter(c, statusFilter));
    // "Mine" = cases I currently own (owner-based); "Opened by me" = cases I
    // opened, whoever owns them now. A reassigned case leaves "Mine" but stays in
    // "Opened by me" (#297 review).
    if (mine === "mine") list = list.filter((c) => c.assignee === me);
    else if (mine === "openedByMe") list = list.filter((c) => c.openedBy === me);
    const f = q.trim().toLowerCase();
    if (f) {
      list = list.filter(
        (c) => c.subjectName.toLowerCase().includes(f) || c.ref.toLowerCase().includes(f),
      );
    }
    const sorted = [...list];
    if (sortMode === "newest") sorted.sort((a, b) => b.updatedTs - a.updatedTs);
    else if (sortMode === "oldest") sorted.sort((a, b) => a.updatedTs - b.updatedTs);
    else sorted.sort((a, b) => b.score - a.score);
    return sorted;
  }, [activeCases, statusFilter, mine, q, sortMode, me, needsServerCases]);

  // Status queues for the "All" view; an explicit status filter stays flat.
  const queues = useMemo(() => {
    const now = Date.now();
    const buckets = new Map<QueueKey, CaseRecord[]>(QUEUE_ORDER.map((k) => [k, []]));
    for (const c of filtered) buckets.get(queueOf(c, now))!.push(c);
    return QUEUE_ORDER.map((key) => ({ key, items: buckets.get(key)! })).filter(
      (s) => s.items.length > 0,
    );
  }, [filtered]);

  const selected = activeCases.find((c) => c.id === selectedId) ?? filtered[0] ?? null;

  // Reset the assign fields whenever the case shown in the detail pane changes —
  // keyed off the *effective* selected case (which can change via the filtered[0]
  // fallback even when selectedId doesn't), so a half-typed assignee or handoff
  // note can never be written to the wrong case's immutable decision log (#297).
  const shownCaseId = selected?.id ?? null;
  useEffect(() => {
    setAssignTo("");
    setAssignNote("");
  }, [shownCaseId]);

  const manager = isManager();

  // Managers get an autocomplete of eligible assignees (analysts only ever claim
  // themselves, so they don't need the roster). Degrades silently to a free-text
  // box when the gateway can't enumerate them (admin adapter unconfigured → []).
  useEffect(() => {
    if (!manager) return;
    let active = true;
    listCaseAssignees()
      .then((rows) => active && setAssignees(rows))
      .catch(() => active && setAssignees([]));
    return () => {
      active = false;
    };
  }, [manager]);

  // Dimension grouping (issue #100) with collapsible safety-rollup headers.
  const grouped = useMemo(() => {
    if (groupBy === "none") return [];
    const dimension = caseGroupDimension(groupBy, t);
    return groupRows(filtered, (c) => caseGroupKey(c, groupBy), {
      labelFn: (key, rows) => `${dimension} · ${caseGroupLabel(key, groupBy, rows[0], t)}`,
      riskFn: (c) => c.risk,
      openFn: (c) => isActiveCaseStatus(c.status),
      timestampFn: (c) => c.updatedTs,
      activeTimestampFn: (c) => (isActiveCaseStatus(c.status) ? c.updatedTs : null),
    });
  }, [filtered, groupBy, t]);

  function changeGroupBy(next: GroupMode) {
    setGroupBy(next);
    persistGroupBy("cases", next);
  }

  function toggleGroup(key: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeCollapsedGroupKeys("cases", next);
      return next;
    });
  }

  // Targeted source-alert lookup (issue #105): one /alerts?caseId= call per
  // visited case, cached; null marks "no source alert" so we don't refetch.
  const [alertByCase, setAlertByCase] = useState<Record<string, AlertRecord | null>>({});
  useEffect(() => {
    if (!selected || selected.id in alertByCase) return;
    const caseId = selected.id;
    let active = true;
    listAlerts({ caseId, status: "all" })
      .then((rows) => {
        if (active) setAlertByCase((m) => ({ ...m, [caseId]: rows[0] ?? null }));
      })
      .catch(() => {
        if (active) setAlertByCase((m) => ({ ...m, [caseId]: null }));
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  // Customer standing for the selected case (via its source alert) — answers
  // "is this an actual client, and are they still active?". Cached per case;
  // null marks a failed/irrelevant lookup so we don't refetch.
  const [custByCase, setCustByCase] = useState<Record<string, CustomerRecord | null>>({});
  const sourceAlertLoaded = selected ? selected.id in alertByCase : false;
  const srcAlertState = selected ? alertByCase[selected.id] : undefined;
  const srcAlert = srcAlertState ?? undefined;
  const caseCustomer = selected ? custByCase[selected.id] : undefined;
  const canFindCustomer = Boolean(
    selected?.subjectName.trim() &&
      sourceAlertLoaded &&
      !caseCustomer &&
      !(srcAlertState && srcAlertState.customerId),
  );
  useEffect(() => {
    if (!selected) return;
    const customerId = alertByCase[selected.id]?.customerId;
    if (!customerId || selected.id in custByCase) return;
    const caseId = selected.id;
    getCustomer(customerId)
      .then((c) => setCustByCase((m) => ({ ...m, [caseId]: c })))
      .catch(() => setCustByCase((m) => ({ ...m, [caseId]: null })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, alertByCase]);

  const srcTxnRefs = txnRefsOf(srcAlert);

  // Case documents for the decision-readiness panel (#266): one
  // /case/{id}/documents call per visited case, cached; `undefined` marks
  // "not loaded yet" (KYC rows stay neutral until it resolves), an empty array
  // marks "no documents" (the KYC rows then read as missing).
  const [docsByCase, setDocsByCase] = useState<Record<string, DocumentRecord[]>>({});
  const caseDocs = selected ? docsByCase[selected.id] : undefined;
  const caseDocsLoaded = selected ? selected.id in docsByCase : false;
  useEffect(() => {
    if (!selected || selected.id in docsByCase) return;
    const caseId = selected.id;
    let active = true;
    listDocuments("cases", caseId)
      .then((rows) => {
        if (active) setDocsByCase((m) => ({ ...m, [caseId]: rows }));
      })
      .catch(() => {
        if (active) setDocsByCase((m) => ({ ...m, [caseId]: [] }));
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  // Decision readiness (#266): turn data the brief already has — case
  // documents, the case's customer standing, the source-alert status, and
  // whether a rationale note exists — into the shared readiness surface (W0).
  // Every field is feature-detected: a row that can't be computed yet stays
  // `na` (inert) so it never fabricates a blocker. The server stays the
  // enforcer; this only tells the analyst what's still missing.
  const readiness = useMemo<ReadinessSummary | null>(() => {
    if (!selected) return null;
    const items: ReadinessItem[] = [];

    // KYC documents — only assert once the documents call has resolved, else
    // the rows would flash "missing" before they load.
    if (caseDocsLoaded) {
      items.push(...computeDocCompleteness(caseDocs ?? [], REQUIRED_CASE_DOCS));
    }

    // Customer onboarded — active = ok, pending/inactive = warn, rejected =
    // missing (a rejected client is a hard problem). No resolved customer →
    // inert (the case may predate the customer master).
    if (caseCustomer) {
      const onboarded: ReadinessItem = {
        key: "customer",
        label: "caseReadinessCustomer",
        state:
          caseCustomer.status === "active"
            ? "ok"
            : caseCustomer.status === "rejected"
              ? "missing"
              : "warn",
        detail:
          caseCustomer.status === "active" ? undefined : `custStatus_${caseCustomer.status}`,
      };
      items.push(onboarded);
    }

    // Source alert reviewed — in_review/escalated/dismissed = triaged (ok), a
    // still-`new` alert warns. No source alert → inert.
    if (srcAlert) {
      items.push({
        key: "alert",
        label: "caseReadinessAlert",
        state: REVIEWED_ALERT_STATUSES.has(srcAlert.status) ? "ok" : "warn",
        detail: REVIEWED_ALERT_STATUSES.has(srcAlert.status)
          ? undefined
          : "caseReadinessAlertNew",
      });
    }

    // Screening current — from the customer's last-screened timestamp. Only
    // when a customer is resolved (the helper would otherwise read a missing
    // timestamp as a hard blocker).
    if (caseCustomer) {
      items.push(screeningFreshness(caseCustomer.screenedTs ?? undefined));
    }

    // Rationale present — at least one note in the audit trail. A disposition
    // without a recorded rationale warns (pairs with R3/BF-21).
    const hasNote = (selected.events ?? []).some((e) => e.type === "note" && e.text);
    items.push({
      key: "rationale",
      label: "caseReadinessRationale",
      state: hasNote ? "ok" : "warn",
      detail: hasNote ? undefined : "caseReadinessRationaleHint",
    });

    return deriveReadiness(items);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, caseDocs, caseDocsLoaded, caseCustomer, srcAlert, selected?.events]);

  // Recommended next action (#266): derive a single plain-language nudge from
  // the readiness verdict + the case's legal next states (`allowedTargets`).
  // Blocked → resolve the gap; review → review the soft caveats; ready but
  // disposition is manager-gated for a non-manager → awaiting a manager; ready
  // and dispositionable → proceed. Pure read of state already in hand.
  const recommendedAction = useMemo<string | null>(() => {
    if (!selected || !readiness) return null;
    if (readiness.state === "blocked") return t("caseReadinessActionBlocked");
    const targets = selected.allowedTargets ?? [];
    const canDispose = targets.some((s) => MANAGER_ONLY.includes(s));
    if (readiness.state === "review") return t("caseReadinessActionReview");
    if (canDispose && !manager) return t("caseReadinessActionAwaitManager");
    if (canDispose) return t("caseReadinessActionReady");
    return t("caseReadinessActionProgress");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, readiness, manager, t]);

  // Data-derived ownership lineage for the selected case (#215): customer ›
  // alert › case, reconstructed from the source alert + its customer rather
  // than the path the analyst walked. Built from records already in hand.
  const lineage = useMemo(
    () =>
      selected
        ? lineageOf(
            { route: "cases", id: selected.id },
            {
              cases: [selected],
              alerts: srcAlert ? [srcAlert] : [],
              customers: caseCustomer ? [caseCustomer] : [],
            },
          )
        : [],
    [selected, srcAlert, caseCustomer],
  );

  // Print the case file once the print view is in the DOM.
  useEffect(() => {
    if (!printing) return;
    window.print();
    setPrinting(false);
  }, [printing]);

  async function changeStatus(c: CaseRecord, status: CaseStatus, isUndo = false) {
    if (MANAGER_ONLY.includes(status) && !manager) {
      toast(t("requiresManager"), "error");
      return;
    }
    const prev = c.status;
    try {
      const updated = await setCaseStatus(c.id, status);
      if (needsServerCases) {
        setScopedCases((rows) => rows.map((row) => (row.id === updated.id ? updated : row)));
      }
      if (isUndo) {
        toast(t("statusReverted", { status: t(`status_${status}`) }));
        return;
      }
      // Offer Undo only when the server's NEW state-machine allows the reverse
      // transition back to where we came from — never fake an inverse. Gate it
      // behind the same maker/checker rule a manual change would face.
      const reversible =
        (updated.allowedTargets ?? []).includes(prev) && (!MANAGER_ONLY.includes(prev) || manager);
      toast(
        t("statusChanged", { status: t(`status_${status}`) }),
        "success",
        reversible
          ? { label: t("undo"), onClick: () => void changeStatus(updated, prev, true) }
          : undefined,
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : t("gatewayError"), "error");
    }
  }

  async function postNote(c: CaseRecord) {
    if (!note.trim()) return;
    const text = note;
    setNote("");
    try {
      await addCaseNote(c.id, text);
      if (needsServerCases) {
        const params = {
          ...(customerFilter ? { customerId: customerFilter.id } : {}),
          ...(serverStatus ? { status: serverStatus } : {}),
          ...(serverQ ? { q: serverQ } : {}),
        };
        setScopedCases(await listCases(params));
      }
    } catch (err) {
      setNote(text);
      toast(err instanceof Error ? err.message : t("gatewayError"), "error");
    }
  }

  async function doAssign(c: CaseRecord, assignee: string, note?: string) {
    const target = assignee.trim();
    if (!target) return;
    const handoff = note?.trim() || undefined;
    try {
      const updated = await assignCase(c.id, target, handoff);
      if (needsServerCases) {
        setScopedCases((rows) => rows.map((row) => (row.id === updated.id ? updated : row)));
      }
      setAssignTo("");
      setAssignNote("");
      toast(t("caseAssigned", { assignee: target }), "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : t("gatewayError"), "error");
    }
  }

  function rescreen(c: CaseRecord) {
    setPrefill(c.subjectQuery);
    navigate("screening");
  }

  function selectCase(id: string) {
    setSelectedId(id);
    const picked = activeCases.find((x) => x.id === id);
    if (picked) setLeafLabel(picked.ref, id); // label the trail leaf with the case (#199 P2)
    if (collapsedSplit) setDetailDrawerOpen(true);
  }

  useEffect(() => {
    if (!collapsedSplit) setDetailDrawerOpen(false);
  }, [collapsedSplit]);

  // Targets to offer: prefer the server's state-machine list; fall back locally.
  const targetsFor = (c: CaseRecord): CaseStatus[] =>
    c.allowedTargets && c.allowedTargets.length
      ? c.allowedTargets
      : CASE_STATUSES.filter((s) => s !== c.status);

  // The decision log: real audit events (status changes + notes), newest
  // first — never string-encoded pseudo-notes (issue #105).
  const decisionLog = useMemo(
    () =>
      [...(selected?.events ?? [])]
        .filter(
          (e) =>
            (e.type === "status" && e.toStatus) ||
            ((e.type === "note" || e.type === "sar") && e.text),
        )
        .sort((a, b) => b.ts - a.ts),
    [selected],
  );

  // Mirror the filter set into the URL hash (shareable, survives refresh; #103).
  // Idempotent; leaves params other code owns (e.g. `group`) untouched. Each
  // param is written only when it differs from the natural landing default.
  useEffect(() => {
    setHashParams({
      status: statusFilter === "all" ? null : statusFilter,
      mine: mine === "all" ? null : mine,
      sort: sortMode === "newest" ? null : sortMode,
      q: q.trim(),
    });
  }, [statusFilter, mine, sortMode, q]);

  // Per-tab counts on the status filter, over the cases currently in scope
  // (same "Flagged (3)" semantics as Batch).
  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = { all: activeCases.length, active: 0 };
    for (const s of CASE_STATUSES) counts[s] = 0;
    for (const c of activeCases) {
      counts[c.status] = (counts[c.status] ?? 0) + 1;
      if (isActiveCaseStatus(c.status)) counts.active += 1;
    }
    return counts;
  }, [activeCases]);

  function clearAllFilters() {
    setStatusFilter("all");
    setMine("all");
    setSortMode("newest");
    setQ("");
    setCustomerFilter(null);
  }

  // Saved views (issue #103): the current filterset, and how to restore one.
  const viewParams = {
    status: statusFilter === "all" ? "" : statusFilter,
    mine: mine === "all" ? "" : mine,
    sort: sortMode === "newest" ? "" : sortMode,
    q: q.trim(),
  };
  function applyView(params: Record<string, string>) {
    setStatusFilter(caseStatusFilterFromParam(params.status ?? ""));
    setMine(mineFilterFromParam(params.mine ?? null));
    const so = params.sort;
    setSortMode(so === "oldest" || so === "score" ? so : "newest");
    setQ(params.q ?? "");
  }

  // Active-filter chips: each non-default filter, with a one-click clear.
  const activeFilters: ActiveFilter[] = [];
  if (statusFilter !== "all")
    activeFilters.push({
      key: "status",
      label: t("filterChipStatus", {
        value: statusFilter === ACTIVE_CASE_FILTER ? t("activeCases") : t(`status_${statusFilter}` as const, statusFilter),
      }),
      onClear: () => setStatusFilter("all"),
    });
  if (mine !== "all")
    activeFilters.push({
      key: "mine",
      label: mine === "mine" ? t("casesMine") : t("casesOpenedByMe"),
      onClear: () => setMine("all"),
    });
  if (customerFilter)
    activeFilters.push({
      key: "customer",
      label: t("filteredByCustomer", { name: customerFilter.label ?? customerFilter.id.slice(0, 8) }),
      onClear: () => setCustomerFilter(null),
    });
  if (q.trim())
    activeFilters.push({
      key: "q",
      label: t("filterChipSearch", { value: q.trim() }),
      onClear: () => setQ(""),
    });

  function renderCaseCard(c: CaseRecord) {
    const active = selected?.id === c.id;
    const cardAlert = alertByCase[c.id];
    // High-risk cases lead with the urgency accent (issue #101). The accent
    // (left border + tint) rides the `.case-card` class rather than a table-row
    // class. The card is a div with role="button" (not a real <button>) so it
    // can legally contain the interactive TopicPills "+N more" expander below —
    // a <button> inside a <button> is an invalid DOM nesting that also
    // double-fired (toggling topics AND selecting the case).
    const urgency = c.risk === "high" ? "row-urgent-high" : "";
    return (
      <div
        key={c.id}
        role="button"
        tabIndex={0}
        aria-pressed={active}
        onClick={() => selectCase(c.id)}
        onKeyDown={(e) => {
          // Only the card itself activates on Enter/Space. A keydown on a
          // focused inner control (the TopicPills "+N more" expander) bubbles
          // here too, and the expander's *click* stopPropagation can't stop the
          // separate keydown — selecting the case on it would re-introduce the
          // double-activation bug for keyboard users.
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            selectCase(c.id);
          }
        }}
        className={`case-card w-full text-start ${urgency}`}
        style={{
          background: active ? "var(--brand-soft)" : "var(--surface)",
          border: `1px solid ${active ? "var(--brand)" : "var(--line)"}`,
          borderRadius: "var(--radius)",
          padding: "10px 14px",
          boxShadow: "var(--shadow-sm)",
          transition: "0.12s",
          cursor: "pointer",
        }}
      >
        <div className="between gap-2">
          <span className="miniid">{c.ref}</span>
          <StatusPill status={c.status} />
        </div>
        <div className="mt-1 truncate" style={{ fontWeight: 600, fontSize: 13, color: "var(--ink)" }}>
          {c.subjectName}
        </div>
        {/* The nature of the issue, scannable from the queue itself: entity
            topics if the match carried them, else the source alert's typology
            (when that case's targeted lookup has run). */}
        {(c.topics.length > 0 || cardAlert) && (
          <div className="row wrap mt-1" style={{ gap: 4 }}>
            {c.topics.length > 0 ? (
              <TopicPills topics={c.topics} max={2} />
            ) : cardAlert ? (
              <span className={`pill ${SEVERITY_PILL[cardAlert.severity] ?? "gray"}`} style={{ fontSize: 11 }}>
                {t(`alTypology_${cardAlert.typology}` as const, cardAlert.typology)}
              </span>
            ) : null}
          </div>
        )}
        <div className="row wrap mt-1" style={{ gap: 8, fontSize: 12 }}>
          <RiskBadge level={c.risk} />
          <span className="tabular-nums muted">{pct(c.score)}</span>
          <span className="muted" style={{ marginInlineStart: "auto" }}>
            <AgeBadge ts={c.updatedTs} active={isActiveCaseStatus(c.status)} />
          </span>
        </div>
      </div>
    );
  }

  const caseDetail = selected ? (
    <Card>
      <div className="card-h">
        <IconFolder />
        <span className="ct">{selected.ref}</span>
        <span className="cs">{selected.subjectName}</span>
        <div className="ch-r">
          <Button variant="ghost" onClick={() => setPrinting(true)}>
            {t("caseExportFile")}
          </Button>
          {readiness && <ReadinessBadge summary={readiness} />}
          <StatusPill status={selected.status} />
        </div>
      </div>

      <div className="card-b">
        {selected.status === "confirmed" && (
          <div className="note red" style={{ marginBottom: 14 }}>
            <IconAlert />
            <div>{t("caseVerdictConfirmed")}</div>
          </div>
        )}
        {selected.status === "cleared" && (
          <div className="note green" style={{ marginBottom: 14 }}>
            <IconCheck />
            <div>{t("caseVerdictCleared")}</div>
          </div>
        )}
        <div className="note blue" style={{ marginBottom: 14 }}>
          <span>{t("riskSourceCaseHint")}</span>
        </div>

        <div className="between flex-wrap gap-3" style={{ marginBottom: 16 }}>
          <div>
            <h3 style={{ fontWeight: 700, fontSize: 17, color: "var(--ink)", marginBottom: 4 }}>
              {selected.subjectName}
            </h3>
            <p style={{ fontSize: 13, color: "var(--ink-2)" }}>
              {t("matchedEntity")}: <b>{selected.entityCaption}</b>{" "}
              <span className="muted">({selected.entitySchema ?? "—"})</span>
            </p>
            <div className="row wrap" style={{ gap: 6, marginTop: 8, alignItems: "center" }}>
              <span className="muted" style={{ fontSize: 12 }}>
                {t("whyFlagged")}:
              </span>
              {selected.topics.length > 0 ? (
                <TopicPills topics={selected.topics} />
              ) : srcAlert ? (
                <span className={`pill ${SEVERITY_PILL[srcAlert.severity] ?? "gray"}`} style={{ fontSize: 11 }}>
                  {t(`alTypology_${srcAlert.typology}` as const, srcAlert.typology)}
                </span>
              ) : (
                <span className="muted">—</span>
              )}
              {selected.datasets.length > 0 && (
                <span className="pill gray" style={{ fontSize: 11 }}>
                  {t("listsCount", { count: selected.datasets.length })}
                </span>
              )}
            </div>
          </div>
          <div style={{ textAlign: "end" }}>
            <ScoreBar score={selected.score} level={selected.risk} />
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 6 }}>
              <RiskSourcePill source="server" />
            </div>
          </div>
        </div>

        <dl className="kv-list" style={{ marginBottom: 20 }}>
          <dt>{t("assignee")}</dt>
          <dd>
            <CaseOwnershipControl
              selected={selected}
              me={me}
              manager={manager}
              assignTo={assignTo}
              setAssignTo={setAssignTo}
              assignNote={assignNote}
              setAssignNote={setAssignNote}
              assignees={assignees}
              onAssign={(who, handoff) => void doAssign(selected, who, handoff)}
            />
          </dd>
          <dt>{t("openedBy")}</dt>
          <dd>{selected.openedBy}</dd>
          <dt>{t("caseSlaAge")}</dt>
          <dd>
            <AgeBadge ts={selected.createdTs} active={isActiveCaseStatus(selected.status)} />
          </dd>
          {selected.slaTier && (
            <>
              <dt>{t("caseSlaTier")}</dt>
              <dd className="row wrap" style={{ gap: 6, alignItems: "center" }}>
                <span className={`pill ${SLA_TIER_PILL[selected.slaTier] ?? "gray"}`}>
                  {t(`slaTier_${selected.slaTier}` as const, selected.slaTier)}
                </span>
                {selected.overdue && isActiveCaseStatus(selected.status) ? (
                  <span className="pill red">{t("caseSlaOverdue")}</span>
                ) : null}
              </dd>
            </>
          )}
          {typeof selected.slaDueTs === "number" && selected.slaDueTs > 0 && (
            <>
              <dt>{t("caseSlaDue")}</dt>
              <dd>{formatDateTime(selected.slaDueTs, i18n.language)}</dd>
            </>
          )}
          <dt>{t("created")}</dt>
          <dd>{formatDateTime(selected.createdTs, i18n.language)}</dd>
          <dt>{t("updated")}</dt>
          <dd>{formatDateTime(selected.updatedTs, i18n.language)}</dd>
          <dt>{t("colDatasets")}</dt>
          <dd>
            <ListBadges codes={selected.datasets} />
          </dd>
          <dt>{t("colTopics")}</dt>
          <dd>
            <TopicPills topics={selected.topics} />
          </dd>
          {caseCustomer ? (
            <>
              <dt>{t("caseCustomer")}</dt>
              <dd>
                <button
                  type="button"
                  className="lnk"
                  onClick={() => jumpTo(navigate, "customers", caseCustomer.id, { label: caseCustomer.name })}
                >
                  {caseCustomer.ref} · {caseCustomer.name}
                </button>
                <span
                  className={`pill ${CUST_STATUS_PILL[caseCustomer.status] ?? "gray"}`}
                  style={{ marginInlineStart: 8 }}
                >
                  {t(`custStatus_${caseCustomer.status}` as const, caseCustomer.status)}
                </span>
              </dd>
            </>
          ) : canFindCustomer && selected ? (
            <>
              <dt>{t("caseCustomer")}</dt>
              <dd>
                <span>{selected.subjectName}</span>
                <button
                  type="button"
                  className="lnk"
                  style={{ marginInlineStart: 8 }}
                  onClick={() => navigate("customers", { q: selected.subjectName })}
                >
                  {t("findCustomer")}
                </button>
              </dd>
            </>
          ) : null}
          {srcAlert && (
            <>
              <dt>{t("caseSourceAlert")}</dt>
              <dd>
                <button
                  type="button"
                  className="lnk miniid"
                  onClick={() => jumpTo(navigate, "alerts", srcAlert.id, { label: srcAlert.ref })}
                >
                  {srcAlert.ref} →
                </button>
              </dd>
            </>
          )}
          {srcTxnRefs.length > 0 && (
            <>
              <dt>{t("caseSourceTxns")}</dt>
              <dd>
                <span className="row wrap" style={{ gap: 4 }}>
                  {srcTxnRefs.map((ref) => (
                    <button
                      key={ref}
                      type="button"
                      className="pill gray mono"
                      style={{ cursor: "pointer", fontSize: 11 }}
                      title={t("caseViewTxn")}
                      onClick={() => jumpTo(navigate, "transactions", ref, { label: ref })}
                    >
                      {ref}
                    </button>
                  ))}
                </span>
              </dd>
            </>
          )}
        </dl>

        {readiness && (
          <div className="note" style={{ display: "block", marginBottom: 20 }}>
            <p
              style={{
                fontSize: 11,
                fontWeight: 700,
                letterSpacing: "0.05em",
                textTransform: "uppercase",
                color: "var(--ink-3)",
                marginBottom: 10,
              }}
            >
              {t("caseReadinessTitle")}
            </p>
            <ReadinessChecklist items={readiness.items} title="" />
            {recommendedAction && (
              <p
                className="row"
                style={{ gap: 6, marginTop: 12, fontSize: 13, color: "var(--ink-2)" }}
              >
                <span style={{ fontWeight: 700, color: "var(--ink)" }}>
                  {t("caseReadinessNextAction")}:
                </span>
                <span>{recommendedAction}</span>
              </p>
            )}
          </div>
        )}

        <div style={{ marginBottom: 20 }}>
          <p
            style={{
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: "0.05em",
              textTransform: "uppercase",
              color: "var(--ink-3)",
              marginBottom: 10,
            }}
          >
            {t("changeStatus")}
          </p>
          <div className="row wrap" style={{ gap: 8 }}>
            {targetsFor(selected).map((s) => {
              const gated = MANAGER_ONLY.includes(s) && !manager;
              return (
                <Button
                  key={s}
                  variant={s === "confirmed" ? "danger" : "secondary"}
                  disabled={gated}
                  title={gated ? t("requiresManager") : undefined}
                  onClick={() => changeStatus(selected, s)}
                >
                  {t(`action_${s}`)}
                </Button>
              );
            })}
            <Button variant="ghost" onClick={() => rescreen(selected)}>
              {t("rescreen")}
            </Button>
            {selected.screeningRunId && (
              <Button
                variant="ghost"
                onClick={() => jumpTo(navigate, "history", selected.screeningRunId!)}
              >
                {t("viewOriginalScreening")} →
              </Button>
            )}
          </div>
          {readiness?.state === "blocked" &&
            targetsFor(selected).some((s) => MANAGER_ONLY.includes(s)) && (
              <div className="note amber" style={{ marginTop: 12 }}>
                <IconAlert />
                <div>{t("caseReadinessDispositionBlocked")}</div>
              </div>
            )}
          {!manager && (
            <div className="note" style={{ marginTop: 12 }}>
              <IconAlert />
              <div>{t("requiresManager")}</div>
            </div>
          )}
        </div>

        <div style={{ borderTop: "1px solid var(--line)", paddingTop: 18 }}>
          <p
            style={{
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: "0.05em",
              textTransform: "uppercase",
              color: "var(--ink-3)",
              marginBottom: 12,
            }}
          >
            {t("notes")}
          </p>
          <div className="row" style={{ gap: 8, marginBottom: 16 }}>
            <input
              className={fieldClass}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t("notePlaceholder")}
              onKeyDown={(e) => {
                if (e.key === "Enter") postNote(selected);
              }}
            />
            <Button variant="primary" onClick={() => postNote(selected)} disabled={!note.trim()}>
              {t("postNote")}
            </Button>
          </div>

          <div className="tl">
            {decisionLog.length === 0 && (
              <p className="muted" style={{ fontSize: 13 }}>
                {t("noNotes")}
              </p>
            )}
            {decisionLog.map((e, i) => (
              <div key={i} className="tl-item done">
                <div className="tl-t">
                  {e.type === "status"
                    ? t("statusChanged", { status: t(`status_${e.toStatus as CaseStatus}`) })
                    : e.text}
                </div>
                <div className="tl-d">
                  {e.actor} · {formatDateTime(e.ts, i18n.language)}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div style={{ borderTop: "1px solid var(--line)", paddingTop: 18 }}>
          <p
            style={{
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: "0.05em",
              textTransform: "uppercase",
              color: "var(--ink-3)",
              marginBottom: 12,
            }}
          >
            {t("docTabDocuments")}
          </p>
          <DocumentsPanel owner="cases" id={selected.id} />
        </div>

        {selected.status === "confirmed" && (
          <CaseSarSection caseRecord={selected} manager={manager} />
        )}
      </div>
    </Card>
  ) : null;

  if (!needsServerCases && cases.length === 0) {
    return (
      <div>
        <SectionHeader title={t("casesTitle")} subtitle={t("casesSubtitle")} />
        <DataState loading={loading} error={error} onRetry={refresh} empty>
          <EmptyState
            icon={<IconFolder className="h-8 w-8" />}
            message={t("noCases")}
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
      <SectionHeader
        title={t("casesTitle")}
        subtitle={t("casesSubtitle")}
        lineage={lineage}
        action={
          <div className="row" style={{ gap: 12, alignItems: "center", flexWrap: "wrap" }}>
            <FreshnessStamp ts={lastLoaded} busy={loading} onRefresh={() => void refresh()} />
            <Segmented<CaseStatusFilter>
              value={statusFilter}
              onChange={setStatusFilter}
              ariaLabel={t("filterStatus")}
              options={[
                { value: "all", label: `${t("all")} (${statusCounts.all})` },
                { value: ACTIVE_CASE_FILTER, label: `${t("activeCases")} (${statusCounts.active})` },
                ...CASE_STATUSES.map((s) => ({ value: s, label: `${t(`status_${s}`)} (${statusCounts[s] ?? 0})` })),
              ]}
            />
          </div>
        }
      />

      {/* Worklist controls: my queue, ordering, quick text filter */}
      <FilterToolbar
        className="sticky"
        filters={
          <>
            <Segmented<MineFilter>
              value={mine}
              onChange={setMine}
              ariaLabel={t("assignee")}
              options={[
                { value: "all", label: t("all") },
                { value: "mine", label: t("casesMine") },
                { value: "openedByMe", label: t("casesOpenedByMe") },
              ]}
            />
            <Segmented<SortMode>
              value={sortMode}
              onChange={setSortMode}
              ariaLabel={t("sortBy")}
              options={[
                { value: "newest", label: t("sortNewest") },
                { value: "oldest", label: t("sortOldest") },
                { value: "score", label: t("sort_score") },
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
                { value: "status", label: t("filterStatus") },
                { value: "assignee", label: t("assignee") },
                { value: "customer", label: t("txnColCustomer") },
              ]}
            />
            <SavedViews
              page="cases"
              current={viewParams}
              canSave={activeFilters.length > 0}
              onApply={applyView}
              onSaved={(name) => toast(t("saveViewToast", { name }))}
            />
          </>
        }
      />

      <FilterBar filters={activeFilters} onClearAll={clearAllFilters} />

      {/* Worklist + detail panel */}
      {scopedError && (
        <div className="note red" style={{ marginBottom: 12 }}>
          <IconAlert />
          <div>{scopedError}</div>
        </div>
      )}
      {scopedLoading && (
        <p className="muted" style={{ fontSize: 13, marginBottom: 12 }}>
          {t("loading")}
        </p>
      )}
      <div className="split split-cases fill-shell">
        {/* Worklist — a chosen Group-by dimension wins (#100); otherwise the
            "All" view renders the #105 status queues, and an explicit status
            filter stays flat. */}
        <div className="col split-list">
          {groupBy !== "none"
            ? grouped.map((g) => {
                const collapseKey = groupCollapseKey(groupBy, g.key);
                const expanded = !collapsedGroups.has(collapseKey);
                return (
                  <Fragment key={collapseKey}>
                    <div className="group-section">
                      <GroupHeader
                        label={g.label}
                        aggregate={g.aggregate}
                        expanded={expanded}
                        onToggle={() => toggleGroup(collapseKey)}
                        openText={t("groupOpenCases", { count: g.aggregate.openCount ?? 0 })}
                      />
                      {expanded && g.rows.map(renderCaseCard)}
                    </div>
                  </Fragment>
                );
              })
            : statusFilter === "all"
              ? queues.map(({ key, items }) => (
                  <div key={key} className="col" style={{ gap: 8 }}>
                    <div className="navgroup" style={{ padding: "4px 2px 0" }}>
                      {t(QUEUE_LABEL_KEY[key])} ({items.length})
                    </div>
                    {items.map(renderCaseCard)}
                  </div>
                ))
              : filtered.map(renderCaseCard)}
          {filtered.length === 0 && (
            <p className="muted" style={{ textAlign: "center", padding: "24px 8px", fontSize: 13 }}>
              {t("noCases")}
            </p>
          )}
        </div>

        {/* Detail panel */}
        {!collapsedSplit && (
        <div className="split-detail">
          {caseDetail}
        </div>
        )}
      </div>

      {collapsedSplit && detailDrawerOpen && selected && (
        <Drawer
          title={selected.ref}
          subtitle={selected.subjectName}
          width={560}
          onClose={() => setDetailDrawerOpen(false)}
        >
          {caseDetail}
        </Drawer>
      )}

      {/* Print-only case file (issue #105): rendered outside the app shell so
          @media print can show just this document. */}
      {printing &&
        selected &&
        createPortal(
          <CaseFile
            caseRecord={selected}
            srcAlert={srcAlert ?? null}
            customer={caseCustomer ?? null}
            txnRefs={srcTxnRefs}
          />,
          document.body,
        )}
    </div>
  );
}

/** Print-friendly case file: brief, status history, decision log and the
 *  screening evidence — what an analyst attaches to a referral. */
// SAR/STR filing section (#296) — shown on the case detail when the case is
// confirmed. Drafts/edits the narrative, surfaces the SLA-coloured filing
// deadline, and offers the manager-gated file / no-file actions. Self-contained:
// loads its own SAR per case so the rest of the page doesn't re-render on it.
const MS_PER_DAY = 24 * 3600 * 1000;

// Returns the deadline label + an SLA tone class (`green`/`amber`/`red`).
function sarDeadline(
  t: ReturnType<typeof useTranslation>["t"],
  dueTs: number | null,
): { label: string; tone: "green" | "amber" | "red" | "gray" } {
  if (dueTs == null) return { label: t("sarNoDeadline"), tone: "gray" };
  const days = Math.ceil((dueTs - Date.now()) / MS_PER_DAY);
  if (days < 0) return { label: t("sarOverdue", { n: -days }), tone: "red" };
  if (days === 0) return { label: t("sarDueToday"), tone: "red" };
  if (days <= 7) return { label: t("sarDueIn", { n: days }), tone: "amber" };
  return { label: t("sarDueIn", { n: days }), tone: "green" };
}

function CaseSarSection({ caseRecord: c, manager }: { caseRecord: CaseRecord; manager: boolean }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [sar, setSar] = useState<SarReport | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const [filedRef, setFiledRef] = useState("");
  const [rationale, setRationale] = useState("");
  const [decideMode, setDecideMode] = useState<"none" | "file" | "no_file">("none");

  useEffect(() => {
    let active = true;
    setLoaded(false);
    getSar(c.id)
      .then((r) => {
        if (!active) return;
        setSar(r);
        setDraft(r?.narrative ?? "");
      })
      .catch(() => active && setSar(null))
      .finally(() => active && setLoaded(true));
    return () => {
      active = false;
    };
  }, [c.id]);

  const decided = sar != null && sar.status !== "draft";
  // Unsaved narrative edits must not be silently lost at the file/no-file
  // moment: block the terminal decision until the draft is saved (issue #296).
  const dirty = sar != null && !decided && draft !== sar.narrative;

  async function start() {
    setBusy(true);
    try {
      const r = await createSar(c.id);
      setSar(r);
      setDraft(r.narrative);
    } catch (err) {
      toast(err instanceof Error ? err.message : t("gatewayError"), "error");
    } finally {
      setBusy(false);
    }
  }

  async function saveNarrative() {
    if (!sar) return;
    setBusy(true);
    try {
      const r = await updateSarNarrative(c.id, draft);
      setSar(r);
      toast(t("sarNarrativeSaved"), "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : t("gatewayError"), "error");
    } finally {
      setBusy(false);
    }
  }

  async function submitDecision() {
    if (!sar) return;
    if (!manager) {
      toast(t("sarManagerOnly"), "error");
      return;
    }
    // Never file/decline with a stale narrative — the edited draft must be
    // saved first so the persisted artifact matches what the manager sees.
    if (dirty) {
      toast(t("sarSaveBeforeFiling"), "error");
      return;
    }
    if (decideMode === "file" && !filedRef.trim()) {
      toast(t("sarRefRequired"), "error");
      return;
    }
    if (decideMode === "no_file" && !rationale.trim()) {
      toast(t("sarRationaleRequired"), "error");
      return;
    }
    setBusy(true);
    try {
      const body =
        decideMode === "file"
          ? ({ decision: "file", filedRef: filedRef.trim() } as const)
          : ({ decision: "no_file", rationale: rationale.trim() } as const);
      const r = await decideSar(c.id, body);
      setSar(r);
      setDecideMode("none");
      toast(decideMode === "file" ? t("sarFiledDone") : t("sarNoFileDone"), "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : t("gatewayError"), "error");
    } finally {
      setBusy(false);
    }
  }

  const deadline = sarDeadline(t, sar?.filingDueTs ?? null);
  const statusLabel =
    sar?.status === "filed"
      ? t("sarStatusFiled")
      : sar?.status === "no_file"
        ? t("sarStatusNoFile")
        : t("sarStatusDraft");

  return (
    <div style={{ borderTop: "1px solid var(--line)", paddingTop: 18 }} data-testid="sar-section">
      <p
        style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: "0.05em",
          textTransform: "uppercase",
          color: "var(--ink-3)",
          marginBottom: 10,
        }}
      >
        {t("sarTitle")}
      </p>

      {!loaded ? (
        <p className="muted" style={{ fontSize: 13 }}>
          …
        </p>
      ) : !sar ? (
        <div>
          <div className="note blue" style={{ marginBottom: 12 }}>
            <span>{t("sarConfirmedHint")}</span>
          </div>
          <Button variant="primary" disabled={busy} onClick={start}>
            {t("sarStartDraft")}
          </Button>
        </div>
      ) : (
        <div>
          <div className="row wrap" style={{ gap: 8, alignItems: "center", marginBottom: 12 }}>
            <span className={`pill ${sar.status === "filed" ? "green" : sar.status === "no_file" ? "gray" : "blue"}`}>
              {statusLabel}
            </span>
            <span className="row" style={{ gap: 6, alignItems: "center" }}>
              <span className="muted" style={{ fontSize: 12 }}>
                {t("sarDeadline")}:
              </span>
              <span className={`pill ${deadline.tone}`} style={{ fontSize: 11 }} data-testid="sar-deadline">
                {deadline.label}
              </span>
            </span>
          </div>

          <label className="muted" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
            {t("sarNarrative")}
          </label>
          <textarea
            className={fieldClass}
            style={{ minHeight: 140, width: "100%", fontFamily: "inherit" }}
            value={decided ? sar.narrative : draft}
            readOnly={decided}
            onChange={(e) => setDraft(e.target.value)}
            aria-label={t("sarNarrative")}
          />
          {!decided && (
            <div className="row" style={{ gap: 8, marginTop: 8, alignItems: "center" }}>
              <Button
                variant="secondary"
                disabled={busy || draft === sar.narrative}
                onClick={saveNarrative}
              >
                {t("sarSaveNarrative")}
              </Button>
              <span className="muted" style={{ fontSize: 12 }}>
                {t("sarNarrativeHint")}
              </span>
            </div>
          )}

          {decided ? (
            <div className="note" style={{ marginTop: 14, display: "block" }}>
              <p style={{ fontSize: 13 }}>
                <b>
                  {sar.decision === "file" ? t("sarDecisionFile") : t("sarDecisionNoFile")}
                </b>
                {sar.actor ? ` · ${sar.actor}` : ""}
              </p>
              {sar.filedRef && (
                <p style={{ fontSize: 13, marginTop: 4 }}>
                  {t("sarFiledRef")}: <span className="mono">{sar.filedRef}</span>
                </p>
              )}
              {sar.rationale && (
                <p style={{ fontSize: 13, marginTop: 4 }}>{sar.rationale}</p>
              )}
            </div>
          ) : (
            <div style={{ marginTop: 16 }}>
              {decideMode === "none" && (
                <>
                  <div className="row wrap" style={{ gap: 8 }}>
                    <Button
                      variant="primary"
                      disabled={!manager || dirty}
                      title={
                        !manager
                          ? t("sarManagerOnly")
                          : dirty
                            ? t("sarSaveBeforeFiling")
                            : undefined
                      }
                      onClick={() => setDecideMode("file")}
                    >
                      {t("sarFile")}
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={!manager || dirty}
                      title={
                        !manager
                          ? t("sarManagerOnly")
                          : dirty
                            ? t("sarSaveBeforeFiling")
                            : undefined
                      }
                      onClick={() => setDecideMode("no_file")}
                    >
                      {t("sarNoFile")}
                    </Button>
                  </div>
                  {dirty && manager && (
                    <div
                      className="note amber"
                      style={{ marginTop: 12 }}
                      data-testid="sar-unsaved-warning"
                    >
                      <IconAlert />
                      <div>{t("sarSaveBeforeFiling")}</div>
                    </div>
                  )}
                </>
              )}

              {decideMode === "file" && (
                <div className="col" style={{ gap: 8 }}>
                  <label className="muted" style={{ fontSize: 12 }}>
                    {t("sarFiledRef")}
                  </label>
                  <input
                    className={fieldClass}
                    value={filedRef}
                    onChange={(e) => setFiledRef(e.target.value)}
                    placeholder={t("sarFiledRefPlaceholder")}
                    aria-label={t("sarFiledRef")}
                  />
                  <div className="row" style={{ gap: 8 }}>
                    <Button
                      variant="primary"
                      disabled={busy || dirty || !filedRef.trim()}
                      title={dirty ? t("sarSaveBeforeFiling") : undefined}
                      onClick={submitDecision}
                    >
                      {t("sarFile")}
                    </Button>
                    <Button variant="ghost" onClick={() => setDecideMode("none")}>
                      {t("cancel")}
                    </Button>
                  </div>
                </div>
              )}

              {decideMode === "no_file" && (
                <div className="col" style={{ gap: 8 }}>
                  <label className="muted" style={{ fontSize: 12 }}>
                    {t("sarRationale")}
                  </label>
                  <textarea
                    className={fieldClass}
                    style={{ minHeight: 80, width: "100%", fontFamily: "inherit" }}
                    value={rationale}
                    onChange={(e) => setRationale(e.target.value)}
                    placeholder={t("sarRationalePlaceholder")}
                    aria-label={t("sarRationale")}
                  />
                  <div className="row" style={{ gap: 8 }}>
                    <Button
                      variant="primary"
                      disabled={busy || dirty || !rationale.trim()}
                      title={dirty ? t("sarSaveBeforeFiling") : undefined}
                      onClick={submitDecision}
                    >
                      {t("sarNoFile")}
                    </Button>
                    <Button variant="ghost" onClick={() => setDecideMode("none")}>
                      {t("cancel")}
                    </Button>
                  </div>
                </div>
              )}

              {!manager && (
                <div className="note amber" style={{ marginTop: 12 }}>
                  <IconAlert />
                  <div>{t("sarManagerOnly")}</div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CaseFile({
  caseRecord: c,
  srcAlert,
  customer,
  txnRefs,
}: {
  caseRecord: CaseRecord;
  srcAlert: AlertRecord | null;
  customer: CustomerRecord | null;
  txnRefs: string[];
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const statusHistory = (c.events ?? []).filter((e) => e.type === "status" && e.toStatus);
  const notes = (c.events ?? []).filter((e) => e.type === "note" && e.text);
  return (
    <div className="case-file">
      <h1>
        {t("caseFileTitle")} — {c.ref}
      </h1>
      <p>{t("caseFileGenerated", { when: formatDateTime(Date.now(), lang) })}</p>

      <h2>{t("casesTitle")}</h2>
      <table>
        <tbody>
          <tr>
            <th>{t("name")}</th>
            <td>{c.subjectName}</td>
          </tr>
          <tr>
            <th>{t("matchedEntity")}</th>
            <td>
              {c.entityCaption} ({c.entitySchema ?? "—"})
            </td>
          </tr>
          <tr>
            <th>{t("filterStatus")}</th>
            <td>{t(`status_${c.status}`)}</td>
          </tr>
          <tr>
            <th>{t("assignee")}</th>
            <td>{c.assignee || "—"}</td>
          </tr>
          <tr>
            <th>{t("openedBy")}</th>
            <td>{c.openedBy}</td>
          </tr>
          <tr>
            <th>{t("created")}</th>
            <td>{formatDateTime(c.createdTs, lang)}</td>
          </tr>
          <tr>
            <th>{t("updated")}</th>
            <td>{formatDateTime(c.updatedTs, lang)}</td>
          </tr>
          {customer && (
            <tr>
              <th>{t("caseCustomer")}</th>
              <td>
                {customer.ref} · {customer.name} ({t(`custStatus_${customer.status}` as const, customer.status)})
              </td>
            </tr>
          )}
          {srcAlert && (
            <tr>
              <th>{t("caseSourceAlert")}</th>
              <td>
                {srcAlert.ref} — {t(`alTypology_${srcAlert.typology}` as const, srcAlert.typology)}
              </td>
            </tr>
          )}
          {txnRefs.length > 0 && (
            <tr>
              <th>{t("caseSourceTxns")}</th>
              <td>{txnRefs.join(", ")}</td>
            </tr>
          )}
        </tbody>
      </table>

      <h2>{t("caseFileEvidence")}</h2>
      <table>
        <tbody>
          <tr>
            <th>{t("colScore")}</th>
            <td>
              {pct(c.score)} · {t(`risk_${c.risk}`)}
            </td>
          </tr>
          <tr>
            <th>{t("colDatasets")}</th>
            <td>{c.datasets.join(", ") || "—"}</td>
          </tr>
          <tr>
            <th>{t("colTopics")}</th>
            <td>{c.topics.join(", ") || "—"}</td>
          </tr>
          {c.screeningRunId && (
            <tr>
              <th>{t("viewOriginalScreening")}</th>
              <td className="mono">{c.screeningRunId}</td>
            </tr>
          )}
        </tbody>
      </table>

      <h2>{t("caseFileStatusHistory")}</h2>
      {statusHistory.length === 0 ? (
        <p>—</p>
      ) : (
        <table>
          <tbody>
            {statusHistory.map((e, i) => (
              <tr key={i}>
                <td>{formatDateTime(e.ts, lang)}</td>
                <td>{e.actor}</td>
                <td>
                  {e.fromStatus ? `${t(`status_${e.fromStatus as CaseStatus}`)} → ` : ""}
                  {t(`status_${e.toStatus as CaseStatus}`)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>{t("notes")}</h2>
      {notes.length === 0 ? (
        <p>{t("noNotes")}</p>
      ) : (
        <table>
          <tbody>
            {notes.map((e, i) => (
              <tr key={i}>
                <td>{formatDateTime(e.ts, lang)}</td>
                <td>{e.actor}</td>
                <td>{e.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** Case ownership control (#297). A manager sees the current owner plus an
 *  assign-to-any-analyst input with an **autocomplete of eligible assignees**
 *  (`<datalist>` — free-typing still works, so a username not in the roster, or
 *  a roster the gateway couldn't enumerate, is no dead end) and an optional
 *  **handoff note** that rides along to the new owner's decision log. An analyst
 *  sees a Claim button when the case is unassigned or already theirs, and a
 *  permission note when it is owned by someone else (only a manager can reassign
 *  another analyst's case — the gateway enforces this, the UI mirrors it). */
function CaseOwnershipControl({
  selected,
  me,
  manager,
  assignTo,
  setAssignTo,
  assignNote,
  setAssignNote,
  assignees,
  onAssign,
}: {
  selected: CaseRecord;
  me: string;
  manager: boolean;
  assignTo: string;
  setAssignTo: (v: string) => void;
  assignNote: string;
  setAssignNote: (v: string) => void;
  assignees: CaseAssignee[];
  onAssign: (assignee: string, note?: string) => void;
}) {
  const { t } = useTranslation();
  const owner = selected.assignee || "";
  const ownedByOther = Boolean(owner) && owner !== me;
  const listId = "case-assignee-options";

  return (
    <div className="row wrap" style={{ gap: 8, alignItems: "flex-start" }}>
      <span>{owner || t("groupUnassigned")}</span>
      {manager ? (
        <span style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span className="row" style={{ gap: 6, alignItems: "center" }}>
            <input
              className={fieldClass}
              style={{ width: 180 }}
              list={assignees.length > 0 ? listId : undefined}
              placeholder={t("caseAssignPlaceholder")}
              value={assignTo}
              aria-label={t("caseAssignTo")}
              autoComplete="off"
              onChange={(e) => setAssignTo(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && assignTo.trim()) onAssign(assignTo, assignNote);
              }}
            />
            {assignees.length > 0 && (
              <datalist id={listId}>
                {assignees.map((a) => (
                  <option key={a.username} value={a.username}>
                    {a.displayName !== a.username ? a.displayName : ""}
                  </option>
                ))}
              </datalist>
            )}
            <Button variant="secondary" disabled={!assignTo.trim()} onClick={() => onAssign(assignTo, assignNote)}>
              {t("caseAssign")}
            </Button>
          </span>
          {assignTo.trim() && (
            <textarea
              className={fieldClass}
              style={{ width: "100%", minWidth: 240, minHeight: 52, resize: "vertical" }}
              placeholder={t("caseAssignNotePlaceholder")}
              aria-label={t("caseAssignNoteLabel")}
              value={assignNote}
              onChange={(e) => setAssignNote(e.target.value)}
            />
          )}
        </span>
      ) : ownedByOther ? (
        <span className="muted" style={{ fontSize: 12 }}>
          {t("caseReassignManagerOnly")}
        </span>
      ) : (
        <Button variant="secondary" onClick={() => onAssign(me)}>
          {t("caseClaim")}
        </Button>
      )}
    </div>
  );
}
