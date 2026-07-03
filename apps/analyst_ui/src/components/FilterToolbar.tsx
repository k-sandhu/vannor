import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconChevron } from "./icons";

export function FilterToolbar({
  filters,
  viewControls,
  moreFilters,
  className = "",
}: {
  filters: ReactNode;
  viewControls?: ReactNode;
  moreFilters?: ReactNode;
  className?: string;
}) {
  const { t } = useTranslation();
  const [moreOpen, setMoreOpen] = useState(false);
  const panelId = useId();

  return (
    <div className={`filters filtertoolbar ${className}`} role="toolbar" aria-label={t("filtersToolbar")}>
      <div className="filters-main">
        <div className="filters-left">{filters}</div>
        {(moreFilters || viewControls) && (
          <div className="filters-right">
            {moreFilters && (
              <button
                type="button"
                className={`filt morefilters-trigger ${moreOpen ? "on" : ""}`}
                aria-expanded={moreOpen}
                aria-controls={panelId}
                onClick={() => setMoreOpen((v) => !v)}
              >
                {t("moreFilters")}
                <IconChevron className="morefilters-icon" />
              </button>
            )}
            {viewControls}
          </div>
        )}
      </div>
      {moreFilters && moreOpen && (
        <div className="morefilters-panel" id={panelId}>
          {moreFilters}
        </div>
      )}
    </div>
  );
}
