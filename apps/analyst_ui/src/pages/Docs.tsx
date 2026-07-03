import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { LanguageToggle } from "../components/LanguageToggle";
import {
  categoryLabelKey,
  DOCS,
  filterDocs,
  findDoc,
  groupDocs,
  rewriteDocLinks,
} from "../lib/docs";
import { renderMarkdown } from "../lib/markdown";
import { hashParam, setHashParam } from "../lib/route";
import { useRouter } from "../router";

/** Landing doc — a good overview, falling back to the first bundled doc. */
const DEFAULT_SLUG = findDoc("SCOPE_COVERAGE") ? "SCOPE_COVERAGE" : (DOCS[0]?.slug ?? "");

/** Standalone Documentation viewer (#/docs): renders the published docs
 *  snapshotted from the repo's docs/ folder — the allow-listed subset only
 *  (scripts/published-docs.mjs); internal docs are withheld from the bundle
 *  (#332). Separate from the app shell by design (its own chrome), reachable via
 *  the floating help overlay. */
export function Docs() {
  const { t } = useTranslation();
  const { navigate } = useRouter();
  const [query, setQuery] = useState("");
  const [slug, setSlug] = useState(() => hashParam("doc") || DEFAULT_SLUG);

  // Pick up `?doc=` changes from deep-links and rewritten inter-doc links, which
  // mutate the hash directly (setHashParam uses replaceState, so also re-read on
  // our own writes is harmless — state is the source of truth for rendering).
  useEffect(() => {
    const onHash = () => setSlug(hashParam("doc") || DEFAULT_SLUG);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const groups = useMemo(() => groupDocs(filterDocs(query)), [query]);
  const current = findDoc(slug) ?? DOCS[0];
  const rendered = useMemo(
    () => (current ? renderMarkdown(rewriteDocLinks(current.body, current.path)) : null),
    [current],
  );

  function select(next: string) {
    setSlug(next);
    setHashParam("doc", next);
    document.querySelector(".docbody-wrap")?.scrollTo?.(0, 0);
  }

  return (
    <div className="docpage">
      <header className="docpage-head">
        <div className="docpage-brand">
          <span className="mark">M</span>
          <span>
            <span className="bt">{t("docsTitle")}</span>
            <span className="bs">{t("docsSubtitle")}</span>
          </span>
        </div>
        <div className="docpage-actions">
          <button type="button" className="btn ghost sm" onClick={() => navigate("features")}>
            {t("navFeatures")}
          </button>
          <LanguageToggle />
          <button type="button" className="btn primary sm" onClick={() => navigate("dashboard")}>
            {t("backToApp")}
          </button>
        </div>
      </header>

      {DOCS.length === 0 ? (
        <div className="docpage-empty card">
          <div className="card-b">{t("docsUnavailable")}</div>
        </div>
      ) : (
        <div className="doclayout">
          <aside className="docnav" aria-label={t("docsTitle")}>
            <div className="field docnav-search">
              <input
                className="input"
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("docsSearchPlaceholder")}
                aria-label={t("docsSearchPlaceholder")}
              />
            </div>
            <div className="docnav-count">{t("docsCount", { n: DOCS.length })}</div>
            {groups.length === 0 && <div className="docnav-empty">{t("docsFilterEmpty", { q: query })}</div>}
            {groups.map((group) => {
              const labelKey = categoryLabelKey(group.category);
              return (
                <div key={group.category} className="docnav-group">
                  <div className="docnav-grouphead">{labelKey ? t(labelKey) : group.category}</div>
                  {group.docs.map((doc) => (
                    <button
                      key={doc.slug}
                      type="button"
                      className={`docnav-item${doc.slug === current?.slug ? " on" : ""}`}
                      aria-current={doc.slug === current?.slug ? "page" : undefined}
                      onClick={() => select(doc.slug)}
                    >
                      {doc.title}
                    </button>
                  ))}
                </div>
              );
            })}
          </aside>

          <main className="docbody-wrap" id="main-content" tabIndex={-1}>
            {current && (
              <article className="docbody">
                <div className="docbody-meta">{current.path}</div>
                {rendered}
              </article>
            )}
          </main>
        </div>
      )}
    </div>
  );
}
