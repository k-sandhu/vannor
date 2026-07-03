import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { roles } from "../auth";
import { getSystemHealth, type DependencyHealth, type SystemHealth } from "../api";
import { DataState } from "../components/DataState";
import { Card, EmptyState, FreshnessStamp, SectionHeader } from "../components/ui";
import { IconCheck, IconAlert, IconShield } from "../components/icons";

/** A dependency status → pill/dot tone. `ok` green, `degraded` amber, `down` red. */
const STATUS_TONE: Record<string, string> = {
  ok: "green",
  degraded: "amber",
  down: "red",
};

/** i18n key per status, for both the dependency dot label and the overall banner. */
const STATUS_LABEL: Record<string, string> = {
  ok: "sysHealthStatusOk",
  degraded: "sysHealthStatusDegraded",
  down: "sysHealthStatusDown",
};

/** Friendly, localized name per dependency id (the gateway returns stable ids). */
const DEP_LABEL: Record<string, string> = {
  database: "sysHealthDepDatabase",
  yente: "sysHealthDepYente",
  elasticsearch: "sysHealthDepElasticsearch",
  minio: "sysHealthDepMinio",
  keycloak: "sysHealthDepKeycloak",
  assistant: "sysHealthDepAssistant",
  migrations: "sysHealthDepMigrations",
};

/** A status token → its CSS colour var (themed in index.css, light + dark). */
const STATUS_COLOR: Record<string, string> = {
  ok: "var(--green)",
  degraded: "var(--amber)",
  down: "var(--red)",
};

function StatusDot({ status }: { status: string }) {
  return (
    <span
      className="pdot"
      aria-hidden="true"
      style={{ background: STATUS_COLOR[status] ?? "var(--ink-3)" }}
    />
  );
}

/** One dependency card: a colored status dot + name, the status pill, latency,
 *  and the human detail line the gateway provides. */
function DependencyCard({ dep }: { dep: DependencyHealth }) {
  const { t } = useTranslation();
  const tone = STATUS_TONE[dep.status] ?? "gray";
  const name = DEP_LABEL[dep.name] ? t(DEP_LABEL[dep.name]) : dep.name;
  return (
    <Card>
      <div className="card-b" style={{ display: "grid", gap: 8 }}>
        <div className="row" style={{ alignItems: "center", gap: 8, justifyContent: "space-between" }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
            <StatusDot status={dep.status} />
            {name}
          </span>
          <span className="row" style={{ alignItems: "center", gap: 8 }}>
            {dep.latencyMs != null && (
              <span className="muted" style={{ fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
                {t("sysHealthLatency", { ms: Math.round(dep.latencyMs) })}
              </span>
            )}
            <span className={`pill ${tone}`}>{t(STATUS_LABEL[dep.status] ?? "sysHealthStatusDown")}</span>
          </span>
        </div>
        <p className="muted" style={{ fontSize: 12, margin: 0 }}>
          {dep.detail}
        </p>
      </div>
    </Card>
  );
}

/** Admin: system & dependency health dashboard (issue #38, audit §5.2 / Track A).
 *
 *  Operator's view of "is everything up?" — a status card per dependency (DB,
 *  yente, Elasticsearch, MinIO, Keycloak/JWKS, assistant provider, migration
 *  head), each with a green/amber/red dot, latency and a detail line, plus an
 *  overall banner (worst dependency) and a Refresh control. The gateway's probe
 *  is best-effort and never 500s, so a down dependency renders as a red card —
 *  not an error state. */
export function SystemHealth() {
  const { t } = useTranslation();
  const isAdmin = roles().includes("admin");

  const [health, setHealth] = useState<SystemHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    return getSystemHealth()
      .then((h) => setHealth(h))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    void load();
  }, [isAdmin, load]);

  if (!isAdmin) {
    return (
      <div>
        <SectionHeader title={t("sysHealthTitle")} subtitle={t("sysHealthSubtitle")} />
        <Card className="card-b">
          <EmptyState icon={<IconShield className="h-8 w-8" />} message={t("adminOnly")} />
        </Card>
      </div>
    );
  }

  const overall = health?.overall ?? "ok";
  const overallTone = STATUS_TONE[overall] ?? "gray";

  return (
    <div>
      <SectionHeader
        title={t("sysHealthTitle")}
        subtitle={t("sysHealthSubtitle")}
        action={
          <FreshnessStamp ts={health?.checkedTs ?? null} onRefresh={load} busy={loading} />
        }
      />

      <DataState loading={loading} error={error} onRetry={load} empty={health == null}>
        {health && (
          <div style={{ display: "grid", gap: 14 }}>
            {/* Overall banner — the worst dependency, so the headline reads at a glance. */}
            <Card>
              <div className="card-b">
                <p
                  className={`note ${overallTone === "red" ? "red" : overallTone === "amber" ? "amber" : "green"}`}
                  role={overall === "down" ? "alert" : "status"}
                  style={{ display: "flex", alignItems: "center", gap: 8 }}
                >
                  {overall === "ok" ? <IconCheck /> : <IconAlert />}
                  <span>
                    {overall === "ok"
                      ? t("sysHealthOverallOk")
                      : overall === "degraded"
                        ? t("sysHealthOverallDegraded")
                        : t("sysHealthOverallDown")}
                  </span>
                </p>
              </div>
            </Card>

            {/* One card per dependency. */}
            <div style={{ display: "grid", gap: 12 }}>
              {health.dependencies.map((dep) => (
                <DependencyCard key={dep.name} dep={dep} />
              ))}
            </div>

            {/* Honest footnote: this is the deep board; /health/ready stays the
                lightweight unauthenticated probe. */}
            <p className="muted" style={{ fontSize: 12 }}>
              {t("sysHealthNote")}
            </p>
          </div>
        )}
      </DataState>
    </div>
  );
}
