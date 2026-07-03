import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { truncateTrailTo, useTrail, type Crumb } from "../lib/trail";
import { jumpTo, type JumpTarget } from "../lib/jump";
import { useRouterOptional, type Route } from "../router";
import { IconChevron } from "./icons";

/** Beyond this depth the middle collapses to a "…" expander (root + … + tail). */
const COLLAPSE_AT = 5;

/** Lineage crumbs aren't on the walked path, so clicking one *jumps* to that
 *  record (route → its single-record jump target) rather than truncating. */
const LINEAGE_TARGET: Partial<Record<Route, JumpTarget>> = {
  customers: "customers",
  alerts: "alerts",
  cases: "cases",
  transactions: "transactions",
};

type Entry = { kind: "crumb"; crumb: Crumb; index: number } | { kind: "ellipsis" };

/** Contextual wayfinding trail. Rendered by `SectionHeader`. Two views:
 *  **Path** — the navigation route the analyst actually walked (the session
 *  trail, #199 P1/P2); **Lineage** — the data-derived ownership chain for the
 *  current leaf record (`customer › alert › case`), independent of the path
 *  (#215, P3). The Path/Lineage toggle shows only when both views exist; a cold
 *  landing with a derived lineage but no walked path shows the lineage on its
 *  own, and a walked path with no lineage shows the path on its own (today's
 *  behavior). Ancestors are buttons (Path: truncate + navigate with filters
 *  restored; Lineage: jump to that record); the leaf is non-interactive
 *  `aria-current="page"`. Hidden entirely when neither view has depth. */
export function Breadcrumbs({ lineage = [] }: { lineage?: Crumb[] } = {}) {
  const { t } = useTranslation();
  const router = useRouterOptional();
  const trail = useTrail();
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<"path" | "lineage">("path");

  const hasPath = trail.length > 1;
  const hasLineage = lineage.length > 1;
  if (!hasPath && !hasLineage) return null;

  // Honor the toggle only when both views exist; otherwise show whichever has
  // depth (cold landing → lineage on its own; a walked path → path on its own).
  const showToggle = hasPath && hasLineage;
  const isLineage = showToggle ? mode === "lineage" : hasLineage;
  const crumbs = isLineage ? lineage : trail;
  const lastIndex = crumbs.length - 1;

  const labelOf = (c: Crumb): string => c.label ?? (c.labelKey ? t(c.labelKey) : c.route);

  const goTo = (crumb: Crumb, index: number) => {
    if (!router) return;
    if (isLineage) {
      // A lineage ancestor isn't on the walked path — jump straight to it (the
      // same one-shot hand-off + labeled crumb a cross-record link uses).
      const target = crumb.recordId ? LINEAGE_TARGET[crumb.route] : undefined;
      if (target) jumpTo(router.navigate, target, crumb.recordId!, { label: crumb.label });
      else router.navigate(crumb.route, crumb.params);
      return;
    }
    truncateTrailTo(index);
    router.navigate(crumb.route, crumb.params);
  };

  const collapsed = !expanded && crumbs.length > COLLAPSE_AT;
  const entries: Entry[] = collapsed
    ? [
        { kind: "crumb", crumb: crumbs[0], index: 0 },
        { kind: "ellipsis" },
        { kind: "crumb", crumb: crumbs[lastIndex - 1], index: lastIndex - 1 },
        { kind: "crumb", crumb: crumbs[lastIndex], index: lastIndex },
      ]
    : crumbs.map((crumb, index) => ({ kind: "crumb", crumb, index }) as Entry);

  return (
    <nav aria-label={t("breadcrumb")} className="crumbs">
      <ol className="crumbs-list">
        {entries.map((entry, i) => {
          const sep: ReactNode = i > 0 ? <IconChevron className="crumb-sep" aria-hidden="true" /> : null;
          if (entry.kind === "ellipsis") {
            return (
              <li key="ellipsis" className="crumb-item">
                {sep}
                <button
                  type="button"
                  className="crumb crumb-more"
                  onClick={() => setExpanded(true)}
                  aria-label={t("breadcrumbExpand")}
                >
                  …
                </button>
              </li>
            );
          }
          const { crumb, index } = entry;
          const isLeaf = index === lastIndex;
          return (
            <li key={`${index}-${crumb.route}-${crumb.recordId ?? ""}`} className="crumb-item">
              {sep}
              {isLeaf ? (
                <span className="crumb crumb-leaf" aria-current="page">
                  {labelOf(crumb)}
                </span>
              ) : (
                <button type="button" className="crumb crumb-link" onClick={() => goTo(crumb, index)}>
                  {labelOf(crumb)}
                </button>
              )}
            </li>
          );
        })}
      </ol>
      {showToggle && (
        <div className="crumbs-modes seg" role="group" aria-label={t("breadcrumbViewLabel")}>
          <button
            type="button"
            className={mode === "path" ? "on" : ""}
            aria-pressed={mode === "path"}
            onClick={() => setMode("path")}
          >
            {t("breadcrumbViewPath")}
          </button>
          <button
            type="button"
            className={mode === "lineage" ? "on" : ""}
            aria-pressed={mode === "lineage"}
            onClick={() => setMode("lineage")}
          >
            {t("breadcrumbViewLineage")}
          </button>
        </div>
      )}
    </nav>
  );
}
