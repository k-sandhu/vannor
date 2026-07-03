import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { listCustomers, screen, type ScreenHit, type ScreenRequest, type ScreenResponse } from "../api";
import { Donut } from "../components/Charts";
import { EntityDetailDrawer } from "../components/EntityDetailDrawer";
import { HitsTable } from "../components/HitsTable";
import { IconChevron, IconClock, IconDownload, IconSearch, IconShield } from "../components/icons";
import {
  AgeBadge,
  Button,
  Card,
  EmptyState,
  Field,
  SectionHeader,
  Segmented,
  fieldClass,
} from "../components/ui";
import { useToast } from "../components/Toast";
import { toCSV, download } from "../lib/csv";
import { pct } from "../lib/format";
import { jumpTo, setJump } from "../lib/jump";
import { takePrefill } from "../lib/prefill";
import { riskColor, riskLevel } from "../lib/risk";
import { useRouter } from "../router";
import { useStore } from "../store";
import { ENTITY_TYPES, type CustomerRecord, type RiskLevel } from "../types";

type SortKey = "score" | "name";

/** Screening always runs against the gateway's configured dataset ("all"); a
 *  caller-supplied dataset is ignored server-side (BF-22 / issue #149), so the
 *  UI screens "all" too and shows coverage as fixed rather than a choice. */
const SCREEN_DATASET = "all";

/** Session keys: the advanced-identifiers disclosure state and the last run
 *  (query + results), so returning to the page doesn't blank the form (#106). */
const ADVANCED_KEY = "aml.screening.advancedOpen.v1";
const LAST_RUN_KEY = "aml.screening.last.v1";

interface SavedRun {
  ts: number;
  query: ScreenRequest;
  result: ScreenResponse;
}

type CustomerLinkedQuery = ScreenRequest & {
  customerId?: string | null;
  customer_id?: string | null;
};

function loadSavedRun(): SavedRun | null {
  try {
    const raw = sessionStorage.getItem(LAST_RUN_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as SavedRun;
    return saved?.query?.name && saved.result ? saved : null;
  } catch {
    return null;
  }
}

function hasIdentifiers(q: ScreenRequest): boolean {
  return Boolean(
    q.id_number || q.passport_number || q.registration_number || q.country || q.address,
  );
}

function normalName(value: string): string {
  return value.trim().toLowerCase();
}

function explicitCustomerId(q: ScreenRequest): string | null {
  const linked = q as CustomerLinkedQuery;
  return linked.customerId || linked.customer_id || null;
}

function customerIdForQuery(q: ScreenRequest, customers: CustomerRecord[]): string | null {
  const explicit = explicitCustomerId(q);
  if (explicit) {
    return customers.find((c) => c.id === explicit || c.ref === explicit)?.id ?? explicit;
  }

  const subject = normalName(q.name);
  const exact = customers.filter((c) => normalName(c.name) === subject);
  return exact.length === 1 ? exact[0].id : null;
}

export function Screening() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { navigate } = useRouter();
  const { settings, history, openCase, caseForEntity, refresh } = useStore();

  const [name, setName] = useState("");
  const [entityType, setEntityType] = useState(settings.defaultEntityType);
  const [birthDate, setBirthDate] = useState("");
  const [nationality, setNationality] = useState("");
  // Bank-grade identifiers — optional, sharpen the yente match when present.
  const [idNumber, setIdNumber] = useState("");
  const [passportNumber, setPassportNumber] = useState("");
  const [registrationNumber, setRegistrationNumber] = useState("");
  const [country, setCountry] = useState("");
  const [address, setAddress] = useState("");
  const [limit, setLimit] = useState(settings.defaultLimit);
  // Identifier fields stay collapsed for the common name-only path; the open
  // state is remembered for the session (#106).
  const [advancedOpen, setAdvancedOpen] = useState(() => {
    try {
      return sessionStorage.getItem(ADVANCED_KEY) === "1";
    } catch {
      return false;
    }
  });

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ScreenResponse | null>(null);
  const [lastQuery, setLastQuery] = useState<ScreenRequest | null>(null);
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  /** When the shown result was produced — history entries older than this are
   *  "previous screens" of the subject. */
  const [runTs, setRunTs] = useState(0);

  // Result view controls
  const [minScore, setMinScore] = useState(0);
  const [riskFilter, setRiskFilter] = useState<"all" | RiskLevel>("all");
  const [sortBy, setSortBy] = useState<SortKey>("score");
  const [selected, setSelected] = useState<ScreenHit | null>(null);

  useEffect(() => {
    if (!lastQuery) return;
    if (explicitCustomerId(lastQuery)) {
      setCustomers([]);
      return;
    }
    let active = true;
    listCustomers({ q: lastQuery.name.trim() })
      .then((rows) => {
        if (active) setCustomers(rows);
      })
      .catch(() => {
        if (active) setCustomers([]);
      });
    return () => {
      active = false;
    };
  }, [lastQuery]);

  function toggleAdvanced() {
    setAdvancedOpen((open) => {
      const next = !open;
      try {
        sessionStorage.setItem(ADVANCED_KEY, next ? "1" : "0");
      } catch {
        /* ignore quota / private-mode errors */
      }
      return next;
    });
  }

  function applyQueryToForm(q: ScreenRequest) {
    setName(q.name);
    if (q.entity_schema) setEntityType(q.entity_schema);
    setBirthDate(q.birth_date ?? "");
    setNationality(q.nationality ?? "");
    setIdNumber(q.id_number ?? "");
    setPassportNumber(q.passport_number ?? "");
    setRegistrationNumber(q.registration_number ?? "");
    setCountry(q.country ?? "");
    setAddress(q.address ?? "");
    if (q.limit) setLimit(q.limit);
    if (hasIdentifiers(q)) setAdvancedOpen(true);
  }

  async function run(query: ScreenRequest) {
    setLoading(true);
    setError(null);
    const startedTs = Date.now();
    // Normalize once. Coverage is fixed to "all" regardless of what the query
    // carried — a re-screen of an old narrowed run is widened to full coverage
    // (BF-22). Crucially this normalized query is what we screen AND what we
    // show, persist to the session, and open cases from (`lastQuery`), so the
    // evidence chain can never record narrower coverage than was actually
    // screened.
    const effectiveQuery: ScreenRequest = { ...query, dataset: SCREEN_DATASET, source: "adhoc" };
    try {
      const res = await screen(effectiveQuery);
      setResult(res);
      setLastQuery(effectiveQuery);
      setRunTs(startedTs);
      try {
        sessionStorage.setItem(
          LAST_RUN_KEY,
          JSON.stringify({ ts: startedTs, query: effectiveQuery, result: res } satisfies SavedRun),
        );
      } catch {
        /* ignore quota / private-mode errors */
      }
      void refresh(); // pull the newly-recorded run into history/analytics
    } catch (err) {
      setError(err instanceof Error ? err.message : t("gatewayError"));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    const person = entityType === "Person";
    run({
      name: name.trim(),
      entity_schema: entityType,
      birth_date: birthDate.trim() || undefined,
      nationality: nationality.trim() || undefined,
      id_number: (person && idNumber.trim()) || undefined,
      passport_number: (person && passportNumber.trim()) || undefined,
      registration_number: (!person && registrationNumber.trim()) || undefined,
      country: country.trim() || undefined,
      address: address.trim() || undefined,
      dataset: SCREEN_DATASET,
      limit,
    });
  }

  // Apply a one-shot prefill (re-screen / quick screen) and auto-run it; with
  // no hand-off, restore this session's last run instead of a blank page (#106).
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current) return;
    prefilled.current = true;
    const p = takePrefill();
    if (p) {
      applyQueryToForm(p);
      run(p);
      return;
    }
    const saved = loadSavedRun();
    if (saved) {
      applyQueryToForm(saved.query);
      setResult(saved.result);
      setLastQuery(saved.query);
      setRunTs(saved.ts);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Previous screens of this subject (any source), so repeat screening is
  // visible right next to fresh results (#106).
  const priorRuns = useMemo(() => {
    if (!result || !lastQuery) return [];
    const subject = lastQuery.name.trim().toLowerCase();
    return history
      .filter((h) => h.ts < runTs && h.query.name.trim().toLowerCase() === subject)
      .sort((a, b) => b.ts - a.ts);
  }, [history, result, lastQuery, runTs]);

  /** Jump to the case already opened for a matched entity. */
  function jumpToCase(entityId: string) {
    const existing = caseForEntity(entityId);
    if (!existing) return;
    jumpTo(navigate, "cases", existing.id, { label: existing.ref });
  }

  function jumpToCustomer(customerId: string) {
    jumpTo(navigate, "customers", customerId);
  }

  const filtered = useMemo(() => {
    if (!result) return [];
    let hits = result.hits.filter((h) => h.score * 100 >= minScore);
    if (riskFilter !== "all")
      hits = hits.filter((h) => riskLevel(h.score, settings) === riskFilter);
    hits = [...hits].sort((a, b) =>
      sortBy === "name"
        ? (a.caption ?? "").localeCompare(b.caption ?? "")
        : b.score - a.score,
    );
    return hits;
  }, [result, minScore, riskFilter, sortBy, settings]);

  const counts = useMemo(() => {
    const c = { high: 0, medium: 0, low: 0 };
    result?.hits.forEach((h) => c[riskLevel(h.score, settings)]++);
    return c;
  }, [result, settings]);

  const topScore = result?.hits.reduce((m, h) => Math.max(m, h.score), 0) ?? 0;
  const strongMatches = result?.hits.filter((h) => h.match).length ?? 0;
  // Schema-relevant identifier values already typed — surfaced on the collapsed
  // disclosure so filled-but-hidden fields can't silently shape the query.
  const advancedFilled = (
    entityType === "Person"
      ? [idNumber, passportNumber, country, address]
      : [registrationNumber, country, address]
  ).filter((v) => v.trim()).length;
  // The form only ever sets one of the known schemas; fall back for old prefills.
  const queriedType =
    ENTITY_TYPES.find((v) => v === lastQuery?.entity_schema) ?? "Person";
  const linkedCustomerId = lastQuery ? customerIdForQuery(lastQuery, customers) : null;

  async function handleOpenCase(hit: ScreenHit) {
    if (!lastQuery) return;
    const existing = caseForEntity(hit.id);
    if (existing) {
      toast(t("caseExists", { ref: existing.ref }), "info");
      return;
    }
    try {
      const c = await openCase({ hit, query: lastQuery });
      toast(t("caseOpenedToast", { ref: c.ref }));
    } catch (err) {
      toast(err instanceof Error ? err.message : t("gatewayError"), "error");
    }
  }

  function exportCsv() {
    const rows = filtered.map((h) => ({
      score: pct(h.score),
      risk: t(`risk_${riskLevel(h.score, settings)}`),
      name: h.caption ?? h.id,
      type: h.schema ?? "",
      lists: h.datasets.join("; "),
      topics: h.topics.join("; "),
      id: h.id,
    }));
    const csv = toCSV(rows, [
      { key: "score", header: t("colScore") },
      { key: "risk", header: t("colRisk") },
      { key: "name", header: t("colCaption") },
      { key: "type", header: t("colSchema") },
      { key: "lists", header: t("colDatasets") },
      { key: "topics", header: t("colTopics") },
      { key: "id", header: "ID" },
    ]);
    download(`screening-${name.trim() || "results"}.csv`, csv);
  }

  return (
    <div>
      <SectionHeader title={t("screeningTitle")} subtitle={t("screeningSubtitle")} />

      <Card className="p-5">
        <form onSubmit={onSubmit} className="grid grid-cols-1 gap-4 sm:grid-cols-6">
          <div className="sm:col-span-3">
            <Field label={t("name")}>
              <input
                className={fieldClass}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("namePlaceholder")}
                autoFocus
              />
            </Field>
          </div>
          <div className="sm:col-span-3">
            <div className="field">
              <span className="lbl">{t("entityType")}</span>
              <Segmented
                value={entityType}
                onChange={setEntityType}
                ariaLabel={t("entityType")}
                options={ENTITY_TYPES.map((v) => ({ value: v as string, label: t(`entity_${v}`) }))}
              />
            </div>
          </div>

          <div className="sm:col-span-2">
            <Field label={`${t("birthDate")} (${t("optional")})`}>
              <input
                className={fieldClass}
                value={birthDate}
                onChange={(e) => setBirthDate(e.target.value)}
                placeholder={t("birthDatePlaceholder")}
              />
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field label={`${t("nationality")} (${t("optional")})`}>
              <input
                className={fieldClass}
                value={nationality}
                onChange={(e) => setNationality(e.target.value)}
                placeholder={t("nationalityPlaceholder")}
              />
            </Field>
          </div>
          <div>
            <Field label={t("limit")}>
              <input
                type="number"
                min={1}
                max={50}
                className={fieldClass}
                value={limit}
                onChange={(e) => setLimit(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
              />
            </Field>
          </div>

          {/* Bank-grade identifiers — schema-dependent, all optional. Collapsed
              behind a disclosure so name-only screening stays clean (#106). */}
          <div className="sm:col-span-6" style={{ borderTop: "1px solid var(--line)", paddingTop: 10 }}>
            <button
              type="button"
              className="btn ghost sm"
              aria-expanded={advancedOpen}
              onClick={toggleAdvanced}
            >
              <IconChevron
                className={`h-4 w-4 transition ${advancedOpen ? "rotate-90" : "rtl:rotate-180"}`}
              />
              {t("advancedIdentifiers")}
              {!advancedOpen && advancedFilled > 0 && (
                <span className="pill blue" style={{ fontSize: 11 }}>
                  {t("advancedFilled", { n: advancedFilled })}
                </span>
              )}
            </button>
            {advancedOpen && (
              <p className="muted" style={{ fontSize: 11.5, marginTop: 6 }}>
                {t("identifiersHint")}
              </p>
            )}
          </div>
          {advancedOpen && (
            <>
              {entityType === "Person" ? (
                <>
                  <div className="sm:col-span-2">
                    <Field label={`${t("fldIdNumber")} (${t("optional")})`}>
                      <input
                        className={fieldClass}
                        value={idNumber}
                        onChange={(e) => setIdNumber(e.target.value)}
                        placeholder={t("fldIdNumberPlaceholder")}
                      />
                    </Field>
                  </div>
                  <div className="sm:col-span-2">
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
                <div className="sm:col-span-2">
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
              <div className="sm:col-span-2">
                <Field label={`${t("fldCountry")} (${t("optional")})`}>
                  <input
                    className={fieldClass}
                    value={country}
                    onChange={(e) => setCountry(e.target.value)}
                    placeholder={t("fldCountryPlaceholder")}
                  />
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field label={`${t("fldAddress")} (${t("optional")})`}>
                  <input
                    className={fieldClass}
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    placeholder={t("fldAddressPlaceholder")}
                  />
                </Field>
              </div>
            </>
          )}

          <div className="sm:col-span-6 flex flex-wrap items-end justify-between gap-4">
            {/* Coverage is fixed to all lists — the gateway ignores any
                narrower dataset (BF-22 / #149), so this is shown as a state,
                not a chooser. */}
            <div className="field" style={{ marginBottom: 0 }}>
              <span className="lbl">{t("coverage")}</span>
              <span className="pill green" style={{ fontWeight: 600 }}>
                <IconShield className="h-3.5 w-3.5" />
                {t("coverageAllLists")}
              </span>
              <span className="muted" style={{ display: "block", fontSize: 11, marginTop: 6 }}>
                {t("coverageFixedHint")}
              </span>
            </div>
            <Button type="submit" variant="primary" disabled={loading || !name.trim()}>
              <IconSearch className="h-4 w-4" />
              {loading ? t("screening") : t("screen")}
            </Button>
          </div>
        </form>
      </Card>

      <section className="mt-6">
        {error && (
          <div className="note red">
            <IconSearch />
            <div>{error}</div>
          </div>
        )}

        {!error && !result && (
          <EmptyState icon={<IconSearch className="h-8 w-8" />} message={t("runPrompt")} />
        )}

        {result && (
          <>
            {/* Summary */}
            <Card className="mb-4 flex flex-wrap items-center justify-between gap-4 p-4">
              <div className="flex items-center gap-5">
                <Donut
                  size={96}
                  ariaLabel={t("riskDistribution")}
                  centerValue={result.total}
                  centerLabel={t("hits")}
                  segments={[
                    { value: counts.high, color: riskColor("high"), label: t("risk_high") },
                    { value: counts.medium, color: riskColor("medium"), label: t("risk_medium") },
                    { value: counts.low, color: riskColor("low"), label: t("risk_low") },
                  ]}
                />
                <div>
                  <p style={{ fontSize: 13, color: "var(--ink-2)" }}>
                    {t("resultsSummary", { total: result.total, score: pct(topScore) })}
                  </p>
                  <p className="mt-1" style={{ fontSize: 12, color: "var(--ink-3)" }}>
                    {t("riskSourceLiveHint")}
                  </p>
                  <div className="flex flex-wrap gap-1.5" style={{ marginTop: 8 }}>
                    <span className="pill red">{t("risk_high")}: {counts.high}</span>
                    <span className="pill amber">{t("risk_medium")}: {counts.medium}</span>
                    <span className="pill green">{t("risk_low")}: {counts.low}</span>
                    {strongMatches > 0 && (
                      <span className="pill red">
                        <span className="dot" style={{ background: "var(--red)" }} />
                        {t("strongMatches")}: {strongMatches}
                      </span>
                    )}
                  </div>
                  <p className="mt-2" style={{ fontSize: 11.5, color: "var(--ink-3)" }}>
                    {t("subject")}:{" "}
                    {lastQuery && linkedCustomerId ? (
                      <button
                        type="button"
                        className="lnk"
                        title={t("viewCustomer")}
                        aria-label={`${lastQuery.name} - ${t("viewCustomer")}`}
                        style={{ background: "none", border: 0, padding: 0 }}
                        onClick={() => jumpToCustomer(linkedCustomerId)}
                      >
                        {lastQuery.name}
                      </button>
                    ) : (
                      <b style={{ color: "var(--ink-2)" }}>{lastQuery?.name}</b>
                    )}
                    {" · "}
                    {t("entityType")}: {t(`entity_${queriedType}`)}
                    {lastQuery?.birth_date && ` · ${t("birthDate")}: ${lastQuery.birth_date}`}
                    {lastQuery?.nationality && ` · ${t("nationality")}: ${lastQuery.nationality}`}
                    {" · "}
                    {t("coverage")}:{" "}
                    <code className="mono" style={{ background: "var(--surface-2)", border: "1px solid var(--line)", borderRadius: 4, padding: "1px 6px", color: "var(--accent)" }}>
                      {result.dataset}
                    </code>
                  </p>
                </div>
              </div>
              {result.total > 0 && (
                <Button variant="ghost" onClick={exportCsv}>
                  <IconDownload className="h-4 w-4" />
                  {t("exportCsv")}
                </Button>
              )}
            </Card>

            {/* Repeat screening is part of the picture: how often this subject
                was screened before, with a path to the filtered history (#106). */}
            {priorRuns.length > 0 && (
              <div
                className="note blue"
                data-testid="prior-screens"
                style={{ marginBottom: 16, alignItems: "center" }}
              >
                <IconClock className="h-4 w-4" />
                <div
                  className="flex flex-wrap items-center"
                  style={{ fontSize: 12.5, gap: 6 }}
                >
                  <span>{t("priorScreens", { times: priorRuns.length })}</span>
                  <span aria-hidden="true">·</span>
                  <span>{t("lastScreened")}</span>
                  <AgeBadge ts={priorRuns[0].ts} />
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    className="lnk"
                    onClick={() => {
                      setJump("historySubject", lastQuery!.name.trim());
                      navigate("history");
                    }}
                  >
                    {t("viewInHistory")} →
                  </button>
                </div>
              </div>
            )}

            {result.total === 0 ? (
              <EmptyState message={t("noHits")} />
            ) : (
              <>
                {/* Filters */}
                <div className="filters">
                  <label className="filt">
                    <span style={{ color: "var(--ink-2)" }}>{t("minScore")}</span>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={minScore}
                      onChange={(e) => setMinScore(Number(e.target.value))}
                      style={{ accentColor: "var(--brand)" }}
                    />
                    <span className="tabular-nums" style={{ minWidth: 36, color: "var(--ink)" }}>{minScore}%</span>
                  </label>
                  <Segmented<"all" | RiskLevel>
                    value={riskFilter}
                    onChange={setRiskFilter}
                    ariaLabel={t("filterByRisk")}
                    options={[
                      { value: "all", label: t("all") },
                      { value: "high", label: t("risk_high") },
                      { value: "medium", label: t("risk_medium") },
                      { value: "low", label: t("risk_low") },
                    ]}
                  />
                  <span style={{ color: "var(--ink-2)", fontSize: 12.5 }}>{t("sortBy")}</span>
                  <Segmented<SortKey>
                    value={sortBy}
                    onChange={setSortBy}
                    ariaLabel={t("sortBy")}
                    options={[
                      { value: "score", label: t("sort_score") },
                      { value: "name", label: t("sort_name") },
                    ]}
                  />
                  <span className="ms-auto muted" style={{ fontSize: 11.5 }}>
                    {t("showingOf", { shown: filtered.length, total: result.total })} · {t("clickForDetails")}
                  </span>
                </div>

                <HitsTable
                  hits={filtered}
                  settings={settings}
                  onSelect={setSelected}
                  onOpenCase={handleOpenCase}
                  onViewCase={(h) => jumpToCase(h.id)}
                  caseRefFor={(id) => caseForEntity(id)?.ref}
                />
              </>
            )}
          </>
        )}
      </section>

      <EntityDetailDrawer
        hit={selected}
        level={selected ? riskLevel(selected.score, settings) : "low"}
        existingCaseRef={selected ? caseForEntity(selected.id)?.ref : undefined}
        onClose={() => setSelected(null)}
        onOpenCase={(h) => {
          handleOpenCase(h);
          setSelected(null);
        }}
        onViewCase={(h) => {
          jumpToCase(h.id);
          setSelected(null);
        }}
      />
    </div>
  );
}
