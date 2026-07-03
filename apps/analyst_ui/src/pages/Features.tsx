import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { LanguageToggle } from "../components/LanguageToggle";
import { Segmented } from "../components/ui";
import { findDoc } from "../lib/docs";
import { parseFeatureChecklist, type FeatureStatus } from "../lib/features";
import { renderMarkdown } from "../lib/markdown";
import { hashParam, setHashParam } from "../lib/route";
import { useRouter } from "../router";

type StatusFilter = FeatureStatus | "all";

const STATUS_LABEL: Record<FeatureStatus, string> = {
  done: "featuresDone",
  partial: "featuresPartial",
  planned: "featuresPlanned",
};

/** Shared standalone chrome for the Features page (its own header, not the app
 *  shell), with a cross-link to Docs and a return-to-console action. */
function FeaturesHead() {
  const { t } = useTranslation();
  const { navigate } = useRouter();
  return (
    <header className="docpage-head">
      <div className="docpage-brand">
        <span className="mark">M</span>
        <span>
          <span className="bt">{t("featuresTitle")}</span>
          <span className="bs">{t("featuresHeadSub")}</span>
        </span>
      </div>
      <div className="docpage-actions">
        <button type="button" className="btn ghost sm" onClick={() => navigate("docs")}>
          {t("navDocs")}
        </button>
        <LanguageToggle />
        <button type="button" className="btn primary sm" onClick={() => navigate("dashboard")}>
          {t("backToApp")}
        </button>
      </div>
    </header>
  );
}

/** Standalone "Built features" view (#/features): a structured, filterable
 *  reading of docs/FEATURE_CHECKLIST.md — its single source of truth, so it can
 *  never drift from the doc. Separate from the app shell; reached via the help
 *  overlay. */
export function Features() {
  const { t } = useTranslation();
  const { navigate } = useRouter();
  const checklist = findDoc("FEATURE_CHECKLIST");
  const parsed = useMemo(
    () => (checklist ? parseFeatureChecklist(checklist.body) : null),
    [checklist],
  );

  const [status, setStatus] = useState<StatusFilter>(
    () => (hashParam("status") as StatusFilter) || "all",
  );
  const [query, setQuery] = useState("");

  const setStatusFilter = (next: StatusFilter) => {
    setStatus(next);
    setHashParam("status", next === "all" ? null : next);
  };

  const visibleItems = useMemo(() => {
    if (!parsed) return [];
    const q = query.trim().toLowerCase();
    return parsed.items.filter(
      (it) =>
        (status === "all" || it.status === status) &&
        (!q || it.text.toLowerCase().includes(q) || it.section.toLowerCase().includes(q)),
    );
  }, [parsed, status, query]);

  // Group the visible items by their section, preserving first-seen order.
  const sections = useMemo(() => {
    const order: string[] = [];
    const map = new Map<string, typeof visibleItems>();
    for (const it of visibleItems) {
      if (!map.has(it.section)) {
        map.set(it.section, []);
        order.push(it.section);
      }
      map.get(it.section)!.push(it);
    }
    return order.map((section) => ({ section, items: map.get(section)! }));
  }, [visibleItems]);

  if (!parsed) {
    return (
      <div className="docpage">
        <FeaturesHead />
        <div className="docpage-empty card">
          <div className="card-b">{t("featuresUnavailable")}</div>
        </div>
      </div>
    );
  }

  const { counts, modules, reviewed } = parsed;
  const statusOptions: { value: StatusFilter; label: string }[] = [
    { value: "all", label: `${t("featuresAll")} (${counts.total})` },
    { value: "done", label: `${t("featuresDone")} (${counts.done})` },
    { value: "partial", label: `${t("featuresPartial")} (${counts.partial})` },
    { value: "planned", label: `${t("featuresPlanned")} (${counts.planned})` },
  ];

  return (
    <div className="docpage">
      <FeaturesHead />

      <main className="featbody" id="main-content" tabIndex={-1}>
        <div className="feat-intro">
          <p className="feat-sub">{t("featuresSubtitle")}</p>
          {reviewed && <p className="feat-reviewed">{t("featuresReviewed", { date: reviewed })}</p>}
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => navigate("docs", { doc: "FEATURE_CHECKLIST" })}
          >
            {t("featuresOpenDoc")}
          </button>
        </div>

        {modules.length > 0 && (
          <section className="feat-section">
            <h2 className="feat-h2">{t("featuresModulesHeading")}</h2>
            <div className="feat-modules">
              {modules.map((m) => (
                <div key={m.module} className={`feat-module kind-${m.statusKind}`}>
                  <div className="feat-module-top">
                    <span className="feat-module-name">{m.module}</span>
                    <span className={`feat-chip ${m.statusKind}`}>{m.status}</span>
                  </div>
                  <p className="feat-module-sum">{m.summary}</p>
                </div>
              ))}
            </div>
          </section>
        )}

        <div className="feat-controls filters">
          <Segmented
            value={status}
            onChange={setStatusFilter}
            options={statusOptions}
            ariaLabel={t("filter")}
          />
          <div className="field">
            <input
              className="input"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("featuresSearchPlaceholder")}
              aria-label={t("featuresSearchPlaceholder")}
            />
          </div>
        </div>

        {sections.length === 0 ? (
          <div className="feat-empty">{t("featuresEmpty")}</div>
        ) : (
          sections.map(({ section, items }) => (
            <section key={section} className="feat-section">
              <h2 className="feat-h2">{section}</h2>
              <ul className="feat-list">
                {items.map((it, i) => (
                  <li key={i} className={`feat-item ${it.status}`}>
                    <span className={`feat-chip ${it.status}`} aria-label={t(STATUS_LABEL[it.status])}>
                      {t(STATUS_LABEL[it.status])}
                    </span>
                    <div className="feat-item-text">{renderMarkdown(it.text)}</div>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </main>
    </div>
  );
}
