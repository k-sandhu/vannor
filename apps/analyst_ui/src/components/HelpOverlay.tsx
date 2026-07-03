import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useRouter } from "../router";
import { IconBook, IconCheck, IconHelp } from "./icons";

/** Floating help launcher pinned to the bottom-inline-start corner (the
 *  assistant FAB owns bottom-end). Hover or focus reveals quick links to the
 *  standalone Documentation and Features pages; click toggles it for touch.
 *  Mounted by AppShell, so it rides along every in-app screen but not the
 *  standalone doc pages themselves. */
export function HelpOverlay() {
  const { t } = useTranslation();
  const { navigate } = useRouter();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // Hover and focus reveal the links purely in CSS (:hover / :focus-within) —
  // the "hover links" affordance. The `open` state is only the click/touch
  // disclosure (CSS .open), so a pointer-less tap still works.
  //
  // Once toggled open by a tap, close on Escape or an outside click — the same
  // dismissal contract the topbar search + notifications popovers honor, so a
  // touch user isn't stuck with no keyboard way to dismiss it (the disclosure
  // previously only re-closed on a second tap of the trigger).
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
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

  return (
    <div className={`help-overlay${open ? " open" : ""}`} ref={rootRef}>
      <div className="help-overlay-links" role="group" aria-label={t("helpOverlayLabel")}>
        <button
          type="button"
          className="help-overlay-link"
          onClick={() => navigate("docs")}
        >
          <IconBook />
          <span>{t("helpOverlayDocs")}</span>
        </button>
        <button
          type="button"
          className="help-overlay-link"
          onClick={() => navigate("features")}
        >
          <IconCheck />
          <span>{t("helpOverlayFeatures")}</span>
        </button>
      </div>
      <button
        type="button"
        className="help-overlay-trigger"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={t("helpOverlayLabel")}
        title={t("helpOverlayHint")}
        onClick={() => setOpen((o) => !o)}
      >
        <IconHelp />
      </button>
    </div>
  );
}
