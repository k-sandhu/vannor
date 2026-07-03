import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { roles } from "../auth";
import {
  getSanctionsStatus,
  listSanctionsLists,
  publishWatchlist,
  triggerSanctionsRefresh,
  type ListCategory,
  type ListInfo,
  type SanctionsStatus,
} from "../api";
import { useRouter } from "../router";
import { useConfirm } from "../components/ConfirmDialog";
import { useToast } from "../components/Toast";
import { DataState } from "../components/DataState";
import { AgeBadge, Button, Card, EmptyState, SectionHeader } from "../components/ui";
import { IconAlert, IconCheck, IconGlobe, IconList, IconSearch, IconShield } from "../components/icons";

/** The category filter order in the chip row + the badge tones (`cat-<category>`
 *  CSS in index.css). Each maps to an i18n label key. */
const CATEGORY_ORDER: ListCategory[] = [
  "sanctions",
  "pep",
  "adverse_media",
  "wanted",
  "regulatory",
  "other",
];

const CATEGORY_LABEL_KEY: Record<ListCategory, string> = {
  sanctions: "catSanctions",
  pep: "catPep",
  adverse_media: "catAdverse_media",
  wanted: "catWanted",
  regulatory: "catRegulatory",
  other: "catOther",
};

/** A category badge — token-only tone via the `cat-<category>` class. */
function CategoryBadge({ category }: { category: ListCategory }) {
  const { t } = useTranslation();
  return (
    <span className={`pill cat-badge cat-${category}`}>{t(CATEGORY_LABEL_KEY[category])}</span>
  );
}

/** The searchable, category-filterable list explorer (issue #307).
 *
 *  Replaces the old flat dataset wall: a table of the constituent screening
 *  lists with name/title, a category badge, entity count, last-updated recency,
 *  and a per-row expand showing the description, what-being-on-it-means, the
 *  authority/source, and recency. Search filters by name/title; category chips
 *  narrow by category. Sourced from GET /sanctions/lists. */
function ListExplorer() {
  const { t } = useTranslation();
  const [lists, setLists] = useState<ListInfo[] | null>(null);
  const [coverageVerified, setCoverageVerified] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<ListCategory | "all">("all");
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    return listSanctionsLists()
      .then((r) => {
        setLists(r.lists);
        setCoverageVerified(r.coverageVerified);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Only show category chips for categories that are actually present.
  const presentCategories = useMemo(() => {
    const present = new Set((lists ?? []).map((l) => l.category));
    return CATEGORY_ORDER.filter((c) => present.has(c));
  }, [lists]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (lists ?? []).filter((l) => {
      if (category !== "all" && l.category !== category) return false;
      if (!q) return true;
      return l.name.toLowerCase().includes(q) || l.title.toLowerCase().includes(q);
    });
  }, [lists, query, category]);

  const total = lists?.length ?? 0;
  const hasFilters = query.trim() !== "" || category !== "all";

  return (
    <Card>
      <div className="card-h" style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <IconGlobe />
        <span className="ct">{t("sanctionsListsTitle")}</span>
        {lists && (
          <span className="pill gray" style={{ marginInlineStart: "auto", fontSize: 11 }}>
            {t("sanctionsListsCount", { n: total })}
          </span>
        )}
      </div>
      <div className="card-b" style={{ display: "grid", gap: 12 }}>
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>
          {t("sanctionsListsSubtitle")}
        </p>

        {lists && (
          <div
            className={`note ${coverageVerified ? "green" : "amber"}`}
            role={coverageVerified ? "status" : "alert"}
            style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, padding: "8px 10px" }}
          >
            {coverageVerified ? <IconCheck /> : <IconAlert />}
            <span>
              {coverageVerified
                ? t("sanctionsCoverageVerified")
                : t("sanctionsCoverageUnverified")}
            </span>
          </div>
        )}

        <DataState loading={loading} error={error} onRetry={load} empty={lists != null && total === 0}>
          {lists && (
            <>
              {/* Search + category filter chips */}
              <div className="filters" style={{ display: "grid", gap: 10 }}>
                <div className="field" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <IconSearch />
                  <input
                    className="input"
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t("sanctionsListsSearchPlaceholder")}
                    aria-label={t("sanctionsListsSearchLabel")}
                    style={{ flex: 1 }}
                  />
                </div>
                <div className="seg" role="group" aria-label={t("sanctionsListsColCategory")}>
                  <button
                    type="button"
                    className={category === "all" ? "on" : ""}
                    aria-pressed={category === "all"}
                    onClick={() => setCategory("all")}
                  >
                    {t("sanctionsListsCatAll")}
                  </button>
                  {presentCategories.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={category === c ? "on" : ""}
                      aria-pressed={category === c}
                      onClick={() => setCategory(c)}
                    >
                      {t(CATEGORY_LABEL_KEY[c])}
                    </button>
                  ))}
                </div>
                <div
                  className="muted"
                  style={{ display: "flex", gap: 12, alignItems: "center", fontSize: 12 }}
                >
                  <span>{t("sanctionsListsShowing", { shown: filtered.length, total })}</span>
                  {hasFilters && (
                    <button
                      type="button"
                      className="lnk"
                      onClick={() => {
                        setQuery("");
                        setCategory("all");
                      }}
                    >
                      {t("sanctionsListsClearFilters")}
                    </button>
                  )}
                </div>
              </div>

              {filtered.length === 0 ? (
                <EmptyState
                  icon={<IconSearch className="h-8 w-8" />}
                  message={t("sanctionsListsNoResults")}
                />
              ) : (
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>{t("sanctionsListsColName")}</th>
                      <th>{t("sanctionsListsColCategory")}</th>
                      <th style={{ textAlign: "end" }}>{t("sanctionsListsColEntities")}</th>
                      <th>{t("sanctionsListsColUpdated")}</th>
                      <th aria-label={t("sanctionsListsExpand")} />
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((l) => {
                      const open = expanded === l.name;
                      return (
                        <ListRow
                          key={l.name}
                          list={l}
                          open={open}
                          onToggle={() => setExpanded(open ? null : l.name)}
                        />
                      );
                    })}
                  </tbody>
                </table>
              )}
            </>
          )}
        </DataState>
      </div>
    </Card>
  );
}

/** One list row + its expandable detail. Clicking the row (or the Details
 *  button) toggles a read-more panel with description / meaning / authority /
 *  recency. */
function ListRow({
  list,
  open,
  onToggle,
}: {
  list: ListInfo;
  open: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <tr
        onClick={onToggle}
        style={{ cursor: "pointer" }}
        aria-expanded={open}
      >
        <td>
          <div style={{ fontWeight: 600 }}>{list.title}</div>
          <div className="mono muted" style={{ fontSize: 12 }}>
            {list.name}
          </div>
        </td>
        <td>
          <CategoryBadge category={list.category} />
        </td>
        <td style={{ textAlign: "end", fontVariantNumeric: "tabular-nums" }}>
          {list.entityCount == null
            ? t("sanctionsListsUnknownCount")
            : list.entityCount.toLocaleString()}
        </td>
        <td>
          {list.lastExport ? (
            <AgeBadge ts={list.lastExport} />
          ) : (
            <span className="muted">{t("sanctionsListsNeverUpdated")}</span>
          )}
        </td>
        <td style={{ textAlign: "end" }}>
          <button
            type="button"
            className="lnk"
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
          >
            {open ? t("sanctionsListsCollapse") : t("sanctionsListsExpand")}
          </button>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5}>
            <div
              className="note"
              style={{ display: "grid", gap: 12, padding: 14, margin: "4px 0" }}
            >
              <div>
                <div className="muted" style={{ fontSize: 11, fontWeight: 600, textTransform: "uppercase" }}>
                  {t("sanctionsListsDescriptionLabel")}
                </div>
                <div style={{ fontSize: 13 }}>{list.description}</div>
              </div>
              <div>
                <div className="muted" style={{ fontSize: 11, fontWeight: 600, textTransform: "uppercase" }}>
                  {t("sanctionsListsMeaningLabel")}
                </div>
                <div style={{ fontSize: 13 }}>{list.meaning}</div>
              </div>
              <div
                style={{
                  display: "flex",
                  gap: 16,
                  flexWrap: "wrap",
                  fontSize: 12,
                  paddingTop: 4,
                  borderTop: "1px solid var(--line)",
                }}
              >
                <span>
                  <span className="muted">{t("sanctionsListsAuthorityLabel")}: </span>
                  {list.authority}
                </span>
                {list.lastExport && (
                  <span>
                    <span className="muted">{t("sanctionsListsUpdatedLabel")}: </span>
                    <AgeBadge ts={list.lastExport} />
                  </span>
                )}
                {list.sourceUrl && (
                  <a href={list.sourceUrl} target="_blank" rel="noopener noreferrer" className="lnk">
                    {t("sanctionsListsSourceLink")}
                  </a>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

const INDEX_STATUS_KEY: Record<string, string> = {
  ok: "sanctionsIndexOk",
  degraded: "sanctionsIndexDegraded",
  unavailable: "sanctionsIndexUnavailable",
};

/** Admin: sanctions data sources (issue #271, audit §5.1 / Track A) + the list
 *  explorer (issue #307).
 *
 *  The list explorer replaces the old flat dataset wall with a searchable,
 *  category-filterable table of the constituent screening lists (what each is,
 *  who maintains it, what a hit means). The operational console below it
 *  (coverage / managed-watchlist / refresh / publish) is unchanged: yente has no
 *  live re-pull — it reindexes on restart/auto-reindex — so the button records a
 *  request, and managed-watchlist edits need publication (M2). */
export function SanctionsAdmin() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { navigate } = useRouter();
  const [confirm, confirmDialog] = useConfirm();
  const isAdmin = roles().includes("admin");

  const [status, setStatus] = useState<SanctionsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [publishing, setPublishing] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    return getSanctionsStatus()
      .then((s) => setStatus(s))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    void load();
  }, [isAdmin, load]);

  if (!isAdmin) {
    return (
      <div>
        <SectionHeader title={t("sanctionsTitle")} subtitle={t("sanctionsSubtitle")} />
        <Card className="card-b">
          <EmptyState icon={<IconShield className="h-8 w-8" />} message={t("adminOnly")} />
        </Card>
      </div>
    );
  }

  async function refresh() {
    if (busy) return;
    const ok = await confirm({
      title: t("sanctionsRefreshConfirmTitle"),
      message: t("sanctionsRefreshConfirmBody"),
      confirmLabel: t("sanctionsRefreshConfirm"),
    });
    if (!ok) return;
    setBusy(true);
    try {
      await triggerSanctionsRefresh();
      toast(t("sanctionsRefreshToast"));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function publish() {
    if (publishing) return;
    const ok = await confirm({
      title: t("sanctionsPublishConfirmTitle"),
      message: t("sanctionsPublishConfirmBody"),
      confirmLabel: t("sanctionsPublishConfirm"),
    });
    if (!ok) return;
    setPublishing(true);
    try {
      await publishWatchlist();
      toast(t("sanctionsPublishToast"));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPublishing(false);
    }
  }

  const narrowed = status != null && status.activeDataset !== "all";

  return (
    <div>
      <SectionHeader
        title={t("sanctionsTitle")}
        subtitle={t("sanctionsSubtitle")}
        action={
          <Button variant="primary" onClick={refresh} disabled={busy || loading}>
            {busy ? t("sanctionsRefreshing") : t("sanctionsRefresh")}
          </Button>
        }
      />

      <div style={{ display: "grid", gap: 14 }}>
        {/* The searchable list explorer (issue #307) — replaces the flat wall */}
        <ListExplorer />

        <DataState loading={loading} error={error} onRetry={load} empty={status == null}>
          {status && (
            <div style={{ display: "grid", gap: 14 }}>
              {/* Index/version line */}
              <Card className="card-b">
                <div
                  className="muted"
                  style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 12 }}
                >
                  <span>
                    {t("sanctionsIndexStatus")}:{" "}
                    {t(INDEX_STATUS_KEY[status.indexStatus] ?? "sanctionsIndexUnavailable")}
                  </span>
                  {status.yenteVersion && (
                    <span>
                      {t("sanctionsYenteVersion")}: <span className="mono">{status.yenteVersion}</span>
                    </span>
                  )}
                </div>
              </Card>

              {/* Coverage card */}
              <Card>
                <div className="card-h" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  {narrowed ? <IconAlert /> : <IconCheck />}
                  <span className="ct">{t("sanctionsCoverageTitle")}</span>
                </div>
                <div className="card-b">
                  <p className={`note ${narrowed ? "amber" : "green"}`} role={narrowed ? "alert" : undefined}>
                    {narrowed
                      ? t("sanctionsCoverageWarn", { dataset: status.activeDataset })
                      : t("sanctionsCoverageOk", { dataset: status.activeDataset })}
                  </p>
                </div>
              </Card>

              {/* Managed watchlist card */}
              <Card>
                <div className="card-h" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <IconList />
                  <span className="ct">{t("sanctionsManagedTitle")}</span>
                </div>
                <div className="card-b" style={{ display: "grid", gap: 10 }}>
                  <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
                    <span className="pill gray">
                      {t("sanctionsManagedCount", { n: status.managedWatchlistCount })}
                    </span>
                    {status.pendingPublish > 0 ? (
                      <span className="pill amber">
                        {t("sanctionsPendingPublish", { n: status.pendingPublish })}
                      </span>
                    ) : (
                      <span className="pill green">{t("sanctionsUpToDate")}</span>
                    )}
                  </div>

                  {/* Published-snapshot state */}
                  <div className="muted" style={{ fontSize: 12, display: "grid", gap: 4 }}>
                    <div>
                      {t("sanctionsPublishedVersion")}:{" "}
                      {status.lastPublishedVersion ? (
                        <span className="mono">{status.lastPublishedVersion}</span>
                      ) : (
                        <span>{t("sanctionsPublishedNever")}</span>
                      )}
                    </div>
                    {status.lastPublishedTs && (
                      <div>
                        {t("sanctionsLastPublished")}: <AgeBadge ts={status.lastPublishedTs} />
                        {status.lastPublishedBy
                          ? ` ${t("sanctionsLastPublishedBy", { name: status.lastPublishedBy })}`
                          : ""}
                        {status.publishedEntryCount != null
                          ? ` · ${t("sanctionsPublishedCount", { n: status.publishedEntryCount })}`
                          : ""}
                      </div>
                    )}
                  </div>

                  <p className="muted" style={{ fontSize: 12 }}>
                    {t("sanctionsPublishNote")}
                  </p>
                  <div className="row wrap" style={{ gap: 8 }}>
                    <Button variant="primary" onClick={publish} disabled={publishing || loading}>
                      {publishing ? t("sanctionsPublishing") : t("sanctionsPublish")}
                    </Button>
                    <Button variant="ghost" onClick={() => navigate("watchlist")}>
                      {t("sanctionsManagedLink")}
                    </Button>
                  </div>
                </div>
              </Card>

              {/* Refresh explainer — honest about the mechanism */}
              <Card className="card-b">
                <p className="note" style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <IconGlobe />
                  <span>{t("sanctionsRefreshNote")}</span>
                </p>
                {status.lastRefreshRequestedTs && (
                  <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>
                    {t("sanctionsLastRequested")}: <AgeBadge ts={status.lastRefreshRequestedTs} />
                    {status.lastRefreshRequestedBy
                      ? ` ${t("sanctionsLastRequestedBy", { name: status.lastRefreshRequestedBy })}`
                      : ""}
                  </p>
                )}
              </Card>
            </div>
          )}
        </DataState>
      </div>
      {confirmDialog}
    </div>
  );
}
