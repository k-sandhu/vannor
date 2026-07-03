import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { roles } from "../auth";
import {
  createWatchlistEntry,
  deactivateWatchlistEntry,
  importWatchlistCsv,
  listWatchlist,
  listWatchlistImports,
  updateWatchlistEntry,
  type WatchlistEntryInput,
} from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { DataState } from "../components/DataState";
import { FilterBar, type ActiveFilter } from "../components/FilterBar";
import { FilterToolbar } from "../components/FilterToolbar";
import { SavedViews } from "../components/SavedViews";
import { useToast } from "../components/Toast";
import {
  BulkReport,
  Button,
  Card,
  Drawer,
  EmptyState,
  Field,
  PermissionNote,
  PillList,
  RowCheckbox,
  SectionHeader,
  Segmented,
  SelectAllHeader,
  SelectionBar,
  SortableTh,
  TableScroll,
  TopicPills,
  fieldClass,
} from "../components/ui";
import { IconChevron, IconList, IconPlus, IconShield, IconUpload } from "../components/icons";
import { CSV_TEMPLATE, download } from "../lib/csv";
import { formatDateTime } from "../lib/format";
import { clearJump, peekJump } from "../lib/jump";
import { hashParam, setHashParams } from "../lib/route";
import {
  runBulk,
  summarizeOutcomes,
  useSelection,
  type BulkOutcome,
  type BulkProgress,
} from "../lib/selection";
import { clickableRowProps } from "../lib/rowProps";
import { nextSort, sortRows, type SortDir, type SortState } from "../lib/sort";
import {
  ENTITY_TYPES,
  type ImportResult,
  type WatchlistEntry,
  type WatchlistImport,
} from "../types";

function isManager(): boolean {
  const r = roles();
  return r.includes("manager_l2") || r.includes("admin");
}

type StatusFilter = "active" | "inactive" | "all";

type SortKey = "id" | "name" | "type" | "nationality" | "dob" | "status";

const SORT_ACCESSORS: Record<SortKey, (e: WatchlistEntry) => string | number | null> = {
  id: (e) => e.id,
  name: (e) => e.name,
  type: (e) => e.schema,
  nationality: (e) => e.nationality,
  dob: (e) => e.birthDate,
  status: (e) => e.status,
};

const SORT_DEFAULT: Record<SortKey, SortDir> = {
  id: "asc",
  name: "asc",
  type: "asc",
  nationality: "asc",
  dob: "asc",
  status: "asc",
};

export function Watchlist() {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const manager = isManager();

  // A global-search jump lands as a prefilled search across all statuses
  // (peek + clear-on-mount: StrictMode-safe, see lib/jump.ts). Absent a jump,
  // seed from the URL hash so a filtered view is shareable / survives refresh.
  const [jumpEntryId] = useState(() => peekJump("watchlist")?.id ?? null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(() => {
    if (peekJump("watchlist")) return "all";
    const s = hashParam("status");
    return s === "inactive" || s === "all" ? s : "active";
  });
  const [query, setQuery] = useState(() => peekJump("watchlist")?.id ?? hashParam("q"));
  useEffect(() => {
    clearJump("watchlist");
  }, []);
  const [entries, setEntries] = useState<WatchlistEntry[]>([]);
  const [imports, setImports] = useState<WatchlistImport[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [editing, setEditing] = useState<WatchlistEntry | null>(null);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [sort, setSort] = useState<SortState<SortKey> | null>(null);
  // Row pop-down with the entry's full record (identifiers, notes, audit).
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Bulk multi-select (issue #102): selection by entry id + the client-side
  // deactivate run report (manager-gated; one shared ConfirmDialog).
  const selection = useSelection();
  const [bulkProgress, setBulkProgress] = useState<BulkProgress | null>(null);
  const [bulkOutcomes, setBulkOutcomes] = useState<BulkOutcome[] | null>(null);

  const visible = useMemo(() => sortRows(entries, sort, SORT_ACCESSORS), [entries, sort]);

  useEffect(() => {
    if (!jumpEntryId) return;
    if (entries.some((entry) => entry.id === jumpEntryId)) setExpandedId(jumpEntryId);
  }, [entries, jumpEntryId]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [list, imps] = await Promise.all([
        listWatchlist(statusFilter, query.trim()),
        listWatchlistImports(),
      ]);
      setEntries(list);
      setImports(imps);
      selection.prune(list.map((e) => e.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load watchlist");
    } finally {
      setLoading(false);
    }
    // selection.prune is stable; excluded to keep load identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, query]);

  // Selection clears on filter change so a bulk action never spans hidden rows.
  useEffect(() => {
    selection.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, query]);

  useEffect(() => {
    void load();
  }, [load]);

  // Mirror the filter set into the URL hash (shareable, survives refresh; #103).
  // Idempotent; status is written only when off its "active" landing default.
  useEffect(() => {
    setHashParams({ status: statusFilter === "active" ? null : statusFilter, q: query.trim() });
  }, [statusFilter, query]);

  // Per-tab counts over the loaded entries (Batch's "Flagged (3)" semantics —
  // fully accurate on the "all" view).
  const statusCounts = useMemo(() => {
    const active = entries.filter((e) => e.status === "active").length;
    return { active, inactive: entries.length - active, all: entries.length };
  }, [entries]);

  function clearAllFilters() {
    setStatusFilter("active");
    setQuery("");
  }

  // Saved views (issue #103): the current filterset, and how to restore one.
  const viewParams = { status: statusFilter === "active" ? "" : statusFilter, q: query.trim() };
  function applyView(params: Record<string, string>) {
    const s = params.status;
    setStatusFilter(s === "inactive" || s === "all" ? s : "active");
    setQuery(params.q ?? "");
  }

  // Active-filter chips: each non-default filter, with a one-click clear.
  const activeFilters: ActiveFilter[] = [];
  if (statusFilter !== "active")
    activeFilters.push({
      key: "status",
      label: t("filterChipStatus", {
        value: statusFilter === "all" ? t("all") : t("wlStatusInactive"),
      }),
      onClear: () => setStatusFilter("active"),
    });
  if (query.trim())
    activeFilters.push({
      key: "q",
      label: t("filterChipSearch", { value: query.trim() }),
      onClear: () => setQuery(""),
    });

  async function deactivate(entry: WatchlistEntry) {
    const ok = await confirm({
      title: t("wlDeactivate"),
      message: t("wlDeactivateConfirm"),
      confirmLabel: t("wlDeactivate"),
      danger: true,
    });
    if (!ok) return;
    try {
      await deactivateWatchlistEntry(entry.id);
      toast(t("wlEntryDeactivated"));
      void load();
    } catch (e) {
      toast(e instanceof Error ? e.message : t("loadError"), "error");
    }
  }

  // Selected entries that can still be deactivated (already-inactive rows skip).
  const bulkTargets = useMemo(
    () => entries.filter((e) => selection.isSelected(e.id) && e.status === "active"),
    [entries, selection],
  );

  async function bulkDeactivate() {
    if (!manager || bulkTargets.length === 0) return;
    // One ConfirmDialog for the whole batch (issue #102).
    const ok = await confirm({
      title: t("bulkDeactivateTitle", { n: bulkTargets.length }),
      message: t("bulkDeactivateConfirm", { n: bulkTargets.length }),
      confirmLabel: t("bulkDeactivate"),
      danger: true,
    });
    if (!ok) return;
    setBulkOutcomes(null);
    setBulkProgress({ done: 0, total: bulkTargets.length, outcomes: [], running: true });
    const outcomes = await runBulk(
      bulkTargets.map((e) => ({ id: e.id, label: e.name })),
      (id) => deactivateWatchlistEntry(id),
      setBulkProgress,
    );
    setBulkOutcomes(outcomes);
    const { ok: okN, failed } = summarizeOutcomes(outcomes);
    toast(
      failed === 0 ? t("bulkOk", { n: okN }) : `${t("bulkOk", { n: okN })} · ${t("bulkFailed", { n: failed })}`,
      failed === 0 ? "success" : "error",
    );
    selection.clear();
    void load();
  }

  return (
    <div>
      <SectionHeader
        title={t("watchlistTitle")}
        subtitle={t("watchlistSubtitle")}
        action={
          <div className="flex flex-wrap items-center gap-2">
            {/* A10: keep the controls visible but disabled for non-managers,
                with a "Requires manager" hint, instead of a mystery gap. The
                server enforces the gate regardless. */}
            <Button
              variant="secondary"
              onClick={() => setImporting(true)}
              disabled={!manager}
              title={manager ? undefined : t("requiresManagerShort")}
            >
              <IconUpload className="h-4 w-4" /> {t("wlImportCsv")}
            </Button>
            <Button
              variant="primary"
              onClick={() => setAdding(true)}
              disabled={!manager}
              title={manager ? undefined : t("requiresManagerShort")}
            >
              <IconPlus className="h-4 w-4" /> {t("wlAddEntry")}
            </Button>
          </div>
        }
      />

      {/* Manager-only RBAC notice */}
      <div className="note blue" style={{ marginBottom: 16 }}>
        <IconShield />
        <div>
          {t("watchlistManagedNote")}
          {!manager && <span className="ms-1">&middot; {t("wlManagerOnly")}</span>}
        </div>
      </div>

      {/* Toolbar / filter bar */}
      <FilterToolbar
        className="sticky"
        filters={
          <>
            <input
              className={`${fieldClass} max-w-xs`}
              placeholder={t("wlSearchPlaceholder")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={t("search")}
            />
            <Segmented<StatusFilter>
              value={statusFilter}
              onChange={setStatusFilter}
              ariaLabel={t("filterStatus")}
              options={[
                { value: "active", label: `${t("wlStatusActive")} (${statusCounts.active})` },
                { value: "inactive", label: `${t("wlStatusInactive")} (${statusCounts.inactive})` },
                { value: "all", label: `${t("all")} (${statusCounts.all})` },
              ]}
            />
            <button
              type="button"
              className="lnk"
              style={{ fontSize: 12, alignSelf: "center" }}
              onClick={() => downloadTemplate()}
            >
              {t("wlDownloadTemplate")}
            </button>
          </>
        }
        viewControls={
          <SavedViews
            page="watchlist"
            current={viewParams}
            canSave={activeFilters.length > 0}
            onApply={applyView}
            onSaved={(name) => toast(t("saveViewToast", { name }))}
          />
        }
      />

      <FilterBar filters={activeFilters} onClearAll={clearAllFilters} />

      <SelectionBar count={selection.count} onClear={selection.clear}>
        {manager ? (
          <Button variant="danger" className="sm" onClick={() => void bulkDeactivate()}>
            {t("bulkDeactivate")}
          </Button>
        ) : (
          <PermissionNote />
        )}
      </SelectionBar>

      <DataState loading={loading} error={error} onRetry={load} empty={entries.length === 0}>
        {entries.length === 0 ? (
          <EmptyState icon={<IconList className="h-8 w-8" />} message={t("wlNoEntries")} />
        ) : (
          <Card>
            <TableScroll>
              <table className="tbl">
              <thead>
                <tr>
                  <SelectAllHeader
                    state={selection.headerStateFor(visible.map((e) => e.id))}
                    onToggle={() => selection.toggleVisible(visible.map((e) => e.id))}
                    label={t("selectAllRows")}
                  />
                  {(
                    [
                      ["id", t("wlColId")],
                      ["name", t("wlColName")],
                      ["type", t("wlColType")],
                      ["nationality", t("wlColNationality")],
                      ["dob", t("wlColDob")],
                    ] as [SortKey, string][]
                  ).map(([key, label]) => (
                    <SortableTh
                      key={key}
                      label={label}
                      sortKey={key}
                      sort={sort}
                      onSort={(k) => setSort(nextSort(sort, k, SORT_DEFAULT[k]))}
                    />
                  ))}
                  <th>{t("wlColTopics")}</th>
                  <SortableTh
                    label={t("wlColStatus")}
                    sortKey="status"
                    sort={sort}
                    onSort={(k) => setSort(nextSort(sort, k, SORT_DEFAULT[k]))}
                  />
                  {manager && <th style={{ textAlign: "end" }}>{t("colActions")}</th>}
                </tr>
              </thead>
              <tbody>
                {visible.map((e) => {
                  const open = expandedId === e.id;
                  return (
                    <Fragment key={e.id}>
                      <tr
                        {...clickableRowProps(() => setExpandedId(open ? null : e.id), {
                          expanded: open,
                        })}
                        title={t("clickForDetails")}
                      >
                        <RowCheckbox
                          checked={selection.isSelected(e.id)}
                          label={t("selectRow", { name: e.name })}
                          onToggle={(shiftKey) =>
                            selection.toggle(e.id, { ordered: visible.map((r) => r.id), shiftKey })
                          }
                        />
                        <td className="miniid">{e.id}</td>
                        <td>
                          <span className="name">{e.name}</span>
                          <IconChevron
                            className={`ms-2 inline h-3.5 w-3.5 transition ${open ? "rotate-90" : "rtl:rotate-180"}`}
                            style={{ color: "var(--ink-3)" }}
                          />
                          {e.aliases.length > 0 && (
                            <span className="sub block">
                              {t("aliases")}: {e.aliases.join(", ")}
                            </span>
                          )}
                        </td>
                        <td>{t(`entity_${e.schema}`)}</td>
                        <td>{e.nationality ?? "—"}</td>
                        <td>{e.birthDate ?? "—"}</td>
                        <td>
                          <TopicPills topics={e.topics} max={3} />
                        </td>
                        <td>
                          <StatusTag status={e.status} />
                        </td>
                        {manager && (
                          <td>
                            <div className="flex justify-end gap-2">
                              <Button
                                variant="ghost"
                                className="sm"
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  setEditing(e);
                                }}
                              >
                                {t("wlEdit")}
                              </Button>
                              {e.status === "active" && (
                                <Button
                                  variant="danger"
                                  className="sm"
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    void deactivate(e);
                                  }}
                                >
                                  {t("wlDeactivate")}
                                </Button>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                      {open && (
                        <tr>
                          <td
                            colSpan={manager ? 9 : 8}
                            style={{ background: "var(--surface-2)", padding: "14px 18px" }}
                          >
                            <EntryDetail entry={e} lang={i18n.language} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
              </table>
            </TableScroll>
          </Card>
        )}
      </DataState>

      {/* Import history */}
      <ImportHistory imports={imports} lang={i18n.language} />

      {(adding || editing) && (
        <EntryDialog
          entry={editing}
          onClose={() => {
            setAdding(false);
            setEditing(null);
          }}
          onSaved={() => {
            setAdding(false);
            setEditing(null);
            toast(t("wlEntrySaved"));
            void load();
          }}
          onError={(msg) => toast(msg, "error")}
        />
      )}

      {importing && (
        <ImportDialog
          onClose={() => setImporting(false)}
          onCommitted={(res) => {
            setImporting(false);
            toast(t("wlImportCommitted", { valid: res.valid }));
            void load();
          }}
        />
      )}

      {(bulkProgress || bulkOutcomes) && (
        <BulkReport
          title={t("bulkDeactivateTitle", { n: bulkOutcomes?.length ?? bulkProgress?.total ?? 0 })}
          progress={bulkProgress}
          outcomes={bulkOutcomes}
          onClose={() => {
            setBulkProgress(null);
            setBulkOutcomes(null);
          }}
        />
      )}

      {confirmDialog}
    </div>
  );
}

/** Row pop-down: the entry's full record — identifiers, notes and audit —
 *  so a click answers "who is this and why are they listed?" in place. */
function EntryDetail({ entry, lang }: { entry: WatchlistEntry; lang: string }) {
  const { t } = useTranslation();
  const hasIdentifiers =
    entry.idNumber || entry.passportNumber || entry.registrationNumber || entry.address;
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <dl className="kv-list">
        <dt>{t("aliases")}</dt>
        <dd>{entry.aliases.length > 0 ? <PillList items={entry.aliases} max={10} /> : "—"}</dd>
        <dt>{t("wlColTopics")}</dt>
        <dd>
          <TopicPills topics={entry.topics} max={10} />
        </dd>
        {entry.idNumber && (
          <>
            <dt>{t("fldIdNumber")}</dt>
            <dd className="mono">{entry.idNumber}</dd>
          </>
        )}
        {entry.passportNumber && (
          <>
            <dt>{t("fldPassport")}</dt>
            <dd className="mono">{entry.passportNumber}</dd>
          </>
        )}
        {entry.registrationNumber && (
          <>
            <dt>{t("fldRegistration")}</dt>
            <dd className="mono">{entry.registrationNumber}</dd>
          </>
        )}
        {entry.address && (
          <>
            <dt>{t("fldAddress")}</dt>
            <dd>{entry.address}</dd>
          </>
        )}
        {!hasIdentifiers && (
          <>
            <dt>{t("attributes")}</dt>
            <dd className="muted">{t("wlNoDetail")}</dd>
          </>
        )}
      </dl>
      <dl className="kv-list">
        <dt>{t("wlNotes")}</dt>
        <dd>{entry.notes || "—"}</dd>
        <dt>{t("colSource")}</dt>
        <dd className="mono">{entry.source}</dd>
        <dt>{t("wlCreatedBy")}</dt>
        <dd>
          {entry.createdBy || "—"} · {formatDateTime(entry.createdTs, lang)}
        </dd>
        <dt>{t("wlUpdatedBy")}</dt>
        <dd>
          {entry.updatedBy || "—"} · {formatDateTime(entry.updatedTs, lang)}
        </dd>
      </dl>
    </div>
  );
}

function StatusTag({ status }: { status: "active" | "inactive" }) {
  const { t } = useTranslation();
  return (
    <span className={`pill ${status === "active" ? "green" : "gray"}`}>
      <span className="dot" style={{ background: status === "active" ? "var(--green)" : "var(--ink-3)" }} />
      {t(status === "active" ? "wlStatusActive" : "wlStatusInactive")}
    </span>
  );
}

function downloadTemplate() {
  // Route through the shared download() so the template carries the same UTF-8
  // BOM as every other export (Excel mis-sniffs BOM-less CSV and garbles
  // Arabic — issue #361).
  download("watchlist-template.csv", CSV_TEMPLATE);
}

/** Add / edit entry form — slides in from the end as a drawer. */
function EntryDialog({
  entry,
  onClose,
  onSaved,
  onError,
}: {
  entry: WatchlistEntry | null;
  onClose: () => void;
  onSaved: () => void;
  onError: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const editingExisting = entry !== null;
  const [form, setForm] = useState({
    id: entry?.id ?? "",
    schema: entry?.schema ?? "Person",
    name: entry?.name ?? "",
    birthDate: entry?.birthDate ?? "",
    nationality: entry?.nationality ?? "",
    idNumber: entry?.idNumber ?? "",
    passportNumber: entry?.passportNumber ?? "",
    registrationNumber: entry?.registrationNumber ?? "",
    address: entry?.address ?? "",
    aliases: (entry?.aliases ?? []).join("; "),
    topics: (entry?.topics ?? ["sanction"]).join("; "),
    notes: entry?.notes ?? "",
  });
  const [saving, setSaving] = useState(false);

  const set = (k: keyof typeof form, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const splitList = (s: string) => s.split(";").map((x) => x.trim()).filter(Boolean);

  async function submit() {
    if (!form.name.trim()) return;
    setSaving(true);
    const person = form.schema === "Person";
    const payload: WatchlistEntryInput = {
      schema: form.schema,
      name: form.name.trim(),
      birthDate: form.birthDate.trim() || null,
      nationality: form.nationality.trim() || null,
      idNumber: (person && form.idNumber.trim()) || null,
      passportNumber: (person && form.passportNumber.trim()) || null,
      registrationNumber: (!person && form.registrationNumber.trim()) || null,
      address: form.address.trim() || null,
      aliases: splitList(form.aliases),
      topics: splitList(form.topics),
      notes: form.notes.trim() || null,
    };
    try {
      if (editingExisting && entry) {
        await updateWatchlistEntry(entry.id, payload);
      } else {
        await createWatchlistEntry({ ...payload, id: form.id.trim() || undefined });
      }
      onSaved();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "error";
      onError(msg.includes("409") ? t("wlDuplicateId") : msg);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Drawer
      title={editingExisting ? t("wlEditEntry") : t("wlAddEntry")}
      width={520}
      onClose={onClose}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" onClick={submit} disabled={!form.name.trim() || saving}>
            {t("save")}
          </Button>
        </div>
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t("name")}>
          <input className={fieldClass} value={form.name} onChange={(e) => set("name", e.target.value)} />
        </Field>
        <div className="field">
          <span className="lbl">{t("entityType")}</span>
          <Segmented
            value={form.schema}
            onChange={(v) => set("schema", v)}
            ariaLabel={t("entityType")}
            options={ENTITY_TYPES.map((s) => ({ value: s as string, label: t(`entity_${s}`) }))}
          />
        </div>
        <Field label={t("birthDate")}>
          <input className={fieldClass} value={form.birthDate} onChange={(e) => set("birthDate", e.target.value)} />
        </Field>
        <Field label={t("nationality")}>
          <input className={fieldClass} value={form.nationality} onChange={(e) => set("nationality", e.target.value)} />
        </Field>
        {form.schema === "Person" ? (
          <>
            <Field label={`${t("fldIdNumber")} (${t("optional")})`}>
              <input
                className={fieldClass}
                value={form.idNumber}
                onChange={(e) => set("idNumber", e.target.value)}
                placeholder={t("fldIdNumberPlaceholder")}
              />
            </Field>
            <Field label={`${t("fldPassport")} (${t("optional")})`}>
              <input
                className={fieldClass}
                value={form.passportNumber}
                onChange={(e) => set("passportNumber", e.target.value)}
                placeholder={t("fldPassportPlaceholder")}
              />
            </Field>
          </>
        ) : (
          <Field label={`${t("fldRegistration")} (${t("optional")})`}>
            <input
              className={fieldClass}
              value={form.registrationNumber}
              onChange={(e) => set("registrationNumber", e.target.value)}
              placeholder={t("fldRegistrationPlaceholder")}
            />
          </Field>
        )}
        <Field label={`${t("fldAddress")} (${t("optional")})`}>
          <input
            className={fieldClass}
            value={form.address}
            onChange={(e) => set("address", e.target.value)}
            placeholder={t("fldAddressPlaceholder")}
          />
        </Field>
        <Field label={t("wlAliases")} hint={t("wlAliasesHint")}>
          <input className={fieldClass} value={form.aliases} onChange={(e) => set("aliases", e.target.value)} />
        </Field>
        <Field label={t("wlTopics")} hint={t("wlAliasesHint")}>
          <input className={fieldClass} value={form.topics} onChange={(e) => set("topics", e.target.value)} />
        </Field>
        {!editingExisting && (
          <Field label={t("wlId")} hint={t("wlIdHint")}>
            <input className={fieldClass} value={form.id} onChange={(e) => set("id", e.target.value)} />
          </Field>
        )}
        <div className="sm:col-span-2">
          <Field label={t("wlNotes")}>
            <textarea
              className={fieldClass}
              rows={2}
              value={form.notes}
              onChange={(e) => set("notes", e.target.value)}
            />
          </Field>
        </div>
      </div>
    </Drawer>
  );
}

/** CSV upload → dry-run preview → commit. */
function ImportDialog({
  onClose,
  onCommitted,
}: {
  onClose: () => void;
  onCommitted: (res: ImportResult) => void;
}) {
  const { t } = useTranslation();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  async function pick(f: File | null) {
    setFile(f);
    setPreview(null);
    setErr(null);
    if (!f) return;
    setBusy(true);
    try {
      setPreview(await importWatchlistCsv(f, false)); // dry-run
    } catch (e) {
      setErr(e instanceof Error ? e.message : "error");
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!file) return;
    setBusy(true);
    try {
      onCommitted(await importWatchlistCsv(file, true));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer title={t("wlImportTitle")} width={640} onClose={onClose}>
      <p className="muted" style={{ fontSize: 13, marginBottom: 14 }}>{t("wlImportIntro")}</p>

      <div className="note blue" style={{ marginBottom: 14 }}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4M12 16h.01" />
        </svg>
        <div style={{ fontSize: 12 }}>{t("wlImportDryRunNote")}</div>
      </div>

      <div className="flex items-center gap-3" style={{ marginBottom: 4 }}>
        <input
          ref={inputRef}
          type="file"
          accept=".csv,text/csv"
          aria-label={t("wlImportPickFile")}
          onChange={(e) => pick(e.target.files?.[0] ?? null)}
          style={{ fontSize: 13, color: "var(--ink-2)" }}
        />
        {busy && <span className="muted" style={{ fontSize: 12 }}>{t("wlImportValidating")}</span>}
      </div>

      {err && (
        <div className="note red" style={{ marginTop: 12 }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M12 9v4M12 17h.01" />
            <path d="M10.3 4 2.6 17a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4a2 2 0 0 0-3.4 0Z" />
          </svg>
          <div>{err}</div>
        </div>
      )}

      {preview && (
        <div style={{ marginTop: 16 }}>
          <div className="flex flex-wrap gap-4" style={{ marginBottom: 12 }} data-testid="import-summary">
            <ImportStat label={t("wlImportTotal")} value={preview.totalRows} />
            <ImportStat label={t("wlImportValid")} value={preview.valid} tone="green" />
            <ImportStat label={t("wlImportRejected")} value={preview.rejected} tone="red" />
            <ImportStat label={t("wlImportDuplicates")} value={preview.duplicates} tone="amber" />
          </div>

          <TableScroll maxBlockSize={224} style={{ borderRadius: "var(--radius-sm)", border: "1px solid var(--line)" }}>
            <table className="tbl">
              <thead>
                <tr>
                  <th>{t("wlImportRowCol")}</th>
                  <th>{t("wlColName")}</th>
                  <th>{t("wlImportResultCol")}</th>
                  <th>{t("wlImportErrorsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {preview.preview.map((r) => (
                  <tr key={r.row}>
                    <td className="miniid">{r.row}</td>
                    <td className="name">{r.name ?? "—"}</td>
                    <td>
                      {!r.ok ? (
                        <span className="pill red">{t("wlImportRejectedRow")}</span>
                      ) : r.duplicate ? (
                        <span className="pill amber">{t("wlImportDuplicate")}</span>
                      ) : (
                        <span className="pill green">{t("wlImportOk")}</span>
                      )}
                    </td>
                    <td className="muted" style={{ fontSize: 12 }}>{r.errors.join("; ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>

          <div className="flex justify-end gap-2" style={{ marginTop: 14 }}>
            <Button variant="ghost" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button variant="primary" onClick={commit} disabled={busy || preview.valid === 0}>
              {busy ? t("wlImportCommitting") : t("wlImportCommit")}
            </Button>
          </div>
        </div>
      )}
    </Drawer>
  );
}

function ImportStat({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: "green" | "red" | "amber";
}) {
  const colorMap = {
    green: "var(--green)",
    red: "var(--red)",
    amber: "var(--amber)",
  };
  return (
    <div>
      <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.04em", textTransform: "uppercase", color: "var(--ink-3)", marginBottom: 3 }}>
        {label}
      </div>
      <div
        style={{
          fontFamily: "var(--display)",
          fontSize: 24,
          fontWeight: 600,
          letterSpacing: "-0.02em",
          color: tone ? colorMap[tone] : "var(--ink)",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {value}
      </div>
    </div>
  );
}

function ImportHistory({ imports, lang }: { imports: WatchlistImport[]; lang: string }) {
  const { t } = useTranslation();
  if (imports.length === 0) return null;
  return (
    <div style={{ marginTop: 32 }}>
      <div
        style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: "0.06em",
          textTransform: "uppercase",
          color: "var(--ink-3)",
          marginBottom: 8,
        }}
      >
        {t("wlImportHistory")}
      </div>
      <Card>
        {imports.map((imp, idx) => (
          <div
            key={imp.id}
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 10,
              padding: "10px 18px",
              borderBottom: idx < imports.length - 1 ? "1px solid var(--line)" : undefined,
              fontSize: 13,
            }}
          >
            <span className="miniid">{imp.filename}</span>
            <span className={`pill ${imp.committed ? "green" : "gray"}`}>
              {t(imp.committed ? "wlImportCommittedTag" : "wlImportDryRunTag")}
            </span>
            <span style={{ color: "var(--ink-2)" }}>
              {t("wlImportBatchSummary", {
                valid: imp.valid,
                rejected: imp.rejected,
                duplicates: imp.duplicates,
              })}
            </span>
            <span className="miniid" style={{ marginInlineStart: "auto" }}>
              {formatDateTime(imp.ts, lang)}
            </span>
          </div>
        ))}
      </Card>
    </div>
  );
}
