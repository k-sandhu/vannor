import { useTranslation } from "react-i18next";
import { roles } from "../auth";
import { Card, EmptyState, SectionHeader } from "../components/ui";
import { IconChart, IconGlobe, IconShield } from "../components/icons";

/** Base URL of the self-hosted Metabase (link-out target). DEV ONLY default;
 *  set VITE_METABASE_URL for any non-localhost deployment. Read the same way as
 *  VITE_GATEWAY_URL / VITE_KEYCLOAK_URL (see vite-env.d.ts). */
export function metabaseUrl(): string {
  return (import.meta.env.VITE_METABASE_URL || "http://localhost:3000").replace(/\/+$/, "");
}

/** The starter dashboard(s) authored by `scripts/metabase_provision.py`
 *  (ADR 0013). This list mirrors the provisioner — the UI link-out and the
 *  REST provisioning are the matched source-of-truth pair (no gateway endpoint
 *  enumerates Metabase content; surfacing it would mean embedding, which is a
 *  paid Metabase feature we deliberately avoid).
 *
 *  `path` is the Metabase route appended to the base URL. The executive
 *  dashboard is the first/only one provisioned on a fresh instance, so it
 *  resolves at `/dashboard/1`; `questionKeys` name the questions it contains. */
export const BI_DASHBOARDS = [
  {
    titleKey: "biDashExecTitle",
    descKey: "biDashExecDesc",
    path: "/dashboard/1",
    questionKeys: ["biQScreening", "biQCases", "biQAlerts", "biQRisk"] as const,
  },
] as const;

/** Executive BI (Module G, issue #34). Admin-gated surface that links out to
 *  the self-hosted Metabase for deep, ad-hoc dashboards. We deliberately
 *  link-out (new tab) rather than embed: signed/static embedding is a paid
 *  Metabase feature and Metabase OSS is AGPL — see ADR 0013 / docs/LICENSING.md. */
export function BI() {
  const { t } = useTranslation();
  const isAdmin = roles().includes("admin");
  const base = metabaseUrl();

  if (!isAdmin) {
    return (
      <div>
        <SectionHeader title={t("biTitle")} subtitle={t("biSubtitle")} />
        <Card className="card-b">
          <EmptyState icon={<IconShield className="h-8 w-8" />} message={t("adminOnly")} />
        </Card>
      </div>
    );
  }

  return (
    <div>
      <SectionHeader title={t("biTitle")} subtitle={t("biSubtitle")} />

      <div className="note" style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 14 }}>
        <IconGlobe />
        <span>{t("biLinkOutNote")}</span>
      </div>

      <div className="grid gap-3" style={{ display: "grid", gap: 12 }}>
        {BI_DASHBOARDS.map((d) => (
          <Card key={d.path}>
            <div className="card-h" style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 8,
                  display: "grid",
                  placeItems: "center",
                  flexShrink: 0,
                  background: "var(--brand-soft)",
                  color: "var(--brand)",
                }}
              >
                <IconChart />
              </span>
              <div className="min-w-0">
                <div className="ct">{t(d.titleKey)}</div>
                <div className="muted" style={{ fontSize: 13 }}>
                  {t(d.descKey)}
                </div>
              </div>
            </div>
            <div className="card-b" style={{ display: "grid", gap: 12 }}>
              <div className="row wrap" style={{ gap: 6 }}>
                {d.questionKeys.map((q) => (
                  <span key={q} className="pill gray" style={{ fontSize: 11 }}>
                    {t(q)}
                  </span>
                ))}
              </div>
              <div className="row" style={{ gap: 10, alignItems: "center" }}>
                <a
                  className="btn primary"
                  href={`${base}${d.path}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ textDecoration: "none" }}
                >
                  <IconGlobe />
                  {t("biOpenInMetabase")}
                </a>
                <span className="muted" style={{ fontSize: 12 }}>
                  {t("biOpensNewTab")}
                </span>
              </div>
            </div>
          </Card>
        ))}
      </div>

      <p className="muted" style={{ fontSize: 12, marginTop: 14 }}>
        {t("biProvisionNote")}
      </p>
    </div>
  );
}
