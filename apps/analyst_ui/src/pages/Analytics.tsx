import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getAnalytics, type AnalyticsSummary } from "../api";
import { Bars, Donut } from "../components/Charts";
import { DataState } from "../components/DataState";
import { IconAlert, IconChart, IconFolder, IconSearch, IconShield } from "../components/icons";
import { Card, KpiCard, SectionHeader, StatusPill } from "../components/ui";
import { ACTIVE_CASE_FILTER, activeCaseCountFromStatusCounts } from "../lib/cases";
import { hashParam } from "../lib/route";
import { riskColor } from "../lib/risk";
import { useRouter } from "../router";
import { CASE_STATUSES } from "../types";

const WINDOWS = [7, 14, 30, 90];

function initialDays(): number {
  const raw = Number(hashParam("days"));
  return WINDOWS.includes(raw) ? raw : 30;
}

export function Analytics() {
  const { t } = useTranslation();
  const { navigate } = useRouter();
  const [days, setDays] = useState(initialDays);
  const [summary, setSummary] = useState<AnalyticsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function load(d: number) {
    setLoading(true);
    setError(null);
    try {
      setSummary(await getAnalytics(d));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load analytics");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(days);
  }, [days]);

  function chooseWindow(d: number) {
    setDays(d);
    navigate("analytics", { days: d });
  }

  const activity = useMemo(
    () =>
      (summary?.activity ?? []).map((p) => ({
        label: String(Number(p.date.slice(8, 10))),
        value: p.count,
        title: p.date,
      })),
    [summary],
  );

  const a = summary;
  const flagRate = a && a.screens > 0 ? Math.round((a.highRisk / a.screens) * 100) : 0;
  const activeOpenCases = a ? activeCaseCountFromStatusCounts(a.casesByStatus, a.openCases) : 0;
  const maxCases = a ? Math.max(1, ...Object.values(a.casesByStatus)) : 1;

  return (
    <div>
      <SectionHeader
        title={t("analyticsTitle")}
        subtitle={t("analyticsSubtitle")}
        action={
          <div className="seg">
            {WINDOWS.map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => chooseWindow(d)}
                className={d === days ? "on" : ""}
              >
                {t("windowDays", { days: d })}
              </button>
            ))}
          </div>
        }
      />

      <DataState loading={loading} error={error} onRetry={() => load(days)} empty={!a}>
        {a && (
          <>
            {/* KPIs */}
            <div className="kpis" style={{ marginBottom: 16 }}>
              <KpiCard
                label={t("screensInWindow")}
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
                label={t("flagRate")}
                value={`${flagRate}%`}
                tone={flagRate > 0 ? "red" : "brand"}
                icon={<IconAlert />}
                onClick={() => navigate("history", { outcome: "hits", risk: "high" })}
              />
              <KpiCard
                label={t("kpiOpenCases")}
                value={activeOpenCases}
                tone={activeOpenCases > 0 ? "amber" : "brand"}
                icon={<IconFolder />}
                onClick={() => navigate("cases", { status: ACTIVE_CASE_FILTER })}
              />
            </div>

            <div className="row wrap" style={{ marginBottom: 16 }}>
              {/* Risk distribution */}
              <Card className="flex-1">
                <div className="card-h">
                  <IconShield />
                  <span className="ct">{t("riskDistribution")}</span>
                </div>
                <div className="card-b">
                  <Donut
                    ariaLabel={t("riskDistribution")}
                    centerLabel={t("screensInWindow")}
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

              {/* Activity */}
              <Card className="flex-1">
                <div className="card-h">
                  <IconChart />
                  <span className="ct">{t("activityTitle")}</span>
                </div>
                <div className="card-b">
                  <Bars data={activity} ariaLabel={t("activityTitle")} />
                </div>
              </Card>
            </div>

            {/* Case pipeline */}
            <Card>
              <div className="card-h">
                <IconFolder />
                <span className="ct">{t("casesPipeline")}</span>
              </div>
              <div className="card-b">
                {CASE_STATUSES.map((s) => {
                  const count = a.casesByStatus[s] ?? 0;
                  return (
                    <button
                      key={s}
                      type="button"
                      className="statline"
                      title={`${t(`status_${s}`)}: ${count}`}
                      onClick={() => navigate("cases", { status: s })}
                    >
                      <span style={{ width: 120, flexShrink: 0 }}>
                        <StatusPill status={s} />
                      </span>
                      <span
                        className="flex-1"
                        style={{
                          height: 8,
                          background: "var(--line)",
                          borderRadius: 6,
                          overflow: "hidden",
                        }}
                      >
                        <span
                          style={{
                            display: "block",
                            height: "100%",
                            borderRadius: 6,
                            background: "var(--brand)",
                            opacity: 0.7,
                            width: `${(count / maxCases) * 100}%`,
                          }}
                        />
                      </span>{" "}
                      <span className="sv">{count}</span>
                    </button>
                  );
                })}
              </div>
            </Card>
          </>
        )}
      </DataState>
    </div>
  );
}
