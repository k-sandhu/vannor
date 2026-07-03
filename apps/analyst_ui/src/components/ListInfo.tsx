/** ListBadge / ListBadges (issue #308) — a list/dataset code rendered as a chip
 *  with its human title + a category tone, plus a hover/focus/click POPOVER that
 *  explains what the list IS and WHAT BEING ON IT MEANS for AML. The whole point:
 *  a non-expert analyst seeing "us_ofac_sdn" learns it is a US Treasury asset
 *  freeze (escalate) and not, say, a PEP list (enhanced diligence).
 *
 *  Metadata comes from `useListMeta()` (cached `GET /sanctions/lists`); when a
 *  code is unknown or the endpoint is unavailable the chip falls back to a
 *  humanized name + a category-default blurb — never a bare code with no context.
 *
 *  Chips look like the existing PillList chips (small, toned) so this is an
 *  unobtrusive upgrade; the popover is the new affordance. RTL-safe: logical
 *  positioning + tokens only, no hard-coded colours.
 *
 *  The popover is rendered through a PORTAL to `document.body` and positioned from
 *  the chip's `getBoundingClientRect()` (PR #309 review): on the screening hits
 *  surface the chip lives inside `HitsTable`'s `card` (`overflow:hidden`) and
 *  `.tbl-wrap` (`overflow:auto`), so an in-flow absolute popover gets clipped. The
 *  portal escapes those clipping ancestors; the panel flips above/below and clamps
 *  horizontally to stay on-screen, and repositions/closes on scroll + resize.
 *
 *  It is a FOCUS-MANAGED disclosure, not a `role="tooltip"`: the panel carries an
 *  interactive "View source" link, so a tooltip (a) hides on the trigger's blur —
 *  which would fire as a keyboard user tabs toward the link — and (b) must not have
 *  interactive descendants per ARIA. Instead the panel stays open while focus is in
 *  the chip OR the panel, and closes on Escape / outside-click / focus leaving both.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { formatDate } from "../lib/format";
import {
  categoryLabelKey,
  categoryMeaningKey,
  resolveList,
  useListMeta,
  type ListTone,
} from "../lib/listMeta";
import type { ListInfo } from "../api";

const TONE_CLASS: Record<ListTone, string> = {
  red: "red",
  amber: "amber",
  purple: "purple",
  blue: "blue",
  gray: "gray",
};

const POP_WIDTH = 280; // keep in sync with `.listinfo-pop` inline-size
const VIEWPORT_MARGIN = 8; // min gap from a viewport edge
const ANCHOR_GAP = 6; // gap between the chip and the panel

interface PopPos {
  top: number;
  left: number;
  /** Placement actually used, so the panel can flip its little arrow if needed. */
  placement: "top" | "bottom";
}

/** Compute a viewport-clamped position for the panel from the chip's rect. The
 *  panel prefers to sit ABOVE the chip; if there isn't room it flips below. The
 *  left edge is clamped so a chip near the inline edge keeps the panel on-screen. */
function computePos(anchor: DOMRect, panelHeight: number): PopPos {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const spaceAbove = anchor.top;
  const spaceBelow = vh - anchor.bottom;
  // Prefer above (matches the original design); flip below when above can't fit
  // but below can.
  const placeBelow =
    spaceAbove < panelHeight + ANCHOR_GAP && spaceBelow > spaceAbove;
  const top = placeBelow
    ? anchor.bottom + ANCHOR_GAP
    : anchor.top - panelHeight - ANCHOR_GAP;
  // Align the panel's inline-start with the chip, then clamp into the viewport.
  let left = anchor.left;
  const maxLeft = vw - POP_WIDTH - VIEWPORT_MARGIN;
  if (left > maxLeft) left = maxLeft;
  if (left < VIEWPORT_MARGIN) left = VIEWPORT_MARGIN;
  return {
    top: Math.max(VIEWPORT_MARGIN, top),
    left,
    placement: placeBelow ? "bottom" : "top",
  };
}

/** One list chip + its explanatory popover. Opens on hover, focus or click and
 *  closes on Escape, outside-click, mouse-leave, or focus leaving both the chip
 *  and the panel. The panel is portaled to `document.body` so it escapes the
 *  clipped (`overflow:hidden`/`auto`) table containers it renders inside.
 *
 *  It is a focus-managed disclosure (a button with `aria-expanded` +
 *  `aria-controls`, panel `role="dialog"`), NOT an ARIA tooltip — the panel holds
 *  an interactive "View source" link that must stay reachable by keyboard.
 *
 *  `meta` can be passed explicitly (tests, shared lookups); otherwise the chip
 *  reads the shared cache via `useListMeta`. */
export function ListBadge({
  code,
  meta,
}: {
  code: string;
  /** Override the shared metadata cache (tests / pre-resolved lookups). */
  meta?: Map<string, ListInfo> | null;
}) {
  const { t, i18n } = useTranslation();
  const shared = useListMeta();
  const lookup = meta !== undefined ? meta : shared;
  const r = resolveList(code, lookup);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<PopPos | null>(null);
  const closeTimer = useRef<number | null>(null);
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  // Set true right before we programmatically return focus to the chip on close,
  // so the chip's onFocus doesn't immediately re-open the panel.
  const reopenGuard = useRef(false);
  const popId = useId();

  // A small leave-delay so moving the pointer from the chip onto the popover
  // (to click the source link) doesn't dismiss it.
  function scheduleClose() {
    if (closeTimer.current != null) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setOpen(false), 120);
  }
  function cancelClose() {
    if (closeTimer.current != null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }

  // Position the panel from the chip's rect once it is open (and its height is
  // known). useLayoutEffect avoids a one-frame flash at the wrong spot.
  const reposition = useCallback(() => {
    const anchor = chipRef.current?.getBoundingClientRect();
    if (!anchor) return;
    const h = panelRef.current?.offsetHeight ?? 0;
    setPos(computePos(anchor, h));
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    reposition();
  }, [open, reposition]);

  // Keep the panel anchored on scroll/resize. A scroll inside the clipped table
  // would otherwise leave the portaled panel floating where the chip used to be,
  // so we recompute (and the capture phase catches scrolls in nested containers).
  useEffect(() => {
    if (!open) return;
    function onScrollOrResize() {
      reposition();
    }
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [open, reposition]);

  // Outside-click closes. The panel is portaled out of the chip's DOM subtree, so
  // "outside" means outside BOTH the chip and the panel.
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      const target = e.target as Node;
      if (chipRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // Clear any pending timer on unmount.
  useEffect(() => () => cancelClose(), []);

  // Focus left BOTH the chip and the panel → close. Because the panel is
  // portaled, a blur on the chip whose `relatedTarget` is the source link is NOT
  // a real exit; we only close when focus lands outside both elements. This keeps
  // the "View source" link reachable by keyboard (tabbing to it doesn't dismiss).
  function handleFocusOut(e: { relatedTarget: EventTarget | null }) {
    const next = e.relatedTarget as Node | null;
    // No relatedTarget (focus moved to body / non-focusable) → defer to a tick so
    // a same-gesture focus move into the panel can settle, then re-check.
    if (next && (chipRef.current?.contains(next) || panelRef.current?.contains(next))) {
      return;
    }
    scheduleClose();
  }

  const catLabel = t(categoryLabelKey(r.category));
  // "What being on it means": real metadata first, else the category default.
  const meaning = r.meaning && r.meaning.trim() ? r.meaning : t(categoryMeaningKey(r.category));
  const description = r.description && r.description.trim() ? r.description : null;
  const lastExportLabel =
    r.lastExport != null
      ? t("listLastExport", { date: formatDate(r.lastExport, i18n.language) })
      : null;

  return (
    <span
      className="listbadge"
      onMouseEnter={() => {
        cancelClose();
        setOpen(true);
      }}
      onMouseLeave={scheduleClose}
    >
      <button
        ref={chipRef}
        type="button"
        className={`pill ${TONE_CLASS[r.tone]} listbadge-chip`}
        style={{ fontSize: 11 }}
        aria-haspopup="dialog"
        aria-controls={open ? popId : undefined}
        aria-expanded={open}
        onFocus={() => {
          // A close-driven refocus (Escape returning focus here) must not re-open.
          if (reopenGuard.current) {
            reopenGuard.current = false;
            return;
          }
          cancelClose();
          setOpen(true);
        }}
        onBlur={handleFocusOut}
        onClick={(e) => {
          // Don't also trigger an enclosing clickable row (e.g. a HitsTable row
          // opening its detail drawer) — a chip click only toggles its popover.
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) {
            e.stopPropagation();
            setOpen(false);
          }
        }}
        title={r.title}
      >
        {r.title}
      </button>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            id={popId}
            role="dialog"
            aria-label={r.title}
            className="listinfo-pop"
            data-testid="listinfo-popover"
            data-placement={pos?.placement ?? "top"}
            style={{
              position: "fixed",
              top: pos?.top ?? -9999,
              left: pos?.left ?? -9999,
              // Hide until positioned to avoid a flash at the wrong spot.
              visibility: pos ? "visible" : "hidden",
            }}
            onMouseEnter={cancelClose}
            onMouseLeave={scheduleClose}
            onFocus={cancelClose}
            onBlur={handleFocusOut}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setOpen(false);
                // Return focus to the chip so keyboard focus isn't dropped to
                // <body>. Guard the chip's onFocus (which would otherwise re-open)
                // by marking that this focus is a close-driven return.
                reopenGuard.current = true;
                chipRef.current?.focus();
              }
            }}
          >
            <span className="listinfo-head">
              <span className="listinfo-title">{r.title}</span>
              <span className={`pill ${TONE_CLASS[r.tone]}`} style={{ fontSize: 10.5 }}>
                {catLabel}
              </span>
            </span>
            <code className="listinfo-code mono">{r.name}</code>
            {r.authority && <span className="listinfo-authority">{r.authority}</span>}
            {description && <span className="listinfo-desc">{description}</span>}
            <span className="listinfo-meaning">
              <span className="listinfo-meaning-label">{t("listMeaningLabel")}</span>
              <span>{meaning}</span>
            </span>
            {(r.entityCount != null || lastExportLabel) && (
              <span className="listinfo-meta">
                {r.entityCount != null && (
                  <span>{t("listEntityCount", { n: r.entityCount.toLocaleString() })}</span>
                )}
                {lastExportLabel && <span>{lastExportLabel}</span>}
              </span>
            )}
            {r.sourceUrl && (
              <a
                className="lnk listinfo-source"
                href={r.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("listSourceLink")} →
              </a>
            )}
            {!r.known && <span className="listinfo-unknown muted">{t("listUnknownNote")}</span>}
          </div>,
          document.body,
        )}
    </span>
  );
}

/** A capped row of `ListBadge` chips with a "+N more" expander — the contextual
 *  replacement for `PillList`/`datasets.join(", ")` of raw list codes. Shares one
 *  metadata lookup across all chips so the endpoint is hit once. */
export function ListBadges({ codes, max = 8 }: { codes: string[]; max?: number }) {
  const { t } = useTranslation();
  const meta = useListMeta();
  const [expanded, setExpanded] = useState(false);
  if (codes.length === 0) return <>—</>;
  const hidden = codes.length - max;
  const shown = expanded ? codes : codes.slice(0, max);
  return (
    <span className="row wrap" style={{ gap: 4 }}>
      {shown.map((code, i) => (
        <ListBadge key={`${code}-${i}`} code={code} meta={meta} />
      ))}
      {hidden > 0 && (
        <button
          type="button"
          className="lnk pill-more"
          aria-expanded={expanded}
          onClick={(e) => {
            // The row can be selectable (HitsTable wires `clickableRowProps` when
            // `onSelect` is set); toggling the expander must NOT also select/open
            // the row. Stop the click from bubbling to the row handler.
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
        >
          {expanded ? t("showLess") : t("moreLists", { count: hidden })}
        </button>
      )}
    </span>
  );
}
