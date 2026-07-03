import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ReadinessItem, ReadinessState, ReadinessSummary } from "../lib/readiness";
import { IconAlert, IconCheck, IconClose } from "./icons";

// Shared readiness surface (issue #265, Track W). Consumes the pure helpers in
// lib/readiness.ts so the case panel (W1) and customer header (W3) render
// "decision-ready vs what's missing" identically. Tokens + .pill styles only;
// RTL-safe via the logical CSS in index.css.

/** Map a summary verdict onto a pill tone + label. */
const SUMMARY_PILL: Record<ReadinessSummary["state"], { tone: string; key: string }> = {
  ready: { tone: "green", key: "readinessReady" },
  review: { tone: "amber", key: "readinessReview" },
  blocked: { tone: "red", key: "readinessBlocked" },
};

const SUMMARY_DOT: Record<ReadinessSummary["state"], string> = {
  ready: "var(--green)",
  review: "var(--amber)",
  blocked: "var(--red)",
};

/** A pill summarising overall readiness: Ready (green) / Needs review (amber) /
 *  Blocked (red). The colour is reinforced by the localised label and a leading
 *  dot, so the state never rides on colour alone. */
export function ReadinessBadge({ summary }: { summary: ReadinessSummary }) {
  const { t } = useTranslation();
  const { tone, key } = SUMMARY_PILL[summary.state];
  return (
    <span className={`pill ${tone} readiness-badge`}>
      <span className="dot" style={{ background: SUMMARY_DOT[summary.state] }} />
      {t(key)}
    </span>
  );
}

/** Per-state icon. `ok` → ✓, `missing` → ✗, `warn` → ! ; `na` shows nothing. */
function StateIcon({ state }: { state: ReadinessState }) {
  if (state === "ok") return <IconCheck className="h-3.5 w-3.5" />;
  if (state === "missing") return <IconClose className="h-3.5 w-3.5" />;
  if (state === "warn") return <IconAlert className="h-3.5 w-3.5" />;
  return null;
}

/** A translation helper that treats a value as an i18n key but falls back to the
 *  raw value if no translation exists — lib/readiness emits i18n keys for known
 *  rows and raw text (e.g. an unknown doc type) otherwise. */
function useLabel() {
  const { t } = useTranslation();
  return (value: string) => t(value, value);
}

/** A checklist of readiness items: ✓ / ✗ / ! icon + label + optional detail.
 *  Rows are presentational by default; pass `onActivate` to make a row an
 *  actionable, keyboard-focusable button (e.g. "upload the missing passport").
 *  `na` items are hidden — they carry no signal worth a row. */
export function ReadinessChecklist({
  items,
  title,
  onActivate,
}: {
  items: ReadinessItem[];
  /** Optional heading; defaults to the shared "Readiness" title when omitted. */
  title?: ReactNode;
  /** When provided, each row becomes a focusable button invoking this with the
   *  item — the affordance for "resolve this gap". */
  onActivate?: (item: ReadinessItem) => void;
}) {
  const { t } = useTranslation();
  const label = useLabel();
  const shown = items.filter((i) => i.state !== "na");
  if (shown.length === 0) return null;
  const heading = title ?? t("readinessChecklistTitle");

  return (
    <div className="readiness-checklist">
      {heading && <p className="readiness-checklist-title">{heading}</p>}
      <ul className="readiness-rows">
        {shown.map((item) => {
          const rowBody = (
            <>
              <span className={`readiness-ic readiness-${item.state}`} aria-hidden="true">
                <StateIcon state={item.state} />
              </span>
              <span className="readiness-label">{label(item.label)}</span>
              {item.state === "missing" && (
                <span className="readiness-tag">{t("readinessMissing")}</span>
              )}
              {item.detail && <span className="readiness-detail">{label(item.detail)}</span>}
            </>
          );
          return (
            <li key={item.key} className={`readiness-row readiness-${item.state}`}>
              {onActivate ? (
                <button
                  type="button"
                  className="readiness-row-btn"
                  onClick={() => onActivate(item)}
                >
                  {rowBody}
                </button>
              ) : (
                rowBody
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
