import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  listAlerts,
  listCustomers,
  listTransactions,
  type TransactionListParams,
} from "../api";
import { DataState } from "../components/DataState";
import { FilterBar, type ActiveFilter } from "../components/FilterBar";
import { FilterToolbar } from "../components/FilterToolbar";
import { SavedViews } from "../components/SavedViews";
import { IconActivity, IconAlert } from "../components/icons";
import {
  AgeBadge,
  Button,
  Card,
  Drawer,
  EmptyState,
  Field,
  GroupHeader,
  SectionHeader,
  Segmented,
  SortableTh,
  TableScroll,
  fieldClass,
} from "../components/ui";
import { formatDateTime } from "../lib/format";
import { groupRows } from "../lib/group";
import { groupCollapseKey, initialGroupBy, persistGroupBy, readCollapsedGroupKeys, writeCollapsedGroupKeys } from "../lib/groupState";
import { clearJump, jumpTo, peekJump } from "../lib/jump";
import { lineageOf } from "../lib/lineage";
import { setLeafLabel } from "../lib/trail";
import { hashParam, setHashParams } from "../lib/route";
import { clickableRowProps } from "../lib/rowProps";
import { nextSort, sortRows, type SortDir, type SortState } from "../lib/sort";
import { useRouter } from "../router";
import {
  TXN_CHANNELS,
  TXN_DIRECTIONS,
  type AlertRecord,
  type CustomerRecord,
  type TransactionRecord,
} from "../types";

const SEVERITY_PILL: Record<string, string> = {
  critical: "red",
  high: "amber",
  medium: "blue",
  low: "gray",
};

const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };

// Interdiction-alert state on a payment (issue #295): held = a counterparty-
// sanctions alert under hold (urgent red); flagged = open interdiction alert
// (amber); released = adjudicated false positive (settled gray). This is alert
// adjudication state, NOT a settlement stop (no core-banking feed in this slice).
const INTERDICTION_PILL: Record<string, string> = {
  held: "red",
  flagged: "amber",
  released: "gray",
};

type SortKey =
  | "ref"
  | "customer"
  | "when"
  | "amount"
  | "direction"
  | "channel"
  | "counterparty"
  | "country"
  | "alerts";
type GroupMode = "none" | "customer" | "country" | "channel" | "day";

const GROUP_OPTIONS: GroupMode[] = ["none", "customer", "country", "channel", "day"];

const SORT_DEFAULT: Record<SortKey, SortDir> = {
  ref: "asc",
  customer: "asc",
  when: "desc",
  amount: "desc",
  direction: "asc",
  channel: "asc",
  counterparty: "asc",
  country: "asc",
  alerts: "desc",
};

function startOfDayMs(value: string): number | undefined {
  const ms = value ? new Date(`${value}T00:00:00`).getTime() : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

function endOfDayMs(value: string): number | undefined {
  const ms = value ? new Date(`${value}T23:59:59.999`).getTime() : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

function stop(e: MouseEvent) {
  e.stopPropagation();
}

function worstSeverity(alerts: AlertRecord[]): string | undefined {
  return [...alerts].sort(
    (a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0),
  )[0]?.severity;
}

export function Transactions() {
  const { t, i18n } = useTranslation();
  const { navigate } = useRouter();

  // Seed filters from the URL hash (shareable/bookmarkable, survives refresh).
  // A customer-profile-hub hand-off wins over the hash for the customer field.
  // hashParam reads are pure, so these initializers are StrictMode-safe.
  const [customer, setCustomer] = useState(() => peekJump("transactionsCustomer")?.id ?? hashParam("customer"));
  const [from, setFrom] = useState(() => hashParam("from"));
  const [to, setTo] = useState(() => hashParam("to"));
  const [direction, setDirection] = useState<string>(() => hashParam("direction") || "all");
  const [channel, setChannel] = useState<string>(() => hashParam("channel") || "all");
  const [minAmount, setMinAmount] = useState(() => hashParam("minAmount"));
  const [country, setCountry] = useState(() => hashParam("country"));
  const [flaggedOnly, setFlaggedOnly] = useState(() => hashParam("flagged") === "1");

  const [rows, setRows] = useState<TransactionRecord[]>([]);
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);
  const [selected, setSelected] = useState<TransactionRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sort, setSort] = useState<SortState<SortKey> | null>(null);
  const [groupBy, setGroupBy] = useState<GroupMode>(() => initialGroupBy("transactions", GROUP_OPTIONS, "none"));
  const [collapsedGroups, setCollapsedGroups] = useState(() => readCollapsedGroupKeys("transactions"));

  // A global-search jump marks one row (peek + clear-on-mount: StrictMode-safe).
  const [jumpSelect] = useState(() => peekJump("transactions")?.id ?? null);
  useEffect(() => {
    clearJump("transactions");
    clearJump("transactionsCustomer");
  }, []);

  // Customer id -> record, so the table shows names (clickable) instead of raw
  // ids. Optional context; cells fall back to the short id when unavailable.
  const [custById, setCustById] = useState<Record<string, CustomerRecord>>({});
  useEffect(() => {
    (async () => {
      try {
        const cs = await listCustomers();
        setCustById(Object.fromEntries(cs.map((c) => [c.id, c])));
      } catch {
        setCustById({});
      }
    })();
  }, []);

  function resolveCustomerFilter(raw: string): string | undefined {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (custById[trimmed]) return trimmed;
    const needle = trimmed.toLowerCase();
    const match = Object.values(custById).find(
      (c) => c.ref.toLowerCase() === needle || c.name.toLowerCase().includes(needle),
    );
    return match?.id ?? trimmed;
  }

  const alertById = useMemo(
    () => Object.fromEntries(alerts.map((a) => [a.id, a])) as Record<string, AlertRecord>,
    [alerts],
  );

  // Data-derived ownership lineage for the open transaction (#215): customer ›
  // transaction, from the txn's customer link + the resolved customer record.
  const lineage = useMemo(() => {
    if (!selected) return [];
    const cust = selected.customerId ? custById[selected.customerId] : undefined;
    return lineageOf(
      { route: "transactions", id: selected.id },
      { transactions: [selected], customers: cust ? [cust] : [] },
    );
  }, [selected, custById]);

  function relatedAlerts(txn: TransactionRecord): AlertRecord[] {
    return (txn.alertIds ?? []).map((id) => alertById[id]).filter(Boolean);
  }

  function buildFilters(): TransactionListParams {
    const amount = Number(minAmount);
    const params: TransactionListParams = {
      customerId: resolveCustomerFilter(customer),
      dateFrom: startOfDayMs(from),
      dateTo: endOfDayMs(to),
      direction: direction === "all" ? undefined : direction,
      channel: channel === "all" ? undefined : channel,
      minAmount: minAmount.trim() && Number.isFinite(amount) ? amount : undefined,
      country: country.trim() ? country.trim().toUpperCase() : undefined,
    };
    return Object.fromEntries(
      Object.entries(params).filter(([, value]) => value !== undefined && value !== ""),
    ) as TransactionListParams;
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    // Mirror the applied filter set into the URL hash (shareable, survives
    // refresh). Idempotent; leaves params other code owns (e.g. `group`) alone.
    setHashParams({
      customer: customer.trim(),
      from,
      to,
      direction: direction === "all" ? null : direction,
      channel: channel === "all" ? null : channel,
      minAmount: minAmount.trim(),
      country: country.trim(),
      flagged: flaggedOnly ? "1" : null,
    });
    try {
      const [txns, monitoringAlerts] = await Promise.all([
        listTransactions(buildFilters()),
        listAlerts({ status: "all", source: "monitoring" }).catch(() => []),
      ]);
      setRows(txns);
      setAlerts(monitoringAlerts);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load transactions");
    } finally {
      setLoading(false);
    }
  }, [customer, from, to, direction, channel, minAmount, country, flaggedOnly, custById]);

  useEffect(() => {
    void load();
    // initial load only; filters are submit-driven
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Clearing a filter chip resets that field and re-runs the query. Reload via
  // a nonce-effect (not an inline load() call) so the refetch sees the freshly
  // committed state, not the stale closure from the same tick.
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
  const triggerReload = () => setReloadNonce((n) => n + 1);

  const visible = useMemo(() => {
    const accessors: Record<SortKey, (x: TransactionRecord) => string | number | null> = {
      ref: (x) => x.ref,
      customer: (x) => (x.customerId ? (custById[x.customerId]?.name ?? x.customerId) : null),
      when: (x) => x.ts,
      amount: (x) => x.amount,
      direction: (x) => x.direction,
      channel: (x) => x.channel,
      counterparty: (x) => x.counterpartyName,
      country: (x) => x.counterpartyCountry,
      alerts: (x) => x.alertIds?.length ?? 0,
    };
    const filtered = flaggedOnly ? rows.filter((x) => (x.alertIds?.length ?? 0) > 0) : rows;
    return sortRows(filtered, sort, accessors);
  }, [rows, sort, custById, flaggedOnly]);

  const grouped = useMemo(() => {
    if (groupBy === "none") return [];
    const dimension = transactionGroupDimension(groupBy, t);
    return groupRows(visible, (x) => transactionGroupKey(x, groupBy), {
      labelFn: (key) => `${dimension} · ${transactionGroupLabel(key, groupBy, custById, t)}`,
      amountFn: (x) => x.amount,
      currencyFn: (x) => x.currency,
      timestampFn: (x) => x.ts,
      flaggedFn: (x) => (x.alertIds?.length ?? 0) > 0,
    });
  }, [visible, groupBy, custById, t]);

  useEffect(() => {
    if (!jumpSelect) return;
    const target = rows.find((row) => row.id === jumpSelect || row.ref === jumpSelect);
    if (target) setSelected(target);
  }, [jumpSelect, rows]);

  function changeGroupBy(next: GroupMode) {
    setGroupBy(next);
    persistGroupBy("transactions", next);
  }

  function toggleGroup(key: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeCollapsedGroupKeys("transactions", next);
      return next;
    });
  }

  function openAlert(alertId: string) {
    jumpTo(navigate, "alerts", alertId);
  }

  function openCustomer(customerId: string) {
    jumpTo(navigate, "customers", customerId);
  }

  function openCase(caseId: string) {
    jumpTo(navigate, "cases", caseId);
  }

  function renderRow(x: TransactionRecord) {
    const txnAlerts = relatedAlerts(x);
    const alertLabel = txnAlerts.map((a) => a.ref).join(", ");
    const multipleAlerts = txnAlerts.length > 1;
    const alertButtonLabel = multipleAlerts
      ? `${t("txnFlagged")} (${txnAlerts.length})`
      : t("txnFlagged");
    const alertSeverity = worstSeverity(txnAlerts);
    const alertTone = alertSeverity ? SEVERITY_PILL[alertSeverity] : undefined;
    const jumped = x.id === jumpSelect || x.ref === jumpSelect;
    // Flagged rows lead with an urgency accent driven by the worst linked
    // alert severity (issue #101); the search-jump highlight stacks on top.
    const urgency =
      alertSeverity === "critical"
        ? "row-urgent-critical"
        : alertSeverity === "high"
          ? "row-urgent-high"
          : "";
    return (
      <tr
        key={x.id}
        aria-current={jumped ? "true" : undefined}
        {...clickableRowProps(() => { setLeafLabel(x.ref, x.id); setSelected(x); }, {
          className: [jumped ? "row-jumped" : "", urgency].filter(Boolean).join(" ") || undefined,
        })}
      >
        <td className="miniid">{x.ref}</td>
        <td>
          {x.customerId ? (
            custById[x.customerId] ? (
              <button
                type="button"
                className="lnk"
                style={{ fontWeight: 500 }}
                title={`${custById[x.customerId].ref} - ${t("viewCustomer")}`}
                onClick={(e) => {
                  stop(e);
                  openCustomer(x.customerId!);
                }}
              >
                {custById[x.customerId].name}
              </button>
            ) : (
              <span className="sub mono">{x.customerId.slice(0, 8)}</span>
            )
          ) : (
            <span className="sub">-</span>
          )}
        </td>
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
        <td className="sub">{t(`txnChannel_${x.channel}` as const, x.channel)}</td>
        <td className="sub">{x.counterpartyName || "-"}</td>
        <td className="sub">{x.counterpartyCountry?.toUpperCase() || "-"}</td>
        <td>
          <span className="row wrap" style={{ gap: 6, alignItems: "center" }}>
            {txnAlerts.length > 0 ? (
              <button
                type="button"
                className={`pill ${alertTone ?? "amber"}`}
                aria-label={`${alertButtonLabel} ${alertLabel}`}
                title={alertLabel}
                onClick={(e) => {
                  stop(e);
                  if (multipleAlerts) setSelected(x);
                  else openAlert(txnAlerts[0].id);
                }}
              >
                <IconAlert className="h-3 w-3" />
                {alertButtonLabel}
              </button>
            ) : (
              <span className="mono muted">0</span>
            )}
            <InterdictionPill status={x.interdictionStatus} />
          </span>
        </td>
      </tr>
    );
  }

  const empty = rows.length === 0;

  // Active-filter chips reflect the applied filter set; clearing one resets the
  // field and re-runs the query (flaggedOnly applies client-side, no refetch).
  function customerChipLabel(): string {
    const raw = customer.trim();
    const id = resolveCustomerFilter(raw);
    return id && custById[id] ? custById[id].name : raw;
  }
  const activeFilters: ActiveFilter[] = [];
  if (customer.trim())
    activeFilters.push({
      key: "customer",
      label: t("txnCustomerFilter") + ": " + customerChipLabel(),
      onClear: () => {
        setCustomer("");
        triggerReload();
      },
    });
  if (from)
    activeFilters.push({ key: "from", label: t("filterChipFrom", { value: from }), onClear: () => { setFrom(""); triggerReload(); } });
  if (to)
    activeFilters.push({ key: "to", label: t("filterChipTo", { value: to }), onClear: () => { setTo(""); triggerReload(); } });
  if (direction !== "all")
    activeFilters.push({
      key: "direction",
      label: t("filterChipDirection", { value: t(`txnDir_${direction}` as const, direction) }),
      onClear: () => { setDirection("all"); triggerReload(); },
    });
  if (channel !== "all")
    activeFilters.push({
      key: "channel",
      label: t("filterChipChannel", { value: t(`txnChannel_${channel}` as const, channel) }),
      onClear: () => { setChannel("all"); triggerReload(); },
    });
  if (minAmount.trim())
    activeFilters.push({
      key: "minAmount",
      label: t("filterChipMinAmount", { value: minAmount.trim() }),
      onClear: () => { setMinAmount(""); triggerReload(); },
    });
  if (country.trim())
    activeFilters.push({
      key: "country",
      label: t("filterChipCountry", { value: country.trim().toUpperCase() }),
      onClear: () => { setCountry(""); triggerReload(); },
    });
  if (flaggedOnly)
    activeFilters.push({
      key: "flagged",
      label: t("filterChipFlagged"),
      onClear: () => { setFlaggedOnly(false); triggerReload(); },
    });

  function clearAllFilters() {
    setCustomer("");
    setFrom("");
    setTo("");
    setDirection("all");
    setChannel("all");
    setMinAmount("");
    setCountry("");
    setFlaggedOnly(false);
    triggerReload();
  }

  // Saved views (issue #103): the current filterset, and how to restore one.
  const viewParams = {
    customer: customer.trim(),
    from,
    to,
    direction: direction === "all" ? "" : direction,
    channel: channel === "all" ? "" : channel,
    minAmount: minAmount.trim(),
    country: country.trim(),
    flagged: flaggedOnly ? "1" : "",
  };
  function applyView(params: Record<string, string>) {
    setCustomer(params.customer ?? "");
    setFrom(params.from ?? "");
    setTo(params.to ?? "");
    setDirection(params.direction || "all");
    setChannel(params.channel || "all");
    setMinAmount(params.minAmount ?? "");
    setCountry(params.country ?? "");
    setFlaggedOnly(params.flagged === "1");
    triggerReload();
  }

  return (
    <div className="fill-host">
      <SectionHeader title={t("txnTitle")} subtitle={t("txnSubtitle")} lineage={lineage} />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void load();
        }}
      >
        <FilterToolbar
          className="sticky"
          filters={
            <>
              <Field label={t("txnCustomerFilter")}>
                <input
                  className={fieldClass}
                  style={{ width: 230 }}
                  value={customer}
                  onChange={(e) => setCustomer(e.target.value)}
                  placeholder={t("txnCustomerFilter")}
                  aria-label={t("txnCustomerFilter")}
                />
              </Field>
              <div className="field">
                <span className="lbl">{t("txnFilterDirection")}</span>
                <Segmented
                  value={direction}
                  onChange={setDirection}
                  ariaLabel={t("txnFilterDirection")}
                  options={[
                    { value: "all", label: t("all") },
                    ...TXN_DIRECTIONS.map((d) => ({ value: d, label: t(`txnDir_${d}` as const) })),
                  ]}
                />
              </div>
              <label className="checkrow">
                <input
                  type="checkbox"
                  checked={flaggedOnly}
                  onChange={(e) => setFlaggedOnly(e.target.checked)}
                />
                <span>{t("txnFlaggedOnly")}</span>
              </label>
              <Button variant="secondary" type="submit">
                {t("filter")}
              </Button>
            </>
          }
          moreFilters={
            <>
              <Field label={t("txnFilterFrom")}>
                <input
                  className={fieldClass}
                  type="date"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                  aria-label={t("txnFilterFrom")}
                />
              </Field>
              <Field label={t("txnFilterTo")}>
                <input
                  className={fieldClass}
                  type="date"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  aria-label={t("txnFilterTo")}
                />
              </Field>
              <div className="field">
                <span className="lbl">{t("txnFilterChannel")}</span>
                <Segmented
                  value={channel}
                  onChange={setChannel}
                  ariaLabel={t("txnFilterChannel")}
                  options={[
                    { value: "all", label: t("all") },
                    ...TXN_CHANNELS.map((c) => ({ value: c, label: t(`txnChannel_${c}` as const) })),
                  ]}
                />
              </div>
              <Field label={t("txnMinAmount")}>
                <input
                  className={fieldClass}
                  style={{ width: 120 }}
                  inputMode="decimal"
                  value={minAmount}
                  onChange={(e) => setMinAmount(e.target.value)}
                  aria-label={t("txnMinAmount")}
                />
              </Field>
              <Field label={t("txnCountryFilter")}>
                <input
                  className={fieldClass}
                  style={{ width: 120 }}
                  value={country}
                  onChange={(e) => setCountry(e.target.value)}
                  placeholder="IR"
                  aria-label={t("txnCountryFilter")}
                />
              </Field>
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
                  { value: "country", label: t("txnColCountry") },
                  { value: "channel", label: t("txnColChannel") },
                  { value: "day", label: t("groupDay") },
                ]}
              />
              <SavedViews
                page="transactions"
                current={viewParams}
                canSave={activeFilters.length > 0}
                onApply={applyView}
              />
            </>
          }
        />
      </form>

      <FilterBar filters={activeFilters} onClearAll={clearAllFilters} />

      <Card className="fill-shell">
        <DataState loading={loading} error={error} onRetry={load} empty={empty}>
          {empty ? (
            <div className="card-b">
              <EmptyState icon={<IconActivity className="h-8 w-8" />} message={t("txnNoTxns")} />
            </div>
          ) : visible.length === 0 ? (
            <div className="card-b">
              <EmptyState icon={<IconAlert className="h-8 w-8" />} message={t("txnNoFilteredTxns")} />
            </div>
          ) : (
            <TableScroll>
              <table className="tbl">
              <thead>
                <tr>
                  {(
                    [
                      ["ref", t("txnColRef")],
                      ["customer", t("txnColCustomer")],
                      ["when", t("txnColWhen")],
                      ["amount", t("txnColAmount")],
                      ["direction", t("txnColDirection")],
                      ["channel", t("txnColChannel")],
                      ["counterparty", t("txnColCounterparty")],
                      ["country", t("txnColCountry")],
                      ["alerts", t("txnColAlerts")],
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
                  ? visible.map(renderRow)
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
                                flaggedText={t("groupFlagged", { count: g.aggregate.flaggedCount ?? 0 })}
                              />
                            </td>
                          </tr>
                          {expanded && g.rows.map(renderRow)}
                        </Fragment>
                      );
                    })}
              </tbody>
              </table>
            </TableScroll>
          )}
        </DataState>
      </Card>

      {selected && (
        <TransactionDrawer
          txn={selected}
          alerts={relatedAlerts(selected)}
          customer={selected.customerId ? custById[selected.customerId] : undefined}
          locale={i18n.language}
          onClose={() => setSelected(null)}
          onAlert={openAlert}
          onCustomer={openCustomer}
          onCase={openCase}
        />
      )}
    </div>
  );
}

function TransactionDrawer({
  txn,
  alerts,
  customer,
  locale,
  onClose,
  onAlert,
  onCustomer,
  onCase,
}: {
  txn: TransactionRecord;
  alerts: AlertRecord[];
  customer?: CustomerRecord;
  locale: string;
  onClose: () => void;
  onAlert: (id: string) => void;
  onCustomer: (id: string) => void;
  onCase: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <Drawer
      title={txn.ref}
      kicker={t("txnDetailTitle")}
      subtitle={
        <span>
          <AgeBadge ts={txn.ts} /> · {formatDateTime(txn.ts, locale)}
        </span>
      }
      onClose={onClose}
      ariaLabel={txn.ref}
    >
      <dl className="kv-list">
        <dt>{t("txnColCustomer")}</dt>
        <dd>
          {txn.customerId ? (
            <button type="button" className="lnk" onClick={() => onCustomer(txn.customerId!)}>
              {customer?.name ?? txn.customerId.slice(0, 8)}
            </button>
          ) : (
            "-"
          )}
        </dd>
        <dt>{t("txnColAmount")}</dt>
        <dd className="mono">
          {txn.amount.toLocaleString()} {txn.currency}
        </dd>
        <dt>{t("txnColDirection")}</dt>
        <dd>{t(`txnDir_${txn.direction}` as const, txn.direction)}</dd>
        <dt>{t("txnColChannel")}</dt>
        <dd>{t(`txnChannel_${txn.channel}` as const, txn.channel)}</dd>
        <dt>{t("txnColCounterparty")}</dt>
        <dd>{txn.counterpartyName || "-"}</dd>
        <dt>{t("txnColCountry")}</dt>
        <dd>{txn.counterpartyCountry?.toUpperCase() || "-"}</dd>
        {txn.interdictionStatus && (
          <>
            <dt>{t("txnColInterdiction")}</dt>
            <dd>
              <InterdictionPill status={txn.interdictionStatus} />
            </dd>
          </>
        )}
        <dt>{t("txnDescription")}</dt>
        <dd>{txn.description || "-"}</dd>
        <dt>{t("txnBatchId")}</dt>
        <dd className="mono">{txn.ingestBatchId || "-"}</dd>
        <dt>{t("txnIngestedAt")}</dt>
        <dd>{formatDateTime(txn.ingestedTs, locale)}</dd>
        <dt>{t("txnRelatedAlerts")}</dt>
        <dd>
          {alerts.length > 0 ? (
            <span className="row wrap" style={{ gap: 6 }}>
              {alerts.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className={`pill ${SEVERITY_PILL[a.severity] ?? "amber"}`}
                  onClick={() => onAlert(a.id)}
                >
                  {a.ref}
                </button>
              ))}
            </span>
          ) : (
            "-"
          )}
        </dd>
        <dt>{t("txnRelatedCase")}</dt>
        <dd>
          {alerts.some((a) => a.caseId) ? (
            <span className="row wrap" style={{ gap: 6 }}>
              {alerts
                .filter((a) => a.caseId)
                .map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    className="pill purple mono"
                    title={t("viewCase")}
                    onClick={() => onCase(a.caseId!)}
                  >
                    CASE {a.caseId!.slice(0, 8)} →
                  </button>
                ))}
            </span>
          ) : (
            "-"
          )}
        </dd>
      </dl>
    </Drawer>
  );
}

/** The interdiction-alert state for a payment (issue #295): held / flagged /
 *  released, or nothing when the payment has no counterparty-sanctions alert.
 *  Reflects the alert adjudication state, not a settlement stop. */
function InterdictionPill({ status }: { status: TransactionRecord["interdictionStatus"] }) {
  const { t } = useTranslation();
  if (!status) return null;
  const titleKey =
    status === "held"
      ? "txnInterdictionHeldTitle"
      : status === "released"
        ? "txnInterdictionReleasedTitle"
        : "txnInterdictionFlaggedTitle";
  return (
    <span
      className={`pill ${INTERDICTION_PILL[status] ?? "gray"}`}
      title={t(titleKey)}
      aria-label={`${t("txnColInterdiction")}: ${t(`txnInterdiction_${status}` as const)}`}
    >
      {t(`txnInterdiction_${status}` as const)}
    </span>
  );
}

function transactionGroupDimension(groupBy: Exclude<GroupMode, "none">, t: ReturnType<typeof useTranslation>["t"]): string {
  if (groupBy === "customer") return t("txnColCustomer");
  if (groupBy === "country") return t("txnColCountry");
  if (groupBy === "channel") return t("txnColChannel");
  return t("groupDay");
}

function transactionGroupKey(x: TransactionRecord, groupBy: Exclude<GroupMode, "none">): string {
  // Customers group by id (names can collide); the label resolves the name.
  if (groupBy === "customer") return x.customerId || "unknown";
  if (groupBy === "country") return x.counterpartyCountry?.toUpperCase() || "unknown";
  if (groupBy === "channel") return x.channel || "unknown";
  return new Date(x.ts).toISOString().slice(0, 10);
}

function transactionGroupLabel(
  key: string,
  groupBy: Exclude<GroupMode, "none">,
  custById: Record<string, CustomerRecord>,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (key === "unknown") {
    if (groupBy === "country") return t("groupNoCountry");
    if (groupBy === "channel") return t("groupNoChannel");
    return t("groupUnknown");
  }
  if (groupBy === "customer") return custById[key]?.name ?? key.slice(0, 8);
  if (groupBy === "channel") return t(`txnChannel_${key}` as const, key);
  return key;
}
