import { useTranslation } from "react-i18next";
import { IconClose } from "./icons";
import { Tooltip } from "./ui";

/** One active filter: a human label plus the callback that clears just it. */
export interface ActiveFilter {
  /** Stable key for React (the filter's field name). */
  key: string;
  /** Already-localised chip text, e.g. "Status: Open". */
  label: string;
  /** Reset only this filter to its default. */
  onClear: () => void;
}

/** Presentational active-filter summary: a row of removable chips plus a
 *  "Clear all" reset (issue #103). Generic — each page maps its own filter
 *  state to `filters` and supplies `onClearAll`. Renders nothing when no
 *  filter is active, so an unfiltered view stays uncluttered. */
export function FilterBar({
  filters,
  onClearAll,
}: {
  filters: ActiveFilter[];
  onClearAll: () => void;
}) {
  const { t } = useTranslation();
  if (filters.length === 0) return null;
  return (
    <div className="filterbar" role="region" aria-label={t("activeFilters")}>
      <span className="filterbar-lbl">{t("activeFilters")}</span>
      <div className="filterbar-chips">
        {filters.map((f) => (
          <span key={f.key} className="filt-chip">
            <span className="filt-chip-label">{f.label}</span>
            <Tooltip label={t("clearFilterX", { label: f.label })} placement="bottom">
              <button
                type="button"
                className="filt-chip-x"
                aria-label={t("clearFilterX", { label: f.label })}
                onClick={f.onClear}
              >
                <IconClose className="h-3 w-3" />
              </button>
            </Tooltip>
          </span>
        ))}
      </div>
      <button type="button" className="lnk filterbar-clear" onClick={onClearAll}>
        {t("clearAllFilters")}
      </button>
    </div>
  );
}
