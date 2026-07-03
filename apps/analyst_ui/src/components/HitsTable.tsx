import { useTranslation } from "react-i18next";
import type { ScreenHit } from "../api";
import { riskLevel } from "../lib/risk";
import { clickableRowProps } from "../lib/rowProps";
import { DEFAULT_SETTINGS, type Settings } from "../types";
import { ListBadges } from "./ListInfo";
import { RiskBadge, RiskColumnLabel, ScoreBar, TableScroll, TopicPills, type RiskBandSource } from "./ui";
import { IconChevron, IconPlus } from "./icons";

export function HitsTable({
  hits,
  settings = DEFAULT_SETTINGS,
  onSelect,
  onOpenCase,
  onViewCase,
  caseRefFor,
  riskSource = "client",
}: {
  hits: ScreenHit[];
  settings?: Settings;
  riskSource?: RiskBandSource;
  onSelect?: (hit: ScreenHit) => void;
  onOpenCase?: (hit: ScreenHit) => void;
  /** With this set, a hit that already has a case (`caseRefFor`) renders a
   *  "View case →" jump instead of a static ref chip (#106). */
  onViewCase?: (hit: ScreenHit) => void;
  caseRefFor?: (entityId: string) => string | undefined;
}) {
  const { t } = useTranslation();
  const showActions = Boolean(onSelect || onOpenCase);
  // Disambiguators for same-name candidates (issue #362): DOB + nationality are
  // already delivered on hit.properties but were only visible one-drawer-at-a-time.
  // Surfacing them per row turns "Mohammed Khan"-class triage from serial
  // drawer-opening into a scan.
  const subline = (h: ScreenHit): string | null => {
    const props = h.properties ?? {};
    const dob = props.birthDate?.[0];
    const nat = props.nationality?.[0];
    const parts = [dob, nat ? nat.toUpperCase() : undefined].filter(Boolean);
    return parts.length ? parts.join(" · ") : null;
  };
  return (
    <div className="card" style={{ overflow: "hidden" }}>
      <TableScroll>
        <table className="tbl">
          <thead>
            <tr>
              <th>
                <RiskColumnLabel source={riskSource} />
              </th>
              <th>{t("colScore")}</th>
              <th>{t("colCaption")}</th>
              <th>{t("colSchema")}</th>
              <th>{t("colDatasets")}</th>
              <th>{t("colTopics")}</th>
              {showActions && <th />}
            </tr>
          </thead>
          <tbody>
            {hits.map((h) => {
              const level = riskLevel(h.score, settings);
              const caseRef = caseRefFor?.(h.id);
              // High-risk hits lead with the critical urgency accent so a
              // scanning analyst spots them in the expanded results (#101).
              const urgency = level === "high" ? "row-urgent-critical" : "";
              return (
                <tr
                  key={h.id}
                  {...(onSelect
                    ? clickableRowProps(() => onSelect(h), { className: urgency })
                    : { className: urgency || undefined })}
                >
                  <td>
                    <RiskBadge level={level} />
                  </td>
                  <td>
                    <ScoreBar score={h.score} level={level} />
                  </td>
                  <td>
                    <span className="name">
                      {h.caption ?? h.id}
                    </span>
                    {h.match && (
                      <span
                        className="ms-2 align-middle"
                        style={{ fontSize: 11, color: "var(--red)" }}
                        title={t("strongMatch")}
                      >
                        ●
                      </span>
                    )}
                    {subline(h) && (
                      <span
                        className="sub"
                        style={{ display: "block", color: "var(--ink-3)", fontSize: 11 }}
                      >
                        {subline(h)}
                      </span>
                    )}
                  </td>
                  <td>
                    <span className="sub">{h.schema ?? "—"}</span>
                  </td>
                  <td>
                    <ListBadges codes={h.datasets} max={3} />
                  </td>
                  <td>
                    {h.topics.length > 0 ? (
                      <TopicPills topics={h.topics} max={3} />
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  {showActions && (
                    <td style={{ textAlign: "end", whiteSpace: "nowrap" }}>
                      {onOpenCase &&
                        (caseRef ? (
                          onViewCase ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onViewCase(h);
                              }}
                              className="btn ghost sm"
                              title={caseRef}
                            >
                              {t("viewCase")} →
                            </button>
                          ) : (
                            <span className="miniid">{caseRef}</span>
                          )
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenCase(h);
                            }}
                            className="btn ghost sm"
                          >
                            <IconPlus className="h-3.5 w-3.5" />
                            {t("openCaseAction")}
                          </button>
                        ))}
                      {onSelect && (
                        <IconChevron
                          className="ms-2 inline h-4 w-4 rtl:rotate-180"
                          style={{ color: "var(--ink-3)" }}
                        />
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableScroll>
    </div>
  );
}
