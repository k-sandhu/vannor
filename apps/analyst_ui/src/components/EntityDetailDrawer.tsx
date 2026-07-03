import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import type { ScreenHit } from "../api";
import { humanizeKey, pct } from "../lib/format";
import type { RiskLevel } from "../types";
import { Button, Drawer, RiskBadge, RiskSourcePill, TopicPills, type RiskBandSource } from "./ui";
import { ListBadges } from "./ListInfo";
import { IconPlus } from "./icons";
import { useToast } from "./Toast";

// Property keys rendered elsewhere (caption/topics) — hide from the attribute list.
const HIDDEN_PROPS = new Set(["topics", "name", "alias"]);

// Show these informative attributes first, in this order.
const PRIORITY = [
  "birthDate",
  "nationality",
  "country",
  "gender",
  "position",
  "address",
  "idNumber",
  "passportNumber",
  "registrationNumber",
];

function orderedProps(props: Record<string, string[]>): [string, string[]][] {
  const entries = Object.entries(props).filter(
    ([k, v]) => !HIDDEN_PROPS.has(k) && v && v.length > 0,
  );
  entries.sort((a, b) => {
    const ia = PRIORITY.indexOf(a[0]);
    const ib = PRIORITY.indexOf(b[0]);
    if (ia === -1 && ib === -1) return a[0].localeCompare(b[0]);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
  return entries;
}

export function EntityDetailDrawer({
  hit,
  level,
  riskSource = "client",
  existingCaseRef,
  onClose,
  onOpenCase,
  onViewCase,
}: {
  hit: ScreenHit | null;
  level: RiskLevel;
  riskSource?: RiskBandSource;
  existingCaseRef?: string;
  onClose: () => void;
  onOpenCase: (hit: ScreenHit) => void;
  /** With this set, an existing case renders a "View case →" jump in the
   *  footer instead of the static "already open" note (#106). */
  onViewCase?: (hit: ScreenHit) => void;
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  if (!hit) return null;

  const aliases = hit.properties?.alias ?? [];
  const props = orderedProps(hit.properties ?? {});

  return (
    <Drawer
      ariaLabel={t("entityDetails")}
      kicker={t("entityDetails")}
      title={hit.caption ?? hit.id}
      subtitle={hit.schema ?? "—"}
      width={440}
      onClose={onClose}
      footer={
        existingCaseRef ? (
          onViewCase ? (
            <Button variant="secondary" className="w-full" onClick={() => onViewCase(hit)}>
              {t("viewCase")} {existingCaseRef} →
            </Button>
          ) : (
            <p className="muted" style={{ textAlign: "center", fontSize: 13 }}>
              {t("caseExists", { ref: existingCaseRef })}
            </p>
          )
        ) : (
          <Button variant="primary" className="w-full" onClick={() => onOpenCase(hit)}>
            <IconPlus className="h-4 w-4" />
            {t("openCaseAction")}
          </Button>
        )
      }
    >
      <>
        {/* Score + risk */}
        <div className="flex items-center gap-3">
          <div className="flex items-baseline gap-2">
            <span
              className="tabular-nums"
              style={{ fontSize: 30, fontWeight: 700, fontFamily: "var(--display)", color: "var(--ink)", lineHeight: 1 }}
            >
              {pct(hit.score)}
            </span>
            <span style={{ fontSize: 11.5, color: "var(--ink-3)" }}>{t("matchScore")}</span>
          </div>
          <span className="row wrap" style={{ gap: 6 }}>
            <RiskBadge level={level} />
            <RiskSourcePill source={riskSource} />
          </span>
          {hit.match && (
            <span className="sev" style={{ color: "var(--red)", fontSize: 11.5 }} title={t("strongMatch")}>
              <span className="dot" style={{ background: "var(--red)" }} />
              {t("strongMatch")}
            </span>
          )}
        </div>

        {/* Entity ID */}
        <div className="flex items-center gap-2 mt-4">
          <code
            className="mono truncate"
            style={{
              background: "var(--surface-2)",
              border: "1px solid var(--line)",
              borderRadius: "var(--radius-sm)",
              padding: "3px 8px",
              fontSize: 11.5,
              color: "var(--accent)",
            }}
          >
            {hit.id}
          </code>
          <button
            type="button"
            onClick={() => {
              navigator.clipboard?.writeText(hit.id).then(
                () => toast(t("copied")),
                () => {},
              );
            }}
            className="btn ghost sm"
            style={{ flexShrink: 0 }}
          >
            {t("copyId")}
          </button>
        </div>

        {/* Aliases */}
        {aliases.length > 0 && (
          <Section title={t("aliases")}>
            <div className="flex flex-wrap gap-1.5">
              {aliases.slice(0, 12).map((a) => (
                <span key={a} className="pill gray" style={{ fontSize: 11 }}>
                  {a}
                </span>
              ))}
            </div>
          </Section>
        )}

        {/* On lists — each chip explains what the list is + what being on it
            means for AML on hover/focus (#308). */}
        {hit.datasets.length > 0 && (
          <Section title={t("onLists")}>
            <div className="flex flex-wrap gap-1.5">
              <ListBadges codes={hit.datasets} max={12} />
            </div>
          </Section>
        )}

        {/* Topics — readable risk vocabulary, not raw codes */}
        {hit.topics.length > 0 && (
          <Section title={t("colTopics")}>
            <TopicPills topics={hit.topics} max={12} />
          </Section>
        )}

        {/* Attributes */}
        <Section title={t("attributes")}>
          {props.length === 0 ? (
            <p className="muted" style={{ fontSize: 13 }}>{t("noAttributes")}</p>
          ) : (
            <dl className="kv-list">
              {props.map(([key, values]) => (
                <Fragment key={key}>
                  <dt>{humanizeKey(key)}</dt>
                  <dd>{values.slice(0, 6).join(", ")}</dd>
                </Fragment>
              ))}
            </dl>
          )}
        </Section>
      </>
    </Drawer>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-5">
      <h4
        style={{
          fontSize: 10.5,
          fontWeight: 700,
          textTransform: "uppercase",
          letterSpacing: "0.07em",
          color: "var(--ink-3)",
          marginBottom: 8,
        }}
      >
        {title}
      </h4>
      {children}
    </section>
  );
}
