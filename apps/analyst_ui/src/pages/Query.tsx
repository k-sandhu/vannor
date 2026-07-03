import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { runQuery, type QueryRequest, type QueryResultRow } from "../api";
import { DataState } from "../components/DataState";
import { FilterBar, type ActiveFilter } from "../components/FilterBar";
import { SavedViews } from "../components/SavedViews";
import { IconActivity, IconDownload } from "../components/icons";
import {
  Button,
  Card,
  EmptyState,
  Field,
  SectionHeader,
  Segmented,
  TableScroll,
  fieldClass,
} from "../components/ui";
import { download, toCSV } from "../lib/csv";
import { jumpTo } from "../lib/jump";
import { hashParam, setHashParams } from "../lib/route";
import { useRouter } from "../router";
import { TXN_CHANNELS, TXN_DIRECTIONS } from "../types";

const PAGE = "query";
const PAGE_SIZE = 50;

const AMOUNT_OPS = ["", "gte", "lte", "eq", "between"] as const;
type AmountOp = (typeof AMOUNT_OPS)[number];
const RISK_BANDS = ["high", "medium", "low", "unscored"] as const;
const CUSTOMER_STATUSES = ["pending", "active", "rejected", "inactive"] as const;

/** The page's editable predicate state — all strings (URL/form friendly); the
 *  numbers/sets are parsed when the request is built. */
interface QueryForm {
  amountOp: AmountOp;
  amount: string;
  amountMax: string;
  currency: string;
  direction: string; // "all" | credit | debit
  channel: string; // "all" | cash | ...
  countries: string; // comma-separated ISO codes
  from: string; // yyyy-mm-dd
  to: string; // yyyy-mm-dd
  risk: string[]; // multi-select bands
  nationalities: string; // comma-separated ISO codes
  customerStatus: string; // "all" | pending | ...
  pep: boolean; // PEP-flagged customers only (distinct from the risk band)
  sanctions: boolean; // sanctions-flagged customers only
}

const EMPTY_FORM: QueryForm = {
  amountOp: "",
  amount: "",
  amountMax: "",
  currency: "",
  direction: "all",
  channel: "all",
  countries: "",
  from: "",
  to: "",
  risk: [],
  nationalities: "",
  customerStatus: "all",
  pep: false,
  sanctions: false,
};

const RISK_PILL: Record<string, string> = { high: "red", medium: "amber", low: "green" };

function startOfDayMs(value: string): number | undefined {
  const ms = value ? new Date(`${value}T00:00:00`).getTime() : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}
function endOfDayMs(value: string): number | undefined {
  const ms = value ? new Date(`${value}T23:59:59.999`).getTime() : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/** Split a comma/space-separated code list into upper-cased ISO codes. */
function parseCodes(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
}

/** Read the form out of the URL hash so a query is shareable + survives refresh.
 *  hashParam reads are pure → StrictMode-safe as a lazy initializer. */
function formFromHash(): QueryForm {
  const op = hashParam("amountOp") as AmountOp;
  const risk = hashParam("risk");
  return {
    amountOp: (AMOUNT_OPS as readonly string[]).includes(op) ? op : "",
    amount: hashParam("amount"),
    amountMax: hashParam("amountMax"),
    currency: hashParam("currency"),
    direction: hashParam("direction") || "all",
    channel: hashParam("channel") || "all",
    countries: hashParam("countries"),
    from: hashParam("from"),
    to: hashParam("to"),
    risk: risk ? risk.split(",").filter(Boolean) : [],
    nationalities: hashParam("nationalities"),
    customerStatus: hashParam("customerStatus") || "all",
    pep: hashParam("pep") === "1",
    sanctions: hashParam("sanctions") === "1",
  };
}

/** The URL-encodable view of a form (for the hash + saved views). */
function formToParams(f: QueryForm): Record<string, string> {
  return {
    amountOp: f.amountOp,
    amount: f.amount.trim(),
    amountMax: f.amountMax.trim(),
    currency: f.currency.trim(),
    direction: f.direction === "all" ? "" : f.direction,
    channel: f.channel === "all" ? "" : f.channel,
    countries: f.countries.trim(),
    from: f.from,
    to: f.to,
    risk: f.risk.join(","),
    nationalities: f.nationalities.trim(),
    customerStatus: f.customerStatus === "all" ? "" : f.customerStatus,
    pep: f.pep ? "1" : "",
    sanctions: f.sanctions ? "1" : "",
  };
}

function formFromParams(p: Record<string, string>): QueryForm {
  const op = (p.amountOp ?? "") as AmountOp;
  return {
    amountOp: (AMOUNT_OPS as readonly string[]).includes(op) ? op : "",
    amount: p.amount ?? "",
    amountMax: p.amountMax ?? "",
    currency: p.currency ?? "",
    direction: p.direction || "all",
    channel: p.channel || "all",
    countries: p.countries ?? "",
    from: p.from ?? "",
    to: p.to ?? "",
    risk: p.risk ? p.risk.split(",").filter(Boolean) : [],
    nationalities: p.nationalities ?? "",
    customerStatus: p.customerStatus || "all",
    pep: p.pep === "1",
    sanctions: p.sanctions === "1",
  };
}

/** Build the gateway request from the form, applying paging. Returns null when
 *  the amount predicate is internally inconsistent (between with min > max). */
function buildRequest(f: QueryForm, offset: number): QueryRequest | null {
  const req: QueryRequest = { limit: PAGE_SIZE, offset };
  const amount = Number(f.amount);
  const amountMax = Number(f.amountMax);
  if (f.amountOp && f.amount.trim() && Number.isFinite(amount)) {
    req.amountOp = f.amountOp as NonNullable<QueryRequest["amountOp"]>;
    req.amount = amount;
    if (f.amountOp === "between") {
      if (!f.amountMax.trim() || !Number.isFinite(amountMax) || amountMax < amount) return null;
      req.amountMax = amountMax;
    }
  }
  if (f.currency.trim()) req.currency = f.currency.trim();
  if (f.direction !== "all") req.direction = f.direction as QueryRequest["direction"];
  if (f.channel !== "all") req.channel = f.channel as QueryRequest["channel"];
  const countries = parseCodes(f.countries);
  if (countries.length) req.counterpartyCountries = countries;
  const from = startOfDayMs(f.from);
  if (from !== undefined) req.dateFrom = from;
  const to = endOfDayMs(f.to);
  if (to !== undefined) req.dateTo = to;
  if (f.risk.length) req.customerRisk = f.risk;
  const nats = parseCodes(f.nationalities);
  if (nats.length) req.customerNationalities = nats;
  if (f.customerStatus !== "all")
    req.customerStatus = f.customerStatus as QueryRequest["customerStatus"];
  if (f.pep) req.customerPep = true;
  if (f.sanctions) req.customerSanctions = true;
  return req;
}

export function Query() {
  const { t, i18n } = useTranslation();
  const { navigate } = useRouter();

  const [form, setForm] = useState<QueryForm>(() => formFromHash());
  const [rows, setRows] = useState<QueryResultRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Has a query been run yet? (Distinguishes "no results" from "not run".)
  const [ran, setRan] = useState(false);
  const [copied, setCopied] = useState(false);

  function set<K extends keyof QueryForm>(key: K, value: QueryForm[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function toggleRisk(band: string) {
    setForm((f) => ({
      ...f,
      risk: f.risk.includes(band) ? f.risk.filter((b) => b !== band) : [...f.risk, band],
    }));
  }

  const params = useMemo(() => formToParams(form), [form]);
  const hasCriteria = useMemo(
    () => Object.values(params).some((v) => v !== ""),
    [params],
  );

  const betweenInvalid =
    form.amountOp === "between" &&
    form.amount.trim() !== "" &&
    form.amountMax.trim() !== "" &&
    Number(form.amountMax) < Number(form.amount);

  // Run a query at the given offset; mirror the predicate into the URL hash so
  // the cut is shareable and survives refresh.
  const run = useCallback(
    async (atOffset: number) => {
      const req = buildRequest(form, atOffset);
      if (req === null) {
        setError(t("queryAmountBetweenInvalid"));
        return;
      }
      setLoading(true);
      setError(null);
      setHashParams(formToParams(form));
      try {
        const res = await runQuery(req);
        setRows(res.rows);
        setTotal(res.total);
        setOffset(res.offset);
        setRan(true);
      } catch (e) {
        setError(e instanceof Error ? e.message : t("queryError"));
      } finally {
        setLoading(false);
      }
    },
    [form, t],
  );

  // Auto-run on mount when the URL already carries a predicate (a shared link)
  // so opening a shared query lands on its results, not a blank form.
  const mounted = useRef(false);
  useEffect(() => {
    if (mounted.current) return;
    mounted.current = true;
    if (hasCriteria) void run(0);
    // run once on mount; the shared link's params are already in `form`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function reset() {
    setForm(EMPTY_FORM);
    setHashParams(formToParams(EMPTY_FORM));
    setRows([]);
    setTotal(0);
    setOffset(0);
    setRan(false);
    setError(null);
  }

  function applyView(p: Record<string, string>) {
    const next = formFromParams(p);
    setForm(next);
    setHashParams(formToParams(next));
    // Run the restored view immediately so a saved view lands on its results.
    void runForm(next, 0);
  }

  // Like run(), but against an explicit form (used by applyView so it doesn't
  // race the form state update).
  const runForm = useCallback(
    async (f: QueryForm, atOffset: number) => {
      const req = buildRequest(f, atOffset);
      if (req === null) {
        setError(t("queryAmountBetweenInvalid"));
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await runQuery(req);
        setRows(res.rows);
        setTotal(res.total);
        setOffset(res.offset);
        setRan(true);
      } catch (e) {
        setError(e instanceof Error ? e.message : t("queryError"));
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable (insecure context) — non-fatal for an ergonomics action.
    }
  }

  function exportCsv() {
    // Flatten each row to a plain record (toCSV wants Record<string, unknown>);
    // timestamp becomes an ISO date for a stable, spreadsheet-friendly value.
    const flat = rows.map((r) => ({
      ref: r.ref,
      posted: new Date(r.ts).toISOString(),
      amount: r.amount,
      currency: r.currency,
      direction: r.direction,
      channel: r.channel,
      counterparty: r.counterpartyName ?? "",
      country: r.counterpartyCountry ?? "",
      customerRef: r.customerRef,
      customerName: r.customerName,
      customerRisk: r.customerRisk,
      customerNationality: r.customerNationality ?? "",
      customerStatus: r.customerStatus,
    }));
    const csv = toCSV(flat, [
      { key: "ref", header: t("queryColRef") },
      { key: "posted", header: t("queryColWhen") },
      { key: "amount", header: t("queryColAmount") },
      { key: "currency", header: t("queryCurrency") },
      { key: "direction", header: t("queryColDirection") },
      { key: "channel", header: t("queryColChannel") },
      { key: "counterparty", header: t("queryColCounterparty") },
      { key: "country", header: t("queryColCountry") },
      { key: "customerRef", header: t("queryColCustomer") },
      { key: "customerName", header: t("queryColCustomer") },
      { key: "customerRisk", header: t("queryColCustomerRisk") },
      { key: "customerNationality", header: t("queryColCustomerNationality") },
      { key: "customerStatus", header: t("queryColCustomerStatus") },
    ]);
    download("query-results.csv", csv);
  }

  // Active-filter chips (issue #103). Each clears its field; the user re-runs.
  const activeFilters: ActiveFilter[] = [];
  if (form.amountOp && form.amount.trim())
    activeFilters.push({
      key: "amount",
      label: `${t("queryAmount")}: ${t(`queryAmountOp${cap(form.amountOp)}` as const)} ${form.amount}${
        form.amountOp === "between" ? `–${form.amountMax}` : ""
      }`,
      onClear: () => setForm((f) => ({ ...f, amountOp: "", amount: "", amountMax: "" })),
    });
  if (form.currency.trim())
    activeFilters.push({ key: "currency", label: `${t("queryCurrency")}: ${form.currency.trim().toUpperCase()}`, onClear: () => set("currency", "") });
  if (form.direction !== "all")
    activeFilters.push({ key: "direction", label: `${t("queryDirection")}: ${t(`txnDir_${form.direction}` as const, form.direction)}`, onClear: () => set("direction", "all") });
  if (form.channel !== "all")
    activeFilters.push({ key: "channel", label: `${t("queryChannel")}: ${t(`txnChannel_${form.channel}` as const, form.channel)}`, onClear: () => set("channel", "all") });
  if (form.countries.trim())
    activeFilters.push({ key: "countries", label: `${t("queryCounterpartyCountries")}: ${parseCodes(form.countries).join(", ")}`, onClear: () => set("countries", "") });
  if (form.from)
    activeFilters.push({ key: "from", label: `${t("queryDateFrom")}: ${form.from}`, onClear: () => set("from", "") });
  if (form.to)
    activeFilters.push({ key: "to", label: `${t("queryDateTo")}: ${form.to}`, onClear: () => set("to", "") });
  if (form.risk.length)
    activeFilters.push({ key: "risk", label: `${t("queryCustomerRisk")}: ${form.risk.map((b) => t(`queryRisk${cap(b)}` as const, b)).join(", ")}`, onClear: () => set("risk", []) });
  if (form.nationalities.trim())
    activeFilters.push({ key: "nationalities", label: `${t("queryCustomerNationalities")}: ${parseCodes(form.nationalities).join(", ")}`, onClear: () => set("nationalities", "") });
  if (form.customerStatus !== "all")
    activeFilters.push({ key: "customerStatus", label: `${t("queryCustomerStatus")}: ${t(`queryStatus${cap(form.customerStatus)}` as const, form.customerStatus)}`, onClear: () => set("customerStatus", "all") });
  if (form.pep)
    activeFilters.push({ key: "pep", label: t("queryFlagPep"), onClear: () => set("pep", false) });
  if (form.sanctions)
    activeFilters.push({ key: "sanctions", label: t("queryFlagSanctions"), onClear: () => set("sanctions", false) });

  const page = Math.floor(offset / PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const empty = ran && rows.length === 0;

  return (
    <div className="fill-host">
      <SectionHeader title={t("queryTitle")} subtitle={t("querySubtitle")} />
      <p className="muted" style={{ maxWidth: 720, marginBottom: 12 }}>
        {t("queryIntro")}
      </p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(0);
        }}
      >
        <Card>
          <div className="card-b" style={{ display: "grid", gap: 18 }}>
            {/* --- transaction predicates --- */}
            <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 12 }}>
              <legend className="lbl" style={{ fontWeight: 600 }}>
                {t("querySectionTxn")}
              </legend>
              <div className="filters" style={{ flexWrap: "wrap", gap: 12 }}>
                <div className="field">
                  <span className="lbl">{t("queryAmountOp")}</span>
                  <Segmented
                    value={form.amountOp || "any"}
                    onChange={(v) => set("amountOp", (v === "any" ? "" : v) as AmountOp)}
                    ariaLabel={t("queryAmountOp")}
                    options={[
                      { value: "any", label: t("queryAmountOpAny") },
                      { value: "gte", label: t("queryAmountOpGte") },
                      { value: "lte", label: t("queryAmountOpLte") },
                      { value: "eq", label: t("queryAmountOpEq") },
                      { value: "between", label: t("queryAmountOpBetween") },
                    ]}
                  />
                </div>
                {form.amountOp && (
                  <Field label={t("queryAmountMin")}>
                    <input
                      className={fieldClass}
                      style={{ width: 130 }}
                      inputMode="decimal"
                      value={form.amount}
                      onChange={(e) => set("amount", e.target.value)}
                      aria-label={t("queryAmountMin")}
                    />
                  </Field>
                )}
                {form.amountOp === "between" && (
                  <Field label={t("queryAmountMax")}>
                    <input
                      className={fieldClass}
                      style={{ width: 130 }}
                      inputMode="decimal"
                      value={form.amountMax}
                      onChange={(e) => set("amountMax", e.target.value)}
                      aria-label={t("queryAmountMax")}
                    />
                  </Field>
                )}
                <Field label={t("queryCurrency")}>
                  <input
                    className={fieldClass}
                    style={{ width: 90 }}
                    value={form.currency}
                    onChange={(e) => set("currency", e.target.value)}
                    placeholder={t("queryCurrencyPlaceholder")}
                    aria-label={t("queryCurrency")}
                  />
                </Field>
              </div>
              {betweenInvalid && (
                <p className="note danger" role="alert">
                  {t("queryAmountBetweenInvalid")}
                </p>
              )}
              <div className="filters" style={{ flexWrap: "wrap", gap: 12 }}>
                <div className="field">
                  <span className="lbl">{t("queryDirection")}</span>
                  <Segmented
                    value={form.direction}
                    onChange={(v) => set("direction", v)}
                    ariaLabel={t("queryDirection")}
                    options={[
                      { value: "all", label: t("queryAny") },
                      ...TXN_DIRECTIONS.map((d) => ({ value: d, label: t(`txnDir_${d}` as const) })),
                    ]}
                  />
                </div>
                <div className="field">
                  <span className="lbl">{t("queryChannel")}</span>
                  <Segmented
                    value={form.channel}
                    onChange={(v) => set("channel", v)}
                    ariaLabel={t("queryChannel")}
                    options={[
                      { value: "all", label: t("queryAny") },
                      ...TXN_CHANNELS.map((c) => ({ value: c, label: t(`txnChannel_${c}` as const) })),
                    ]}
                  />
                </div>
              </div>
              <div className="filters" style={{ flexWrap: "wrap", gap: 12 }}>
                <Field label={t("queryCounterpartyCountries")} hint={t("queryCountriesHint")}>
                  <input
                    className={fieldClass}
                    style={{ width: 200 }}
                    value={form.countries}
                    onChange={(e) => set("countries", e.target.value)}
                    placeholder={t("queryCountriesPlaceholder")}
                    aria-label={t("queryCounterpartyCountries")}
                  />
                </Field>
                <Field label={t("queryDateFrom")}>
                  <input
                    className={fieldClass}
                    type="date"
                    value={form.from}
                    onChange={(e) => set("from", e.target.value)}
                    aria-label={t("queryDateFrom")}
                  />
                </Field>
                <Field label={t("queryDateTo")}>
                  <input
                    className={fieldClass}
                    type="date"
                    value={form.to}
                    onChange={(e) => set("to", e.target.value)}
                    aria-label={t("queryDateTo")}
                  />
                </Field>
              </div>
            </fieldset>

            {/* --- customer predicates (the join) --- */}
            <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 12 }}>
              <legend className="lbl" style={{ fontWeight: 600 }}>
                {t("querySectionCustomer")}
              </legend>
              <div className="filters" style={{ flexWrap: "wrap", gap: 12, alignItems: "flex-start" }}>
                <div className="field">
                  <span className="lbl">{t("queryCustomerRisk")}</span>
                  <div className="seg" role="group" aria-label={t("queryCustomerRisk")}>
                    {RISK_BANDS.map((b) => (
                      <button
                        key={b}
                        type="button"
                        className={form.risk.includes(b) ? "on" : ""}
                        aria-pressed={form.risk.includes(b)}
                        onClick={() => toggleRisk(b)}
                      >
                        {t(`queryRisk${cap(b)}` as const)}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="field">
                  <span className="lbl">{t("queryCustomerStatus")}</span>
                  <Segmented
                    value={form.customerStatus}
                    onChange={(v) => set("customerStatus", v)}
                    ariaLabel={t("queryCustomerStatus")}
                    options={[
                      { value: "all", label: t("queryAny") },
                      ...CUSTOMER_STATUSES.map((s) => ({
                        value: s,
                        label: t(`queryStatus${cap(s)}` as const),
                      })),
                    ]}
                  />
                </div>
                <Field label={t("queryCustomerNationalities")} hint={t("queryCountriesHint")}>
                  <input
                    className={fieldClass}
                    style={{ width: 200 }}
                    value={form.nationalities}
                    onChange={(e) => set("nationalities", e.target.value)}
                    placeholder={t("queryCountriesPlaceholder")}
                    aria-label={t("queryCustomerNationalities")}
                  />
                </Field>
                <div className="field">
                  <span className="lbl">{t("queryCustomerFlags")}</span>
                  <div className="seg" role="group" aria-label={t("queryCustomerFlags")}>
                    <button
                      type="button"
                      className={form.pep ? "on" : ""}
                      aria-pressed={form.pep}
                      onClick={() => set("pep", !form.pep)}
                      title={t("queryPepHint")}
                    >
                      {t("queryFlagPep")}
                    </button>
                    <button
                      type="button"
                      className={form.sanctions ? "on" : ""}
                      aria-pressed={form.sanctions}
                      onClick={() => set("sanctions", !form.sanctions)}
                      title={t("querySanctionsHint")}
                    >
                      {t("queryFlagSanctions")}
                    </button>
                  </div>
                </div>
              </div>
              <p className="muted" style={{ fontSize: 12, margin: 0 }}>
                {t("queryPepHint")}
              </p>
            </fieldset>

            <div className="filters" style={{ gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <Button variant="primary" type="submit" disabled={loading || betweenInvalid}>
                {loading ? t("queryRunning") : t("queryRun")}
              </Button>
              <Button variant="ghost" type="button" onClick={reset} disabled={loading}>
                {t("queryReset")}
              </Button>
              <SavedViews
                page={PAGE}
                current={params}
                canSave={hasCriteria}
                onApply={applyView}
              />
              <button
                type="button"
                className="lnk"
                onClick={copyLink}
                title={t("queryShareCopy")}
              >
                {copied ? t("queryShareCopied") : t("queryShareCopy")}
              </button>
            </div>
          </div>
        </Card>
      </form>

      <FilterBar filters={activeFilters} onClearAll={reset} />

      <div style={{ marginTop: 14 }} />
      <Card className="fill-shell">
        <div className="card-h" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <strong>{t("queryResultsTitle")}</strong>{" "}
            {ran && (
              <span className="muted">
                {t("queryResultCount", { shown: rows.length, total })}
              </span>
            )}
          </div>
          {ran && rows.length > 0 && (
            <Button variant="ghost" type="button" onClick={exportCsv}>
              <IconDownload className="h-4 w-4" /> {t("queryExportCsv")}
            </Button>
          )}
        </div>
        <DataState loading={loading} error={error} onRetry={() => void run(offset)} empty={empty}>
          {!ran ? (
            <div className="card-b">
              <EmptyState icon={<IconActivity className="h-8 w-8" />} message={t("queryIntro")} />
            </div>
          ) : empty ? (
            <div className="card-b">
              <EmptyState icon={<IconActivity className="h-8 w-8" />} message={t("queryEmpty")} />
            </div>
          ) : (
            <>
              {!hasCriteria && <p className="note" style={{ margin: 12 }}>{t("queryNoCriteria")}</p>}
              <TableScroll>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>{t("queryColRef")}</th>
                      <th>{t("queryColWhen")}</th>
                      <th>{t("queryColAmount")}</th>
                      <th>{t("queryColDirection")}</th>
                      <th>{t("queryColChannel")}</th>
                      <th>{t("queryColCounterparty")}</th>
                      <th>{t("queryColCountry")}</th>
                      <th>{t("queryColCustomer")}</th>
                      <th>{t("queryColCustomerRisk")}</th>
                      <th>{t("queryColCustomerNationality")}</th>
                      <th>{t("queryColCustomerStatus")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.id}>
                        <td className="miniid">{r.ref}</td>
                        <td className="sub">{formatDate(r.ts, i18n.language)}</td>
                        <td className="mono">
                          {r.amount.toLocaleString()} {r.currency}
                        </td>
                        <td>
                          <span className={`pill ${r.direction === "credit" ? "green" : "gray"}`}>
                            {t(`txnDir_${r.direction}` as const, r.direction)}
                          </span>
                        </td>
                        <td className="sub">{t(`txnChannel_${r.channel}` as const, r.channel)}</td>
                        <td className="sub">{r.counterpartyName || "-"}</td>
                        <td className="sub">{r.counterpartyCountry?.toUpperCase() || "-"}</td>
                        <td>
                          <button
                            type="button"
                            className="lnk"
                            style={{ fontWeight: 500 }}
                            title={`${r.customerRef} — ${t("queryViewCustomer")}`}
                            onClick={() => jumpTo(navigate, "customers", r.customerId)}
                          >
                            {r.customerName}
                          </button>
                        </td>
                        <td>
                          <span className={`pill ${RISK_PILL[r.customerRisk] ?? "gray"}`}>
                            {t(`queryRisk${cap(r.customerRisk)}` as const, r.customerRisk)}
                          </span>
                        </td>
                        <td className="sub">{r.customerNationality?.toUpperCase() || "-"}</td>
                        <td className="sub">
                          {t(`queryStatus${cap(r.customerStatus)}` as const, r.customerStatus)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
              {total > PAGE_SIZE && (
                <div
                  className="card-b"
                  style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 12 }}
                >
                  <Button
                    variant="ghost"
                    type="button"
                    disabled={offset === 0 || loading}
                    onClick={() => void run(Math.max(0, offset - PAGE_SIZE))}
                  >
                    {t("queryPrev")}
                  </Button>
                  <span className="muted">{t("queryPageOf", { page, pages })}</span>
                  <Button
                    variant="ghost"
                    type="button"
                    disabled={offset + PAGE_SIZE >= total || loading}
                    onClick={() => void run(offset + PAGE_SIZE)}
                  >
                    {t("queryNext")}
                  </Button>
                </div>
              )}
            </>
          )}
        </DataState>
      </Card>
    </div>
  );
}

/** Capitalize the first letter for the `queryRisk*` / `queryStatus*` /
 *  `queryAmountOp*` i18n key suffix. */
function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function formatDate(ts: number, locale: string): string {
  try {
    return new Date(ts).toLocaleDateString(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}
