import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { roles } from "../auth";
import { decideCtr, listCtr, listCustomers, type CtrListParams } from "../api";
import { DataState } from "../components/DataState";
import { useToast } from "../components/Toast";
import {
  Button,
  Card,
  Drawer,
  EmptyState,
  Field,
  SectionHeader,
  Segmented,
  TableScroll,
  fieldClass,
} from "../components/ui";
import { IconCheck } from "../components/icons";
import { formatDate, formatDateTime } from "../lib/format";
import { jumpTo } from "../lib/jump";
import { useRouter } from "../router";
import type { CtrReport, CtrStatus, CustomerRecord } from "../types";

const MS_PER_DAY = 24 * 3600 * 1000;

type StatusFilter = CtrStatus | "all" | "overdue";

const STATUS_FILTERS: StatusFilter[] = ["draft", "overdue", "filed", "exempt", "all"];

const STATUS_PILL: Record<CtrStatus, string> = {
  draft: "amber",
  filed: "green",
  exempt: "gray",
};

/** Filing-deadline label + SLA tone for a draft obligation. A decided report's
 *  clock has stopped, so the deadline reads as settled (gray). Mirrors the SAR
 *  deadline colouring (red overdue/today, amber within 7d, else green). */
function ctrDeadline(
  t: ReturnType<typeof useTranslation>["t"],
  report: CtrReport,
): { label: string; tone: "green" | "amber" | "red" | "gray" } {
  if (report.status !== "draft") return { label: t("ctrDeadlineSettled"), tone: "gray" };
  if (report.filingDueTs == null) return { label: t("ctrNoDeadline"), tone: "gray" };
  const days = Math.ceil((report.filingDueTs - Date.now()) / MS_PER_DAY);
  if (days < 0) return { label: t("ctrOverdue", { n: -days }), tone: "red" };
  if (days === 0) return { label: t("ctrDueToday"), tone: "red" };
  if (days <= 7) return { label: t("ctrDueIn", { n: days }), tone: "amber" };
  return { label: t("ctrDueIn", { n: days }), tone: "green" };
}

/** CTR obligations queue (issue #302) — the objective-reporting stream.
 *
 *  CTR obligations are created automatically during transaction ingest when a
 *  customer's same-business-day cash aggregate meets the threshold. This page is
 *  the ops queue: the deadline clock per obligation, and the manager-gated
 *  file / exempt decision (exempt requires a rationale). */
export function Ctr() {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const { navigate } = useRouter();
  const manager = roles().some((r) => r === "manager_l2" || r === "admin");

  const [status, setStatus] = useState<StatusFilter>("draft");
  const [rows, setRows] = useState<CtrReport[]>([]);
  const [custById, setCustById] = useState<Record<string, CustomerRecord>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<CtrReport | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    const params: CtrListParams =
      status === "overdue"
        ? { overdue: true }
        : status === "all"
          ? { status: "all" }
          : { status };
    return listCtr(params)
      .then((r) => setRows(r))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, [status]);

  useEffect(() => {
    void load();
  }, [load]);

  // Resolve customer names (best-effort; cells fall back to the short id).
  useEffect(() => {
    listCustomers()
      .then((cs) => setCustById(Object.fromEntries(cs.map((c) => [c.id, c]))))
      .catch(() => setCustById({}));
  }, []);

  const customerName = useCallback(
    (id: string) => custById[id]?.name ?? id.slice(0, 8),
    [custById],
  );

  // Outstanding (draft) obligations + how many are overdue — the queue header.
  const drafts = useMemo(() => rows.filter((r) => r.status === "draft"), [rows]);
  const overdueCount = useMemo(
    () => drafts.filter((r) => r.filingDueTs != null && r.filingDueTs < Date.now()).length,
    [drafts],
  );

  function openCustomer(id: string) {
    jumpTo(navigate, "customers", id);
  }

  async function onDecided(updated: CtrReport) {
    setSelected(null);
    await load();
    toast(updated.status === "filed" ? t("ctrFiledDone") : t("ctrExemptDone"), "success");
  }

  const empty = rows.length === 0;

  return (
    <div className="fill-host">
      <SectionHeader title={t("ctrTitle")} subtitle={t("ctrSubtitle")} />

      <p className="muted" style={{ fontSize: 13, marginBottom: 12 }}>
        {t("ctrIntro")}
      </p>

      <div className="row" style={{ gap: 14, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
        <Segmented<StatusFilter>
          value={status}
          onChange={setStatus}
          ariaLabel={t("ctrStatusFilter")}
          options={STATUS_FILTERS.map((s) => ({ value: s, label: t(`ctrFilter_${s}` as const) }))}
        />
        <span className="sub" data-testid="ctr-counts">
          {t("ctrOutstanding", { n: drafts.length })}
          {overdueCount > 0 && (
            <>
              {" · "}
              <span className="pill red" style={{ marginInlineStart: 4 }}>
                {t("ctrOverdueCount", { n: overdueCount })}
              </span>
            </>
          )}
        </span>
      </div>

      <Card className="fill-shell">
        <DataState loading={loading} error={error} onRetry={load} empty={empty}>
          {empty ? (
            <div className="card-b">
              <EmptyState icon={<IconCheck className="h-8 w-8" />} message={t("ctrNoObligations")} />
            </div>
          ) : (
            <TableScroll>
              <table className="tbl">
                <thead>
                  <tr>
                    <th>{t("ctrColCustomer")}</th>
                    <th>{t("ctrColBusinessDay")}</th>
                    <th>{t("ctrColAmount")}</th>
                    <th>{t("ctrColTxns")}</th>
                    <th>{t("ctrColDeadline")}</th>
                    <th>{t("ctrColStatus")}</th>
                    <th aria-label={t("ctrColActions")} />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const deadline = ctrDeadline(t, r);
                    return (
                      <tr key={r.id} data-testid="ctr-row">
                        <td>
                          <button
                            type="button"
                            className="lnk"
                            style={{ fontWeight: 500 }}
                            title={t("viewCustomer")}
                            onClick={() => openCustomer(r.customerId)}
                          >
                            {customerName(r.customerId)}
                          </button>
                        </td>
                        <td className="sub mono">{r.businessDay}</td>
                        <td className="mono">
                          {r.amount.toLocaleString()} {r.currency}
                        </td>
                        <td className="sub mono">{r.txnRefs.length}</td>
                        <td>
                          <span className={`pill ${deadline.tone}`}>{deadline.label}</span>
                        </td>
                        <td>
                          <span className={`pill ${STATUS_PILL[r.status]}`}>
                            {t(`ctrStatus_${r.status}` as const)}
                          </span>
                        </td>
                        <td style={{ textAlign: "end" }}>
                          <Button variant="secondary" className="sm" onClick={() => setSelected(r)}>
                            {r.status === "draft" ? t("ctrReview") : t("ctrView")}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableScroll>
          )}
        </DataState>
      </Card>

      {selected && (
        <CtrDecisionDrawer
          report={selected}
          customer={custById[selected.customerId]}
          manager={manager}
          locale={i18n.language}
          onClose={() => setSelected(null)}
          onDecided={onDecided}
          onCustomer={openCustomer}
        />
      )}
    </div>
  );
}

function CtrDecisionDrawer({
  report,
  customer,
  manager,
  locale,
  onClose,
  onDecided,
  onCustomer,
}: {
  report: CtrReport;
  customer?: CustomerRecord;
  manager: boolean;
  locale: string;
  onClose: () => void;
  onDecided: (r: CtrReport) => void;
  onCustomer: (id: string) => void;
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [mode, setMode] = useState<"none" | "file" | "exempt">("none");
  const [filedRef, setFiledRef] = useState("");
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);

  const decided = report.status !== "draft";
  const deadline = ctrDeadline(t, report);

  async function submit() {
    if (!manager) {
      toast(t("ctrManagerOnly"), "error");
      return;
    }
    if (mode === "file" && !filedRef.trim()) {
      toast(t("ctrRefRequired"), "error");
      return;
    }
    if (mode === "exempt" && !rationale.trim()) {
      toast(t("ctrRationaleRequired"), "error");
      return;
    }
    setBusy(true);
    try {
      const body =
        mode === "file"
          ? ({ decision: "file", filedRef: filedRef.trim() } as const)
          : ({ decision: "exempt", rationale: rationale.trim() } as const);
      const updated = await decideCtr(report.id, body);
      onDecided(updated);
    } catch (err) {
      toast(err instanceof Error ? err.message : t("gatewayError"), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer
      title={t("ctrDrawerTitle", { day: report.businessDay })}
      kicker={t("ctrTitle")}
      subtitle={
        <span>
          <span className={`pill ${STATUS_PILL[report.status]}`}>
            {t(`ctrStatus_${report.status}` as const)}
          </span>{" "}
          · <span className={`pill ${deadline.tone}`}>{deadline.label}</span>
        </span>
      }
      onClose={onClose}
      ariaLabel={t("ctrDrawerAria")}
    >
      <dl className="kv-list">
        <dt>{t("ctrColCustomer")}</dt>
        <dd>
          <button type="button" className="lnk" onClick={() => onCustomer(report.customerId)}>
            {customer?.name ?? report.customerId.slice(0, 8)}
          </button>
        </dd>
        <dt>{t("ctrColBusinessDay")}</dt>
        <dd className="mono">{report.businessDay}</dd>
        <dt>{t("ctrAggregateAmount")}</dt>
        <dd className="mono">
          {report.amount.toLocaleString()} {report.currency}
        </dd>
        <dt>{t("ctrConstituentTxns")}</dt>
        <dd>
          {report.txnRefs.length > 0 ? (
            <span className="row wrap" style={{ gap: 6 }}>
              {report.txnRefs.map((ref) => (
                <span key={ref} className="pill gray mono">
                  {ref}
                </span>
              ))}
            </span>
          ) : (
            "-"
          )}
        </dd>
        <dt>{t("ctrColDeadline")}</dt>
        <dd>
          {report.filingDueTs != null ? formatDate(report.filingDueTs, locale) : "-"}
          {" · "}
          <span className={`pill ${deadline.tone}`}>{deadline.label}</span>
        </dd>
        {decided && (
          <>
            <dt>{t("ctrDecisionOutcome")}</dt>
            <dd>
              {report.decision === "file"
                ? t("ctrDecidedFiled", { ref: report.filedRef ?? "", actor: report.actor ?? "" })
                : t("ctrDecidedExempt", { actor: report.actor ?? "" })}
            </dd>
            {report.rationale && (
              <>
                <dt>{t("ctrRationale")}</dt>
                <dd>{report.rationale}</dd>
              </>
            )}
            {report.decidedTs != null && (
              <>
                <dt>{t("ctrDecidedAt")}</dt>
                <dd>{formatDateTime(report.decidedTs, locale)}</dd>
              </>
            )}
          </>
        )}
      </dl>

      {!decided && (
        <div style={{ borderTop: "1px solid var(--line)", paddingTop: 16, marginTop: 16 }}>
          <p className="muted" style={{ fontSize: 13, marginBottom: 12 }}>
            {manager ? t("ctrDecideHint") : t("ctrManagerOnly")}
          </p>
          {manager && (
            <>
              <Segmented<"none" | "file" | "exempt">
                value={mode}
                onChange={setMode}
                ariaLabel={t("ctrDecision")}
                options={[
                  { value: "none", label: t("ctrDecisionNone") },
                  { value: "file", label: t("ctrFile") },
                  { value: "exempt", label: t("ctrExempt") },
                ]}
              />
              {mode === "file" && (
                <Field label={t("ctrFiledRef")}>
                  <input
                    className={fieldClass}
                    value={filedRef}
                    onChange={(e) => setFiledRef(e.target.value)}
                    placeholder={t("ctrFiledRefPlaceholder")}
                    aria-label={t("ctrFiledRef")}
                  />
                </Field>
              )}
              {mode === "exempt" && (
                <Field label={t("ctrRationaleLabel")}>
                  <textarea
                    className={fieldClass}
                    rows={3}
                    value={rationale}
                    onChange={(e) => setRationale(e.target.value)}
                    placeholder={t("ctrRationalePlaceholder")}
                    aria-label={t("ctrRationaleLabel")}
                  />
                </Field>
              )}
              {mode !== "none" && (
                <div style={{ marginTop: 12 }}>
                  <Button onClick={submit} disabled={busy}>
                    {mode === "file" ? t("ctrFile") : t("ctrExempt")}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Drawer>
  );
}
