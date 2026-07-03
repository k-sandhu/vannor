import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { listAlerts, listCustomers } from "../api";
import { roles } from "../auth";
import { Bars, Donut } from "../components/Charts";
import { DataState } from "../components/DataState";
import { IconAlert, IconCheck, IconFolder, IconSearch, IconShield, IconUsers } from "../components/icons";
import {
  AgeBadge,
  Button,
  Card,
  EmptyState,
  FreshnessStamp,
  KpiCard,
  RiskBadge,
  SectionHeader,
  StatusPill,
  fieldClass,
} from "../components/ui";
import { ACTIVE_CASE_FILTER, activeCaseCountFromStatusCounts, isActiveCaseStatus } from "../lib/cases";
import { pct, relativeTime } from "../lib/format";
import { jumpTo } from "../lib/jump";
import { setPrefill } from "../lib/prefill";
import { riskColor } from "../lib/risk";
import { useRouter } from "../router";
import { useStore } from "../store";
import type { AlertRecord, CaseRecord, CustomerRecord } from "../types";

const OVERDUE_MS = 72 * 3_600_000;

function isManager(): boolean {
  return roles().some((r) => r === "manager_l2" || r === "admin");
}

export function Dashboard() {
  const { t } = useTranslation();
  const { analytics, history, cases, loading, error, lastLoaded, refresh } = useStore();
  const { navigate } = useRouter();
  const manager = isManager();
  const [quick, setQuick] = useState("");
  const [criticalAlerts, setCriticalAlerts] = useState<AlertRecord[]>([]);
  const [pendingCustomers, setPendingCustomers] = useState<CustomerRecord[]>([]);

  const activity = useMemo(
    () =>
      (analytics?.activity ?? []).map((p) => ({
        label: String(Number(p.date.slice(8, 10))),
        value: p.count,
        title: p.date,
      })),
    [analytics],
  );

  function quickScreen() {
    if (!quick.trim()) return;
    setPrefill({ name: quick.trim() });
    navigate("screening");
  }

  const a = analytics;
  const activeOpenCases = a ? activeCaseCountFromStatusCounts(a.casesByStatus, a.openCases) : 0;
  const empty = !!a && a.screens === 0 && cases.length === 0;
  const overdueCases = useMemo(
    () =>
      cases
        .filter((c) => isActiveCaseStatus(c.status) && Date.now() - c.updatedTs >= OVERDUE_MS)
        .sort((a, b) => a.updatedTs - b.updatedTs)
        .slice(0, 5),
    [cases],
  );
  const pendingApprovalCases = useMemo(
    () => cases.filter((c) => c.status === "escalated").slice(0, 5),
    [cases],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // The approvals queue is maker-checker work — only managers can act on
        // pending customers, so skip that fetch entirely for other roles.
        const [alerts, customers] = await Promise.all([
          listAlerts({ status: "open", severity: "critical" }),
          manager ? listCustomers({ status: "pending" }) : Promise.resolve([]),
        ]);
        if (cancelled) return;
        setCriticalAlerts(alerts.slice(0, 5));
        setPendingCustomers(customers.slice(0, 5));
      } catch {
        if (!cancelled) {
          setCriticalAlerts([]);
          setPendingCustomers([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <SectionHeader
        title={t("navDashboard")}
        subtitle={t("dashboardSubtitle")}
        action={
          <div className="row" style={{ gap: 12, alignItems: "center" }}>
            <FreshnessStamp ts={lastLoaded} busy={loading} onRefresh={() => void refresh()} />
            <Button variant="primary" onClick={() => navigate("screening")}>
              <IconSearch />
              {t("navScreening")}
            </Button>
          </div>
        }
      />

      <DataState loading={loading} error={error} onRetry={refresh} empty={!a}>
        {a && (
          <>
            {/* KPIs */}
            <div className="kpis" style={{ marginBottom: 16 }}>
              <KpiCard
                label={t("kpiScreens")}
                value={a.screens}
                tone="brand"
                icon={<IconSearch />}
                onClick={() => navigate("history", { source: "all" })}
              />
              <KpiCard
                label={t("kpiHits")}
                value={a.totalCandidates}
                tone="purple"
                icon={<IconShield />}
                onClick={() => navigate("history", { outcome: "hits" })}
              />
              <KpiCard
                label={t("kpiOpenCases")}
                value={activeOpenCases}
                tone="amber"
                icon={<IconFolder />}
                onClick={() => navigate("cases", { status: ACTIVE_CASE_FILTER })}
              />
              <KpiCard
                label={t("kpiHighRisk")}
                value={a.highRisk}
                tone="red"
                icon={<IconAlert />}
                onClick={() => navigate("history", { outcome: "hits", risk: "high" })}
              />
            </div>

            {empty ? (
              <div className="mt-6">
                <EmptyState icon={<IconSearch className="h-8 w-8" />} message={t("noData")} />
                <div className="mt-4 flex justify-center">
                  <Button variant="primary" onClick={() => navigate("screening")}>
                    {t("startScreening")}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {/* Quick screen */}
                <Card className="mb-4 flex flex-wrap items-center gap-3 p-4">
                  <span style={{ fontWeight: 600 }}>{t("navScreening")}</span>
                  <input
                    className={`${fieldClass} max-w-xs flex-1`}
                    value={quick}
                    onChange={(e) => setQuick(e.target.value)}
                    placeholder={t("namePlaceholder")}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") quickScreen();
                    }}
                  />
                  <Button variant="primary" onClick={quickScreen} disabled={!quick.trim()}>
                    <IconSearch />
                    {t("screen")}
                  </Button>
                </Card>

                {/* ADR 0007 roll-ups: customer risk mix + open alerts by typology */}
                <div className="row wrap" style={{ marginBottom: 16, gap: 12 }}>
                  <Card className="flex-1">
                    <div className="card-h">
                      <IconUsers />
                      <span className="ct">{t("customerRiskTitle")}</span>
                      <div className="ch-r">
                        <span className="cs">
                          {t("kpiCustomers")}: {a.customersTotal ?? 0}
                        </span>
                        <button type="button" className="lnk" onClick={() => navigate("customers")}>
                          {t("viewAll")}
                        </button>
                      </div>
                    </div>
                    <div className="card-b">
                      {(
                        [
                          ["high", "var(--red)"],
                          ["medium", "var(--amber)"],
                          ["low", "var(--green)"],
                          ["unscored", "var(--ink-3)"],
                        ] as const
                      ).map(([k, color]) => (
                        <button
                          key={k}
                          type="button"
                          className="statline"
                          title={t("drillIntoList")}
                          onClick={() => navigate("customers", { risk: k })}
                        >
                          <span className="sq" style={{ background: color }} />
                          {/* Explicit space so the accessible name reads "High 4",
                              not "High4" (accname concatenates inline content with
                              no separator; jsdom 29 now matches browsers here). */}
                          {k === "unscored" ? t("custRiskUnscored") : t(`risk_${k}` as const)}{" "}
                          <span className="sv">{(a.customerRisk?.[k] ?? 0).toLocaleString()}</span>
                        </button>
                      ))}
                    </div>
                  </Card>

                  <Card className="flex-1">
                    <div className="card-h">
                      <IconAlert />
                      <span className="ct">{t("alertsByTypologyTitle")}</span>
                      <div className="ch-r">
                        <span className="pill amber">
                          {t("kpiOpenAlerts")}: {a.openAlerts ?? 0}
                        </span>
                        <button type="button" className="lnk" onClick={() => navigate("alerts")}>
                          {t("viewAll")}
                        </button>
                      </div>
                    </div>
                    <div className="card-b">
                      {Object.keys(a.alertsByTypology ?? {}).length === 0 ? (
                        <EmptyState compact icon={<IconCheck className="h-6 w-6" />} message={t("noOpenAlerts")} />
                      ) : (
                        Object.entries(a.alertsByTypology ?? {}).map(([typ, n]) => (
                          <button
                            key={typ}
                            type="button"
                            className="statline"
                            title={t("drillIntoList")}
                            onClick={() => navigate("alerts", { status: "open", typology: typ })}
                          >
                            <span className="sq" style={{ background: "var(--brand)" }} />
                            {t(`alTypology_${typ}` as const, typ)}{" "}
                            <span className="sv">{n}</span>
                          </button>
                        ))
                      )}
                    </div>
                  </Card>
                </div>

                <div className="row wrap" style={{ marginBottom: 16, gap: 12 }}>
                  <QueueCard title={t("criticalAlertsQueue")} icon={<IconAlert />}>
                    {criticalAlerts.length === 0 ? (
                      <EmptyState compact icon={<IconCheck className="h-6 w-6" />} message={t("queueEmpty")} />
                    ) : (
                      criticalAlerts.map((alert) => (
                        <AlertQueueRow key={alert.id} alert={alert} onOpen={() => jumpTo(navigate, "alerts", alert.id, { label: alert.ref })} />
                      ))
                    )}
                  </QueueCard>
                  <QueueCard title={t("overdueCasesQueue")} icon={<IconFolder />}>
                    {overdueCases.length === 0 ? (
                      <EmptyState compact icon={<IconCheck className="h-6 w-6" />} message={t("queueEmpty")} />
                    ) : (
                      overdueCases.map((caseRec) => (
                        <CaseQueueRow key={caseRec.id} caseRec={caseRec} onOpen={() => jumpTo(navigate, "cases", caseRec.id, { label: caseRec.ref })} />
                      ))
                    )}
                  </QueueCard>
                  {/* Approvals are maker-checker work (issue #108): manager-only. */}
                  {manager && (
                    <QueueCard title={t("pendingApprovalsQueue")} icon={<IconUsers />}>
                      {pendingCustomers.length === 0 && pendingApprovalCases.length === 0 ? (
                        <EmptyState compact icon={<IconCheck className="h-6 w-6" />} message={t("queueEmpty")} />
                      ) : (
                        <>
                          {pendingCustomers.map((customer) => (
                            <CustomerQueueRow key={customer.id} customer={customer} onOpen={() => jumpTo(navigate, "customers", customer.id, { label: customer.name })} />
                          ))}
                          {pendingApprovalCases.map((caseRec) => (
                            <CaseQueueRow key={caseRec.id} caseRec={caseRec} onOpen={() => jumpTo(navigate, "cases", caseRec.id, { label: caseRec.ref })} />
                          ))}
                        </>
                      )}
                    </QueueCard>
                  )}
                </div>

                <div className="split">
                  {/* Left column */}
                  <div className="col">
                    <div className="row wrap">
                      <Card className="flex-1">
                        <div className="card-h">
                          <IconShield />
                          <span className="ct">{t("riskDistribution")}</span>
                        </div>
                        <div className="card-b">
                          <Donut
                            ariaLabel={t("riskDistribution")}
                            centerLabel={t("total")}
                            segments={[
                              {
                                value: a.riskDistribution.high,
                                color: riskColor("high"),
                                label: t("risk_high"),
                                title: `${t("risk_high")}: ${a.riskDistribution.high}`,
                                onClick: () => navigate("history", { outcome: "hits", risk: "high" }),
                              },
                              {
                                value: a.riskDistribution.medium,
                                color: riskColor("medium"),
                                label: t("risk_medium"),
                                title: `${t("risk_medium")}: ${a.riskDistribution.medium}`,
                                onClick: () => navigate("history", { outcome: "hits", risk: "medium" }),
                              },
                              {
                                value: a.riskDistribution.low,
                                color: riskColor("low"),
                                label: t("risk_low"),
                                title: `${t("risk_low")}: ${a.riskDistribution.low}`,
                                onClick: () => navigate("history", { outcome: "hits", risk: "low" }),
                              },
                            ]}
                          />
                        </div>
                      </Card>
                      <Card className="flex-1">
                        <div className="card-h">
                          <IconChartInline />
                          <span className="ct">{t("activityTitle")}</span>
                        </div>
                        <div className="card-b">
                          <Bars data={activity} ariaLabel={t("activityTitle")} />
                        </div>
                      </Card>
                    </div>

                    {/* Recent screens */}
                    <Card>
                      <div className="card-h">
                        <IconSearch />
                        <span className="ct">{t("recentScreens")}</span>
                        <div className="ch-r">
                          <button type="button" className="lnk" onClick={() => navigate("history")}>
                            {t("viewAll")}
                          </button>
                        </div>
                      </div>
                      <div className="card-b">
                        {history.length === 0 ? (
                          <EmptyState compact icon={<IconSearch className="h-7 w-7" />} message={t("noData")} />
                        ) : (
                          <ul>
                            {history.slice(0, 6).map((h) => (
                              <li key={h.id}>
                                <button
                                  type="button"
                                  className="statline"
                                  title={t("clickForDetails")}
                                  onClick={() => jumpTo(navigate, "history", h.id, { label: h.query.name })}
                                >
                                  <span className="flex-1 truncate" style={{ fontWeight: 600 }}>
                                    {h.query.name}
                                  </span>
                                  {h.total > 0 ? <RiskBadge level={h.topRisk} /> : null}
                                  <span className="muted tabular-nums" style={{ minWidth: 56, textAlign: "end" }}>
                                    {h.total} {t("hits")}
                                  </span>
                                  <span className="muted mono" style={{ fontSize: 11, minWidth: 56, textAlign: "end" }}>
                                    {relativeTime(h.ts)}
                                  </span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </Card>
                  </div>

                  {/* Right column */}
                  <div className="col">
                    <Card>
                      <div className="card-h">
                        <IconFolder />
                        <span className="ct">{t("recentCases")}</span>
                        <div className="ch-r">
                          <button type="button" className="lnk" onClick={() => navigate("cases")}>
                            {t("viewAll")}
                          </button>
                        </div>
                      </div>
                      <div className="card-b">
                        {cases.length === 0 ? (
                          <EmptyState compact icon={<IconFolder className="h-7 w-7" />} message={t("noCases")} />
                        ) : (
                          <ul>
                            {cases.slice(0, 6).map((c) => (
                              <li key={c.id}>
                                <button
                                  type="button"
                                  className="statline"
                                  title={t("clickForDetails")}
                                  onClick={() => jumpTo(navigate, "cases", c.id, { label: c.ref })}
                                >
                                  <span className="miniid">{c.ref}</span>
                                  <span className="flex-1 truncate" style={{ fontWeight: 600 }}>
                                    {c.subjectName}
                                  </span>
                                  <span className="muted tabular-nums">{pct(c.score)}</span>
                                  <StatusPill status={c.status} />
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </Card>

                    {/* Compact recap for anyone scrolled to the bottom. These
                        restate three top KPIs, so each figure drills into the
                        SAME filtered list its KpiCard opens (issue #158) — no
                        dead-end duplication of clickable numbers. */}
                    <div className="note blue summary-links">
                      <IconShield />
                      <div>
                        <button
                          type="button"
                          className="lnk"
                          title={t("drillIntoList")}
                          onClick={() => navigate("history", { source: "all" })}
                        >
                          <b>{t("kpiScreens")}:</b> {a.screens}
                        </button>
                        {" · "}
                        <button
                          type="button"
                          className="lnk"
                          title={t("drillIntoList")}
                          onClick={() => navigate("cases", { status: ACTIVE_CASE_FILTER })}
                        >
                          <b>{t("kpiOpenCases")}:</b> {activeOpenCases}
                        </button>
                        {" · "}
                        <button
                          type="button"
                          className="lnk"
                          title={t("drillIntoList")}
                          onClick={() => navigate("history", { outcome: "hits", risk: "high" })}
                        >
                          <b>{t("kpiHighRisk")}:</b> {a.highRisk}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </>
            )}
          </>
        )}
      </DataState>
    </div>
  );
}

function QueueCard({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <Card className="flex-1">
      <div className="card-h">
        {icon}
        <span className="ct">{title}</span>
      </div>
      <div className="card-b">{children}</div>
    </Card>
  );
}

function AlertQueueRow({ alert, onOpen }: { alert: AlertRecord; onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button type="button" className="statline" onClick={onOpen} title={t("clickForDetails")}>
      <span className="miniid">{alert.ref}</span>
      <span className="flex-1 truncate" style={{ fontWeight: 600 }}>
        {alert.subjectName || t(`alTypology_${alert.typology}` as const, alert.typology)}
      </span>
      <span className="pill red">{t(`alSeverity_${alert.severity}` as const, alert.severity)}</span>
    </button>
  );
}

function CaseQueueRow({ caseRec, onOpen }: { caseRec: CaseRecord; onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button type="button" className="statline" onClick={onOpen} title={t("clickForDetails")}>
      <span className="miniid">{caseRec.ref}</span>
      <span className="flex-1 truncate" style={{ fontWeight: 600 }}>
        {caseRec.subjectName}
      </span>
      <AgeBadge ts={caseRec.updatedTs} active />
      <StatusPill status={caseRec.status} />
    </button>
  );
}

function CustomerQueueRow({ customer, onOpen }: { customer: CustomerRecord; onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button type="button" className="statline" onClick={onOpen} title={t("clickForDetails")}>
      <span className="miniid">{customer.ref}</span>
      <span className="flex-1 truncate" style={{ fontWeight: 600 }}>
        {customer.name}
      </span>
      <span className="pill amber">{t(`custStatus_${customer.status}` as const, customer.status)}</span>
    </button>
  );
}

/** Small inline bar-chart glyph for the activity card header. */
function IconChartInline() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="18" y1="20" x2="18" y2="10" />
      <line x1="12" y1="20" x2="12" y2="4" />
      <line x1="6" y1="20" x2="6" y2="14" />
    </svg>
  );
}
