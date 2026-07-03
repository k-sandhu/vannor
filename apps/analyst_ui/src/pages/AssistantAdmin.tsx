import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { roles, username } from "../auth";
import {
  getAssistantConfig,
  getAssistantHealth,
  listAssistantActions,
  setAssistantConfig,
  testAssistantModel,
  type AssistantAction,
  type AssistantConfig,
  type AssistantHealth,
  type AssistantTestResult,
} from "../api";
import { useToast } from "../components/Toast";
import { DataState } from "../components/DataState";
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
import { IconShield, IconSparkle } from "../components/icons";

/** Outcome → pill tone for the activity table (ok green / refused amber / error red). */
const ACTION_TONE: Record<AssistantAction["status"], string> = {
  ok: "green",
  refused: "amber",
  error: "red",
};

/** Model ids offered as quick picks; the field accepts any id the configured
 *  OpenAI-compatible endpoint understands (free text + datalist). */
const SUGGESTED_MODELS = [
  "anthropic/claude-haiku-4.5",
  "anthropic/claude-sonnet-4.5",
  "openai/gpt-4o-mini",
  "meta-llama/llama-3.3-70b-instruct",
  "qwen/qwen-2.5-72b-instruct",
];

/** Admin page for the conversational assistant (ADR 0012): runtime model id +
 *  enabled flag. The provider API key is deliberately NOT entered here — it is
 *  env-only on the gateway (OPENROUTER_API_KEY) and never stored in the DB. */
export function AssistantAdmin() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const isAdmin = roles().includes("admin");
  const me = username();

  const [config, setConfig] = useState<AssistantConfig | null>(null);
  const [model, setModel] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AssistantTestResult | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    getAssistantConfig()
      .then((c) => {
        setConfig(c);
        setModel(c.model);
        setEnabled(c.enabled);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [isAdmin]);

  if (!isAdmin) {
    return (
      <div>
        <SectionHeader title={t("assistantAdminTitle")} subtitle={t("assistantAdminSubtitle")} />
        <Card className="card-b">
          <EmptyState icon={<IconShield className="h-8 w-8" />} message={t("adminOnly")} />
        </Card>
      </div>
    );
  }

  // A valid OpenAI/OpenRouter model id has no whitespace — catch a paste/typo
  // before it is saved (and before a user discovers it by opening the chat).
  const modelInvalid = (id: string) => /\s/.test(id);

  async function save() {
    const id = model.trim();
    if (!id || busy) return;
    if (modelInvalid(id)) {
      setError(t("assistantModelInvalid"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await setAssistantConfig({ model: id, enabled });
      setConfig(next);
      setModel(next.model);
      setEnabled(next.enabled);
      setTestResult(null);
      toast(t("assistantSavedToast"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  // Ping the provider with the entered model id so a typo / bad key surfaces here,
  // not when an analyst opens the chat (#151 / BF-24).
  async function test() {
    const id = model.trim();
    if (!id || testing) return;
    if (modelInvalid(id)) {
      setError(t("assistantModelInvalid"));
      return;
    }
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      setTestResult(await testAssistantModel(id));
    } catch (e) {
      setTestResult({ ok: false, model: id, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div>
      <SectionHeader title={t("assistantAdminTitle")} subtitle={t("assistantAdminSubtitle")} />

      <Card>
        <div className="card-b" style={{ display: "grid", gap: 14, maxWidth: 560 }}>
          {config && (
            <div className="note" style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <IconSparkle />
              <span>
                {config.available
                  ? t("assistantStatusReady", { model: config.model })
                  : config.enabled
                    ? t("assistantStatusNoKey")
                    : t("assistantStatusDisabled")}
              </span>
            </div>
          )}
          {error && (
            <p className="note" style={{ color: "var(--red)" }}>
              {error}
            </p>
          )}

          <Field label={t("assistantEnabledLabel")}>
            <Segmented
              value={enabled ? "on" : "off"}
              onChange={(v) => setEnabled(v === "on")}
              options={[
                { value: "on", label: t("assistantOn") },
                { value: "off", label: t("assistantOff") },
              ]}
              ariaLabel={t("assistantEnabledLabel")}
            />
          </Field>

          <Field label={t("assistantModelLabel")} hint={t("assistantModelHint")}>
            <input
              className={fieldClass}
              list="assistant-model-suggestions"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              aria-label={t("assistantModelLabel")}
            />
            <datalist id="assistant-model-suggestions">
              {SUGGESTED_MODELS.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </Field>

          <div className="row" style={{ gap: 10, alignItems: "center" }}>
            <Button variant="primary" onClick={save} disabled={busy || !model.trim()}>
              {t("assistantSave")}
            </Button>
            <Button variant="ghost" onClick={test} disabled={testing || !model.trim()}>
              {testing ? t("assistantTesting") : t("assistantTest")}
            </Button>
            {config?.updatedBy && config.updatedTs ? (
              <span className="muted" style={{ fontSize: 12 }}>
                {t("assistantUpdatedBy", {
                  name: config.updatedBy === me ? `${config.updatedBy} (${t("userItsYou")})` : config.updatedBy,
                })}{" "}
                <AgeBadge ts={config.updatedTs} />
              </span>
            ) : null}
          </div>

          {testResult && (
            <p
              className={`note ${testResult.ok ? "green" : "red"}`}
              role="status"
              style={{ display: "flex", alignItems: "center", gap: 8 }}
            >
              <IconSparkle />
              <span>
                {testResult.ok
                  ? t("assistantTestOk", { ms: testResult.latencyMs ?? 0 })
                  : t("assistantTestFail", { error: testResult.error ?? "" })}
              </span>
            </p>
          )}

          <p className="muted" style={{ fontSize: 12 }}>
            {t("assistantKeyNote")}
          </p>
        </div>
      </Card>

      <AssistantActivity />
    </div>
  );
}

/** "Assistant activity" card (issue #272): a one-line operational health summary
 *  plus a table of recent tool actions (actor, tool, outcome pill, age). The
 *  gateway returns a privacy-safe projection — no chat content or tool args, so
 *  nothing PII-bearing renders here. Wrapped in DataState for load/error/empty. */
function AssistantActivity() {
  const { t } = useTranslation();
  const [health, setHealth] = useState<AssistantHealth | null>(null);
  const [actions, setActions] = useState<AssistantAction[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setError(null);
    Promise.all([getAssistantHealth(), listAssistantActions(50)])
      .then(([h, a]) => {
        setHealth(h);
        setActions(a);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  return (
    <Card className="mt-4">
      <div className="card-h">
        <div className="pt">{t("assistantActivityTitle")}</div>
        <div className="pd">{t("assistantActivitySubtitle")}</div>
      </div>
      <div className="card-b" style={{ display: "grid", gap: 12 }}>
        <DataState loading={loading} error={error} onRetry={load} empty={!actions}>
          {health && (
            <p className="statline" role="status" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span className={`pill ${health.available ? "green" : "red"}`}>
                {health.available ? t("assistantHealthAvailable") : t("assistantHealthUnavailable")}
              </span>
              {health.total24H > 0 ? (
                <>
                  <span>{t("assistantHealth24h", { total: health.total24H, errors: health.error24H })}</span>
                  {health.lastOkTs ? (
                    <span className="muted" style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                      {t("assistantHealthLastOk")} <AgeBadge ts={health.lastOkTs} />
                    </span>
                  ) : null}
                </>
              ) : (
                <span className="muted">{t("assistantHealthNoCalls")}</span>
              )}
            </p>
          )}

          {actions && actions.length === 0 ? (
            <EmptyState icon={<IconSparkle />} message={t("assistantActionsEmpty")} compact />
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>{t("assistantActionsActor")}</th>
                  <th>{t("assistantActionsTool")}</th>
                  <th>{t("assistantActionsStatus")}</th>
                  <th>{t("assistantActionsWhen")}</th>
                </tr>
              </thead>
              <tbody>
                {(actions ?? []).map((a) => (
                  <tr key={a.id}>
                    <td>{a.actor}</td>
                    <td className="mono">{a.tool}</td>
                    <td>
                      <span className={`pill ${ACTION_TONE[a.status]}`}>
                        {a.status === "ok"
                          ? t("assistantStatusOk")
                          : a.status === "refused"
                            ? t("assistantStatusRefused")
                            : t("assistantStatusError")}
                      </span>
                      {a.errorClass ? (
                        <span className="muted mono" style={{ marginInlineStart: 6, fontSize: 11 }}>
                          {a.errorClass}
                        </span>
                      ) : null}
                    </td>
                    <td>
                      <AgeBadge ts={a.ts} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </DataState>
      </div>
    </Card>
  );
}
