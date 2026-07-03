import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { deleteView, listViews, saveView, type SavedView } from "../lib/views";
import { IconClose } from "./icons";
import { Tooltip } from "./ui";

/** Quick-apply menu for saved filter views (issue #103). Sits in a page's
 *  filter bar beside FilterBar; the page owns its filter↔URL state and supplies
 *  the current params (to save) + an `onApply` that restores a saved param set.
 *
 *  Storage lives in lib/views.ts (localStorage `aml.analyst.views.v1`), scoped
 *  per `page`. The menu lists each view (apply / delete) and a "Save current
 *  view" action that prompts for a name. `canSave` gates saving an empty
 *  (default) filterset. */
export function SavedViews({
  page,
  current,
  canSave,
  onApply,
  onSaved,
}: {
  page: string;
  current: Record<string, string>;
  canSave: boolean;
  onApply: (params: Record<string, string>) => void;
  /** Optional hook for a toast after a save. */
  onSaved?: (name: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [views, setViews] = useState<SavedView[]>(() => listViews(page));
  const ref = useRef<HTMLDivElement>(null);

  // Close on outside click / Escape — matches the topbar search popover.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function refresh() {
    setViews(listViews(page));
  }

  function save() {
    const name = window.prompt(t("saveViewPrompt"));
    if (name && name.trim()) {
      saveView(page, name.trim(), current);
      refresh();
      onSaved?.(name.trim());
    }
    setOpen(false);
  }

  function remove(name: string) {
    deleteView(page, name);
    refresh();
  }

  return (
    <div className="savedviews" ref={ref}>
      <button
        type="button"
        className="filt savedviews-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {t("savedViews")}
        {views.length > 0 ? ` (${views.length})` : ""}
        <span aria-hidden="true" style={{ marginInlineStart: 4 }}>
          ▾
        </span>
      </button>
      {open && (
        <div className="savedviews-menu" role="menu">
          {views.length === 0 ? (
            <p className="savedviews-empty muted">{t("savedViewsEmpty")}</p>
          ) : (
            views.map((v) => (
              <div key={v.name} className="savedviews-row" role="menuitem">
                <button
                  type="button"
                  className="savedviews-apply"
                  onClick={() => {
                    onApply(v.params);
                    setOpen(false);
                  }}
                >
                  {v.name}
                </button>
                <button
                  type="button"
                  className="iconbtn savedviews-del"
                  aria-label={t("deleteSavedView", { name: v.name })}
                  title={t("deleteSavedView", { name: v.name })}
                  onClick={() => remove(v.name)}
                >
                  <IconClose className="h-3.5 w-3.5" />
                </button>
              </div>
            ))
          )}
          {/* The disabled-reason hint is the flagship case for the styled
              tooltip: a native title= never renders on a disabled button, so
              "apply a filter first — nothing to save" was invisible exactly
              when the button was greyed out. The wrapper catches hover, so it
              shows on the disabled control. */}
          <Tooltip label={canSave ? t("tipSaveCurrentView") : t("saveViewHint")} placement="top">
            <button type="button" className="savedviews-save" disabled={!canSave} onClick={save}>
              {t("saveCurrentView")}
            </button>
          </Tooltip>
        </div>
      )}
    </div>
  );
}
