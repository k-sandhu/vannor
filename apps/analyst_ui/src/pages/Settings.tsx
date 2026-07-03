import { useTranslation } from "react-i18next";
import { roles, username } from "../auth";
import { useConfirm } from "../components/ConfirmDialog";
import { LanguageToggle } from "../components/LanguageToggle";
import { IconAlert, IconSettings, IconShield, IconList } from "../components/icons";
import { Button, Card, Field, SectionHeader, fieldClass } from "../components/ui";
import { useToast } from "../components/Toast";
import { useStore } from "../store";
import { ENTITY_TYPES, type ThemePref } from "../types";

const THEME_OPTIONS: ThemePref[] = ["light", "system", "dark"];

export function Settings() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const { settings, updateSettings, resetSettings } = useStore();

  // Keep medium below high so the bands stay ordered.
  const high = Math.round(settings.highThreshold * 100);
  const medium = Math.round(settings.mediumThreshold * 100);

  return (
    <div>
      <SectionHeader title={t("settingsTitle")} subtitle={t("settingsSubtitle")} />

      <div className="responsive-card-grid">
        {/* Screening defaults */}
        <Card>
          <div className="card-h">
            <IconList />
            <div>
              <div className="ct">{t("screeningDefaults")}</div>
            </div>
          </div>
          <div className="card-b">
            {/* Coverage is fixed: the gateway always screens all lists and
                ignores any narrower dataset (BF-22 / issue #149). There is no
                dataset chooser — a narrower diagnostic screen is a separate,
                admin-only path. */}
            <div className="note blue" style={{ marginBottom: 16 }}>
              <IconShield />
              <span>{t("coverageFixedNote")}</span>
            </div>
            <Field label={t("entityType")}>
              <select
                className={fieldClass}
                value={settings.defaultEntityType}
                onChange={(e) => updateSettings({ defaultEntityType: e.target.value })}
              >
                {ENTITY_TYPES.map((v) => (
                  <option key={v} value={v}>
                    {t(`entity_${v}`)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t("limit")}>
              <input
                type="number"
                min={1}
                max={50}
                className={fieldClass}
                value={settings.defaultLimit}
                onChange={(e) =>
                  updateSettings({
                    defaultLimit: Math.max(1, Math.min(50, Number(e.target.value) || 1)),
                  })
                }
              />
            </Field>
          </div>
        </Card>

        {/* Risk thresholds */}
        <Card>
          <div className="card-h">
            <IconShield />
            <div>
              <div className="ct">{t("riskThresholds")}</div>
            </div>
          </div>
          <div className="card-b">
            <div className="note blue" style={{ marginBottom: 16 }}>
              <IconAlert />
              <span>{t("thresholdHint")}</span>
            </div>

            {/* High threshold slider */}
            <div style={{ marginBottom: 16 }}>
              <div className="between" style={{ marginBottom: 6 }}>
                <span style={{ fontWeight: 600, fontSize: 13, color: "var(--red)" }}>
                  {t("risk_high")}
                </span>
                <span
                  className="tabular-nums"
                  style={{ fontSize: 13, color: "var(--ink-2)", fontVariantNumeric: "tabular-nums" }}
                >
                  ≥ {high}%
                </span>
              </div>
              <input
                type="range"
                min={50}
                max={100}
                value={high}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  updateSettings({
                    highThreshold: v / 100,
                    mediumThreshold: Math.min(settings.mediumThreshold, (v - 1) / 100),
                  });
                }}
                style={{ width: "100%", accentColor: "var(--red)" }}
              />
            </div>

            {/* Medium threshold slider */}
            <div style={{ marginBottom: 20 }}>
              <div className="between" style={{ marginBottom: 6 }}>
                <span style={{ fontWeight: 600, fontSize: 13, color: "var(--amber)" }}>
                  {t("risk_medium")}
                </span>
                <span
                  className="tabular-nums"
                  style={{ fontSize: 13, color: "var(--ink-2)", fontVariantNumeric: "tabular-nums" }}
                >
                  ≥ {medium}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={Math.max(0, high - 1)}
                value={medium}
                onChange={(e) => updateSettings({ mediumThreshold: Number(e.target.value) / 100 })}
                style={{ width: "100%", accentColor: "var(--amber)" }}
              />
            </div>
          </div>
        </Card>

        {/* Account */}
        <Card>
          <div className="card-h">
            <IconSettings />
            <div>
              <div className="ct">{t("account")}</div>
            </div>
          </div>
          <div className="card-b">
            <dl className="kv-list">
              <dt>{t("signedInAs")}</dt>
              <dd>{username()}</dd>
              <dt>{t("role")}</dt>
              <dd>{roles().join(", ") || "—"}</dd>
              <dt>{t("language")}</dt>
              <dd>
                <LanguageToggle />
              </dd>
            </dl>
          </div>
        </Card>

        {/* Preferences (appearance + reset) */}
        <Card>
          <div className="card-h">
            <IconAlert />
            <div>
              <div className="ct">{t("dataManagement")}</div>
            </div>
          </div>
          <div className="card-b">
            <div className="field">
              <span className="lbl">{t("theme")}</span>
              <div className="seg">
                {THEME_OPTIONS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={settings.theme === m ? "on" : ""}
                    aria-pressed={settings.theme === m}
                    onClick={() => updateSettings({ theme: m })}
                  >
                    {t(`theme_${m}`)}
                  </button>
                ))}
              </div>
            </div>
            <div className="note" style={{ marginBottom: 16 }}>
              <IconAlert />
              <span>{t("dataHint")}</span>
            </div>
            <Button
              variant="danger"
              onClick={async () => {
                const ok = await confirm({
                  title: t("resetDefaults"),
                  message: t("resetConfirm"),
                  confirmLabel: t("resetDefaults"),
                  danger: true,
                });
                if (!ok) return;
                resetSettings();
                toast(t("settingsReset"));
              }}
            >
              {t("resetDefaults")}
            </Button>
          </div>
        </Card>
      </div>

      {confirmDialog}
    </div>
  );
}
