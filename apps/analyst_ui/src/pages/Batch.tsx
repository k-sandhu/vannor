import { useMemo, useState, type ChangeEvent } from "react";
import { useTranslation } from "react-i18next";
import { screen, type ScreenHit, type ScreenRequest } from "../api";
import { EntityDetailDrawer } from "../components/EntityDetailDrawer";
import { IconDownload, IconLayers, IconShield } from "../components/icons";
import {
  Button,
  Card,
  EmptyState,
  Field,
  RiskBadge,
  RiskSourcePill,
  ScoreBar,
  SectionHeader,
  Segmented,
  TableScroll,
  fieldClass,
} from "../components/ui";
import { useToast } from "../components/Toast";
import { download, toCSV, validateSubjectList } from "../lib/csv";
import { pct } from "../lib/format";
import { jumpTo } from "../lib/jump";
import { riskLevel } from "../lib/risk";
import { useRouter } from "../router";
import { useStore } from "../store";
import { ENTITY_TYPES, type RiskLevel } from "../types";

/** Coverage is fixed to the gateway dataset ("all"); a narrower dataset is
 *  ignored server-side (BF-22 / issue #149), so batch screens "all" too. */
const SCREEN_DATASET = "all";

const MAX_SUBJECTS = 50;
const PER_SUBJECT_LIMIT = 5;

type Result = "flagged" | "clear" | "error";
interface BatchRow {
  query: ScreenRequest;
  result: Result;
  hits: ScreenHit[];
  top?: ScreenHit;
  error?: string;
}

export function Batch() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { navigate } = useRouter();
  const { settings, openCase, caseForEntity, refresh } = useStore();

  const [text, setText] = useState("");
  const [entityType, setEntityType] = useState(settings.defaultEntityType);
  const [rows, setRows] = useState<BatchRow[]>([]);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [selected, setSelected] = useState<ScreenHit | null>(null);
  const [outcome, setOutcome] = useState<"all" | Result>("all");
  // The list as of the last run — the pre-run preview shows only while the
  // input differs from it (i.e. there is something new to review, #106).
  const [lastRunText, setLastRunText] = useState<string | null>(null);

  const running = progress !== null && progress.done < progress.total;
  const preview = useMemo(() => validateSubjectList(text, MAX_SUBJECTS), [text]);
  const runnable = useMemo(() => preview.filter((p) => p.problems.length === 0), [preview]);
  const showPreview = preview.length > 0 && text !== lastRunText;

  /** Screen one subject; failures become an "error" row instead of throwing. */
  async function screenOne(query: ScreenRequest): Promise<BatchRow> {
    try {
      const res = await screen(query);
      const sorted = [...res.hits].sort((a, b) => b.score - a.score);
      const top = sorted[0];
      const flagged = !!top && top.score >= settings.mediumThreshold;
      return { query, hits: sorted, top, result: flagged ? "flagged" : "clear" };
    } catch (err) {
      return {
        query,
        hits: [],
        result: "error",
        error: err instanceof Error ? err.message : "error",
      };
    }
  }

  async function runBatch() {
    if (runnable.length === 0) return;
    setLastRunText(text);
    setRows([]);
    setProgress({ done: 0, total: runnable.length });
    const collected: BatchRow[] = [];

    for (let i = 0; i < runnable.length; i++) {
      const s = runnable[i];
      const row = await screenOne({
        name: s.name,
        birth_date: s.birth_date,
        nationality: s.nationality,
        entity_schema: entityType,
        dataset: SCREEN_DATASET,
        limit: PER_SUBJECT_LIMIT,
        source: "batch",
      });
      collected.push(row);
      setRows([...collected]);
      setProgress({ done: i + 1, total: runnable.length });
    }
    void refresh(); // pull the batch's runs into history/analytics
  }

  /** Re-run only the rows that errored, merging results in place — completed
   *  rows are not re-screened (#106). */
  async function retryErrored() {
    const indices = rows.map((r, i) => (r.result === "error" ? i : -1)).filter((i) => i >= 0);
    if (indices.length === 0) return;
    setProgress({ done: 0, total: indices.length });
    const merged = [...rows];
    for (let k = 0; k < indices.length; k++) {
      merged[indices[k]] = await screenOne(merged[indices[k]].query);
      setRows([...merged]);
      setProgress({ done: k + 1, total: indices.length });
    }
    void refresh();
  }

  function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    // FileReader over file.text() — the latter is missing under jsdom.
    const reader = new FileReader();
    reader.onload = () => setText(typeof reader.result === "string" ? reader.result : "");
    reader.readAsText(file);
    e.target.value = ""; // allow re-picking the same file after edits
  }

  /** Jump to the case already opened for a matched entity. */
  function jumpToCase(entityId: string) {
    const existing = caseForEntity(entityId);
    if (!existing) return;
    jumpTo(navigate, "cases", existing.id, { label: existing.ref });
  }

  const summary = useMemo(() => {
    const flagged = rows.filter((r) => r.result === "flagged").length;
    const clear = rows.filter((r) => r.result === "clear").length;
    return { total: rows.length, flagged, clear, error: rows.length - flagged - clear };
  }, [rows]);

  const visibleRows = useMemo(
    () => (outcome === "all" ? rows : rows.filter((r) => r.result === outcome)),
    [rows, outcome],
  );

  async function handleOpenCase(row: BatchRow) {
    if (!row.top) return;
    const existing = caseForEntity(row.top.id);
    if (existing) {
      toast(t("caseExists", { ref: existing.ref }), "info");
      return;
    }
    try {
      const c = await openCase({ hit: row.top, query: row.query });
      toast(t("caseOpenedToast", { ref: c.ref }));
    } catch (err) {
      toast(err instanceof Error ? err.message : t("gatewayError"), "error");
    }
  }

  function exportCsv() {
    const out = rows.map((r) => ({
      subject: r.query.name,
      result: t(
        r.result === "flagged" ? "flagged" : r.result === "clear" ? "clearResult" : "errored",
      ),
      top: r.top?.caption ?? "",
      score: r.top ? pct(r.top.score) : "",
      hits: r.hits.length,
    }));
    const csv = toCSV(out, [
      { key: "subject", header: t("colSubject") },
      { key: "result", header: t("colResult") },
      { key: "top", header: t("colTopMatch") },
      { key: "score", header: t("colTopScore") },
      { key: "hits", header: t("colHits") },
    ]);
    download("batch-screening.csv", csv);
  }

  function resultBadge(r: Result, level?: RiskLevel) {
    if (r === "error") return <span className="pill gray">{t("errored")}</span>;
    if (r === "clear") return <span className="pill green">{t("clearResult")}</span>;
    return <RiskBadge level={level ?? "medium"} />;
  }

  return (
    <div>
      <SectionHeader title={t("batchTitle")} subtitle={t("batchSubtitle")} />

      <Card className="card-b">
        <Field label={t("batchInputLabel")} hint={t("batchHint")}>
          <textarea
            className={fieldClass}
            style={{ minHeight: 140, fontFamily: "var(--mono)", fontSize: 13 }}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t("batchPlaceholder")}
          />
        </Field>
        <div className="flex flex-wrap items-center gap-3" style={{ marginTop: -6 }}>
          <input
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            aria-label={t("batchUpload")}
            onChange={onFile}
            style={{ fontSize: 13, color: "var(--ink-2)" }}
          />
          {showPreview && (
            <p className="muted" style={{ fontSize: 12 }}>
              {t("batchRunnable", { runnable: runnable.length, total: preview.length })}
            </p>
          )}
        </div>

        {/* Pre-run check: every parsed row with its problems, before anything
            is submitted (#106). */}
        {showPreview && (
          <TableScroll
            data-testid="batch-preview"
            maxBlockSize={240}
            style={{
              marginTop: 12,
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--line)",
            }}
          >
            <table className="tbl">
              <thead>
                <tr>
                  <th>{t("colLine")}</th>
                  <th>{t("colSubject")}</th>
                  <th>{t("birthDate")}</th>
                  <th>{t("nationality")}</th>
                  <th>{t("colProblems")}</th>
                </tr>
              </thead>
              <tbody>
                {preview.map((p) => (
                  <tr key={p.line}>
                    <td className="miniid">{p.line}</td>
                    <td className="name">{p.name || "—"}</td>
                    <td className="mono" style={{ fontSize: 12 }}>{p.birth_date ?? "—"}</td>
                    <td className="mono" style={{ fontSize: 12 }}>{p.nationality ?? "—"}</td>
                    <td>
                      {p.problems.length === 0 ? (
                        <span className="pill green">{t("batchRowReady")}</span>
                      ) : (
                        <span className="flex flex-wrap gap-1">
                          {p.problems.map((code) => (
                            <span key={code} className="pill red" style={{ fontSize: 11 }}>
                              {t(`batchProblem_${code}`, { max: MAX_SUBJECTS })}
                            </span>
                          ))}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}

        <div className="flex flex-wrap items-end gap-4 mt-4">
          <div className="field" style={{ marginBottom: 0 }}>
            <span className="lbl">{t("entityType")}</span>
            <Segmented
              value={entityType}
              onChange={setEntityType}
              ariaLabel={t("entityType")}
              options={ENTITY_TYPES.map((v) => ({ value: v as string, label: t(`entity_${v}`) }))}
            />
          </div>
          {/* Coverage is fixed to all lists (BF-22 / #149) — shown, not chosen. */}
          <div className="field" style={{ marginBottom: 0 }}>
            <span className="lbl">{t("coverage")}</span>
            <span className="pill green" title={t("coverageFixedHint")} style={{ fontWeight: 600 }}>
              <IconShield className="h-3.5 w-3.5" />
              {t("coverageAllLists")}
            </span>
          </div>
          <div className="ms-auto">
            <Button
              variant="primary"
              onClick={runBatch}
              disabled={running || runnable.length === 0}
            >
              <IconLayers />
              {running ? t("batchRunning", progress!) : t("runBatch")}
            </Button>
          </div>
        </div>

        {progress && (
          <div style={{ marginTop: 16 }}>
            <div
              style={{
                height: 8,
                width: "100%",
                borderRadius: 8,
                background: "var(--line)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  height: "100%",
                  borderRadius: 8,
                  background: "var(--brand)",
                  width: `${(progress.done / progress.total) * 100}%`,
                  transition: "width 0.25s",
                }}
              />
            </div>
          </div>
        )}
      </Card>

      <section style={{ marginTop: 24 }}>
        {rows.length === 0 ? (
          <EmptyState icon={<IconLayers className="h-8 w-8" />} message={t("batchEmpty")} />
        ) : (
          <>
            <div className="between flex-wrap gap-3" style={{ marginBottom: 12 }}>
              <div className="flex flex-wrap items-center gap-3">
                <Segmented
                  value={outcome}
                  onChange={setOutcome}
                  ariaLabel={t("colResult")}
                  options={[
                    { value: "all", label: `${t("all")} (${summary.total})` },
                    { value: "flagged", label: `${t("flagged")} (${summary.flagged})` },
                    { value: "clear", label: `${t("clearResult")} (${summary.clear})` },
                    { value: "error", label: `${t("errored")} (${summary.error})` },
                  ]}
                />
                <div>
                  <p className="muted" style={{ fontSize: 13 }}>{t("batchSummary", summary)}</p>
                  <p className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    {t("riskSourceLiveHint")}
                  </p>
                  <div className="mt-1">
                    <RiskSourcePill source="client" />
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {summary.error > 0 && (
                  <Button variant="secondary" onClick={retryErrored} disabled={running}>
                    {t("retryErrored", { n: summary.error })}
                  </Button>
                )}
                <Button variant="ghost" onClick={exportCsv}>
                  <IconDownload />
                  {t("exportCsv")}
                </Button>
              </div>
            </div>
            <div className="card">
              <TableScroll>
                <table className="tbl">
                <thead>
                  <tr>
                    <th>{t("colSubject")}</th>
                    <th>{t("colResult")}</th>
                    <th>{t("colTopMatch")}</th>
                    <th>{t("colTopScore")}</th>
                    <th>{t("colHits")}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((r, i) => {
                    const level = r.top ? riskLevel(r.top.score, settings) : undefined;
                    const linkedCase = r.top ? caseForEntity(r.top.id) : undefined;
                    return (
                      <tr
                        key={i}
                        onClick={r.top ? () => setSelected(r.top!) : undefined}
                        style={r.top ? { cursor: "pointer" } : undefined}
                        title={r.top ? t("clickForDetails") : undefined}
                      >
                        <td className="name">
                          {r.query.name}
                          {r.query.nationality && (
                            <span className="sub ms-2">{r.query.nationality}</span>
                          )}
                        </td>
                        <td>{resultBadge(r.result, level)}</td>
                        <td>
                          {r.top ? (
                            <button
                              type="button"
                              className="lnk"
                              style={{ fontWeight: 500 }}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelected(r.top!);
                              }}
                            >
                              {r.top.caption ?? r.top.id}
                            </button>
                          ) : r.error ? (
                            <span
                              className="sub"
                              style={{
                                color: "var(--red)",
                                display: "inline-block",
                                maxWidth: 260,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                verticalAlign: "bottom",
                              }}
                              title={r.error}
                            >
                              {r.error}
                            </span>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td>
                          {r.top && level ? (
                            <ScoreBar score={r.top.score} level={level} />
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td className="mono tabular-nums">{r.hits.length}</td>
                        <td style={{ textAlign: "end" }}>
                          {r.result === "flagged" &&
                            r.top &&
                            (linkedCase ? (
                              <Button
                                variant="ghost"
                                className="sm"
                                title={linkedCase.ref}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  jumpToCase(r.top!.id);
                                }}
                              >
                                {t("viewCase")} →
                              </Button>
                            ) : (
                              <Button
                                variant="ghost"
                                className="sm"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleOpenCase(r);
                                }}
                              >
                                {t("openCaseAction")}
                              </Button>
                            ))}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                </table>
              </TableScroll>
            </div>
          </>
        )}
      </section>

      <EntityDetailDrawer
        hit={selected}
        level={selected ? riskLevel(selected.score, settings) : "low"}
        existingCaseRef={selected ? caseForEntity(selected.id)?.ref : undefined}
        onClose={() => setSelected(null)}
        onOpenCase={(h) => {
          const existing = caseForEntity(h.id);
          if (existing) {
            toast(t("caseExists", { ref: existing.ref }), "info");
          } else {
            const row = rows.find((r) => r.top?.id === h.id);
            if (row) handleOpenCase(row);
          }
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
