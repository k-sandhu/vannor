import { useMemo, useState, type ChangeEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ingestTransactions, type TransactionInput } from "../api";
import { roles } from "../auth";
import { useToast } from "../components/Toast";
import { Button, Card, EmptyState, Field, SectionHeader, fieldClass } from "../components/ui";
import {
  IconActivity,
  IconAlert,
  IconGlobe,
  IconList,
  IconSearch,
  IconShield,
  IconUpload,
  IconUsers,
} from "../components/icons";
import { jumpTo } from "../lib/jump";
import { useRouter } from "../router";
import type { IngestResult } from "../types";

const KEYCLOAK_URL = import.meta.env.VITE_KEYCLOAK_URL || "http://localhost:8081";

// Worked examples (code stays English/LTR; labels are i18n'd).
const TOKEN_CURL = `curl -s -X POST \\
  ${KEYCLOAK_URL}/realms/aml-demo/protocol/openid-connect/token \\
  -d grant_type=client_credentials \\
  -d client_id=core-ingest \\
  -d client_secret=$CORE_INGEST_CLIENT_SECRET`;

const CUSTOMER_CURL = `curl -s -X POST $GATEWAY/api/customers \\
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\
  -d '{"name":"Sample Customer","schema":"Person","nationality":"gb","branch":"Capital Central"}'`;

const TXN_CURL = `curl -s -X POST $GATEWAY/api/transactions \\
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\
  -d '[{"ref":"CBS-2026-000123","customerId":"CUST-0007","amount":9500,
       "currency":"USD","direction":"credit","channel":"cash"}]'`;

const WATCHLIST_CURL = `curl -s -X POST "$GATEWAY/api/watchlist/import?commit=false" \\
  -H "Authorization: Bearer $TOKEN" \\
  -F "file=@local_watchlist.csv"`;

const SCREEN_CURL = `curl -s -X POST $GATEWAY/api/screen \\
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\
  -d '{"name":"Demo Watchlist Person","entity_schema":"Person","limit":10}'`;

const TXN_SAMPLE = `[
  {"ref":"TX-1001","customerId":"CUST-000001","amount":9000,"direction":"credit","channel":"cash"},
  {"ref":"TX-1002","customerId":"CUST-000001","amount":9200,"direction":"credit","channel":"cash"}
]`;

const SEVERITY_PILL: Record<string, string> = {
  critical: "red",
  high: "amber",
  medium: "blue",
  low: "gray",
};

type Preview = {
  rows: number;
  batch: TransactionInput[];
  errors: string[];
  parseError: string | null;
};

function validateTransactionsJson(raw: string, missing: (row: number, field: string) => string): Preview {
  const text = raw.trim();
  if (!text) return { rows: 0, batch: [], errors: [], parseError: null };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { rows: 0, batch: [], errors: [], parseError: "parse" };
  }
  if (!Array.isArray(parsed)) {
    return { rows: 0, batch: [], errors: [], parseError: "array" };
  }

  const errors: string[] = [];
  parsed.forEach((row, i) => {
    const rec = row && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : null;
    if (!rec) {
      errors.push(missing(i + 1, "object"));
      return;
    }
    if (!String(rec.ref ?? "").trim()) errors.push(missing(i + 1, "ref"));
    if (!String(rec.customerId ?? "").trim()) errors.push(missing(i + 1, "customerId"));
    if (rec.amount == null || rec.amount === "" || Number.isNaN(Number(rec.amount))) {
      errors.push(missing(i + 1, "amount"));
    }
  });

  return { rows: parsed.length, batch: parsed as TransactionInput[], errors, parseError: null };
}

function CodeBlock({ code, label }: { code: string; label: string }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  return (
    <div style={{ marginTop: 10 }}>
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <span className="muted" style={{ fontSize: 11 }}>
          {label}
        </span>
        <Button
          className="sm"
          aria-label={`${t("intCopy")}: ${label}`}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(code);
              toast(t("intCopied"));
            } catch {
              /* clipboard unavailable (e.g. tests) — non-fatal */
            }
          }}
        >
          {t("intCopy")}
        </Button>
      </div>
      <pre
        dir="ltr"
        className="mono"
        style={{
          background: "var(--bg)",
          border: "1px solid var(--line-2)",
          borderRadius: 8,
          padding: "12px 14px",
          fontSize: 11.5,
          lineHeight: 1.55,
          overflowX: "auto",
          whiteSpace: "pre-wrap",
          margin: "6px 0 0",
        }}
      >
        {code}
      </pre>
    </div>
  );
}

function FeedCard({
  icon,
  title,
  endpoint,
  desc,
  facts,
  example,
}: {
  icon: ReactNode;
  title: string;
  endpoint: string;
  desc: string;
  facts: string;
  example: string;
}) {
  const { t } = useTranslation();
  return (
    <Card>
      <div className="card-h">
        {icon}
        <div>
          <div className="ct">{title}</div>
        </div>
      </div>
      <div className="card-b">
        <span className="pill gray mono" dir="ltr" style={{ fontSize: 11 }}>
          {endpoint}
        </span>
        <p style={{ fontSize: 13, margin: "10px 0 4px" }}>{desc}</p>
        <p className="muted mono" dir="ltr" style={{ fontSize: 11, margin: 0 }}>
          {facts}
        </p>
        <CodeBlock code={example} label={t("intExample")} />
      </div>
    </Card>
  );
}

export function Integration() {
  const { t } = useTranslation();
  const isAdmin = roles().includes("admin");

  if (!isAdmin) {
    return (
      <div>
        <SectionHeader title={t("integrationTitle")} subtitle={t("integrationSubtitle")} />
        <EmptyState icon={<IconShield className="h-8 w-8" />} message={t("adminOnly")} />
      </div>
    );
  }

  return (
    <div>
      <SectionHeader title={t("integrationTitle")} subtitle={t("integrationSubtitle")} />

      <div className="note blue" style={{ marginBottom: 16 }}>
        <IconShield />
        <span>{t("intGuideNote")}</span>
      </div>

      <ManualTransactionIngest />

      <div className="responsive-card-grid">
        {/* Auth — humans and machines */}
        <Card>
          <div className="card-h">
            <IconShield />
            <div>
              <div className="ct">{t("intAuthTitle")}</div>
            </div>
          </div>
          <div className="card-b">
            <p style={{ fontSize: 13, marginTop: 0 }}>{t("intAuthHuman")}</p>
            <p style={{ fontSize: 13 }}>{t("intAuthMachine")}</p>
            <CodeBlock code={TOKEN_CURL} label={t("intTokenExample")} />
          </div>
        </Card>

        {/* API reference */}
        <Card>
          <div className="card-h">
            <IconGlobe />
            <div>
              <div className="ct">{t("intApiRefTitle")}</div>
            </div>
          </div>
          <div className="card-b">
            <p style={{ fontSize: 13, marginTop: 0 }}>
              <a className="lnk" href="/api/openapi.json" target="_blank" rel="noreferrer">
                {t("intApiRefOpenApi")}
              </a>
            </p>
            <p className="muted" style={{ fontSize: 13 }}>
              {t("intApiRefSwagger")}
            </p>
            <div className="note" style={{ marginTop: 10 }}>
              <IconShield />
              <span>{t("intNotYetTitle")}: {t("intNotYet")}</span>
            </div>
          </div>
        </Card>

        <FeedCard
          icon={<IconUsers />}
          title={t("intFeedCustomers")}
          endpoint="POST /api/customers"
          desc={t("intFeedCustomersDesc")}
          facts={t("intFeedCustomersFacts")}
          example={CUSTOMER_CURL}
        />
        <FeedCard
          icon={<IconActivity />}
          title={t("intFeedTransactions")}
          endpoint="POST /api/transactions"
          desc={t("intFeedTransactionsDesc")}
          facts={t("intFeedTransactionsFacts")}
          example={TXN_CURL}
        />
        <FeedCard
          icon={<IconList />}
          title={t("intFeedWatchlist")}
          endpoint="POST /api/watchlist/import"
          desc={t("intFeedWatchlistDesc")}
          facts={t("intFeedWatchlistFacts")}
          example={WATCHLIST_CURL}
        />
        <FeedCard
          icon={<IconSearch />}
          title={t("intFeedScreening")}
          endpoint="POST /api/screen"
          desc={t("intFeedScreeningDesc")}
          facts={t("intFeedScreeningFacts")}
          example={SCREEN_CURL}
        />
      </div>
    </div>
  );
}

function ManualTransactionIngest() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { navigate } = useRouter();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<IngestResult | null>(null);

  const preview = useMemo(
    () => validateTransactionsJson(text, (row, field) => t("intManualMissing", { row, field })),
    [text, t],
  );
  const ready = preview.batch.length > 0 && !preview.parseError && preview.errors.length === 0;

  async function chooseFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setText(await file.text());
      setResult(null);
    } catch {
      toast(t("intManualFileError"), "error");
    }
  }

  async function submit() {
    if (!ready) return;
    setBusy(true);
    try {
      const res = await ingestTransactions(preview.batch);
      setResult(res);
      const ctr = res.ctrReports ?? 0;
      const summary = t("txnIngestSummary", {
        stored: res.stored,
        duplicates: res.duplicates,
        unmatched: res.unmatched,
        alerts: res.alertsCreated,
      });
      // A CTR is a filing obligation — call it out and lift the toast tone.
      toast(
        ctr > 0 ? `${summary} · ${t("txnCtrRaised", { count: ctr })}` : summary,
        res.alertsCreated > 0 || ctr > 0 ? "info" : "success",
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : "Ingest failed", "error");
    } finally {
      setBusy(false);
    }
  }

  function openAlert(id: string) {
    jumpTo(navigate, "alerts", id);
  }

  return (
    <Card className="mb-4">
      <div className="card-h">
        <IconUpload />
        <div>
          <div className="ct">{t("intManualTitle")}</div>
        </div>
      </div>
      <div className="card-b">
        <p style={{ fontSize: 13, margin: "0 0 10px" }}>{t("intManualIntro")}</p>
        <div className="row wrap" style={{ alignItems: "flex-end", gap: 12 }}>
          <div style={{ flex: "1 1 460px" }}>
            <Field label={t("intManualJsonLabel")}>
              <textarea
                className={fieldClass}
                style={{ minHeight: 130, fontFamily: "var(--mono)", fontSize: 12 }}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setResult(null);
                }}
                placeholder={TXN_SAMPLE}
                aria-label={t("intManualJsonLabel")}
              />
            </Field>
          </div>
          <div style={{ minWidth: 220 }}>
            <Field label={t("intManualFileLabel")}>
              <input className={fieldClass} type="file" accept=".json,application/json" onChange={(e) => void chooseFile(e)} />
            </Field>
            <Button variant="primary" onClick={() => void submit()} disabled={!ready || busy}>
              <IconActivity />
              {busy ? t("txnIngesting") : t("intManualRun")}
            </Button>
          </div>
        </div>

        <div className={`note ${preview.errors.length || preview.parseError ? "" : "blue"}`} style={{ marginTop: 12 }}>
          <IconAlert />
          <div>
            {preview.parseError ? (
              <b>{t("intManualParseError")}</b>
            ) : ready ? (
              <b>{t("intManualRowsReady", { count: preview.rows })}</b>
            ) : preview.rows > 0 ? (
              <b>{t("intManualRowsParsed", { count: preview.rows })}</b>
            ) : (
              <b>{t("intManualEmpty")}</b>
            )}
            {preview.errors.length > 0 && (
              <ul style={{ margin: "6px 0 0 18px" }}>
                {preview.errors.slice(0, 8).map((err) => (
                  <li key={err}>{err}</li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {result && (
          <div className="note blue" style={{ marginTop: 12 }}>
            <IconAlert />
            <div style={{ flex: 1 }}>
              <b>
                {t("txnIngestSummary", {
                  stored: result.stored,
                  duplicates: result.duplicates,
                  unmatched: result.unmatched,
                  alerts: result.alertsCreated,
                })}
              </b>
              {(result.ctrReports ?? 0) > 0 && (
                <div className="statline" style={{ marginTop: 8 }}>
                  <span className="pill amber">{t("txnCtrRaised", { count: result.ctrReports })}</span>
                  <button type="button" className="lnk" onClick={() => navigate("ctr")}>
                    {t("txnViewCtr")}
                  </button>
                </div>
              )}
              {result.alerts.length > 0 && (
                <div style={{ marginTop: 8 }}>
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("txnAlertsRaised")}</div>
                  <ul>
                    {result.alerts.map((a) => (
                      <li key={a.id} className="statline">
                        <button type="button" className="lnk miniid" onClick={() => openAlert(a.id)}>
                          {a.ref}
                        </button>
                        <span className="flex-1">{t(`alTypology_${a.typology}` as const, a.typology)}</span>
                        <span className={`pill ${SEVERITY_PILL[a.severity] ?? "gray"}`}>
                          {t(`alSeverity_${a.severity}` as const, a.severity)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}
