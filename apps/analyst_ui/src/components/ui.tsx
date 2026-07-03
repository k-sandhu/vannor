import {
  cloneElement,
  isValidElement,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, pct, relativeTime } from "../lib/format";
import type { GroupAggregate, RiskBand, SeverityBand } from "../lib/group";
import type { BulkOutcome, BulkProgress, HeaderState } from "../lib/selection";
import type { SortDir, SortState } from "../lib/sort";
import { sortTopicsBySeverity, topicFallback, topicLabelKey, topicTone } from "../lib/topics";
import type { Crumb } from "../lib/trail";
import type { CaseStatus, RiskLevel } from "../types";
import { Breadcrumbs } from "./Breadcrumbs";
import { IconCheck, IconClose, IconShield } from "./icons";

/** Surface container used across pages. */
export function Card({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={`card ${className}`}>{children}</div>;
}

/** Hover/focus hint bubble — the styled, accessible replacement for native
 *  `title=` on icon-only buttons and disabled-because-gated controls. Native
 *  titles are slow (~700ms), unthemed, and never appear on a disabled button;
 *  this shows on both hover and keyboard focus, is wired to the trigger via
 *  `aria-describedby` (so screen readers announce it), and — because the
 *  WRAPPER catches hover, not the button — the hint still shows over a disabled
 *  control, which is exactly where "why is this greyed out?" matters most.
 *
 *  Wrap a single focusable element: `<Tooltip label="…"><button …/></Tooltip>`.
 *  Reveal is pure CSS (`.tip-wrap:hover/:focus-within`, see index.css). It is
 *  positioned absolutely (no portal), so use it on chrome controls (topbar,
 *  page/drawer headers, filter bars) — not inside the overflow-clipped table
 *  scrollers, which would clip the bubble (a portal variant is a follow-up). */
export function Tooltip({
  label,
  placement = "top",
  children,
}: {
  label: string;
  placement?: "top" | "bottom";
  children: ReactElement;
}) {
  const id = useId();
  if (!isValidElement(children)) return <>{children}</>;
  const child = children as ReactElement<{ "aria-describedby"?: string }>;
  const describedBy = [child.props["aria-describedby"], id].filter(Boolean).join(" ");
  return (
    <span className="tip-wrap">
      {cloneElement(child, { "aria-describedby": describedBy })}
      <span role="tooltip" id={id} className={`tip-bubble tip-${placement}`}>
        {label}
      </span>
    </span>
  );
}

/** Bounded table scroller. Sticky headers are scoped to `.tbl-wrap` so table
 *  headers pin inside the card/listing instead of the whole page. */
export function TableScroll({
  children,
  className = "",
  style,
  maxBlockSize,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { maxBlockSize?: CSSProperties["maxBlockSize"] }) {
  const mergedStyle = maxBlockSize == null ? style : { ...style, maxBlockSize };
  return (
    <div className={`tbl-wrap ${className}`.trim()} style={mergedStyle} {...rest}>
      {children}
    </div>
  );
}

/** Page header — contextual breadcrumb trail (#199), title, optional
 *  description, right-aligned actions. The trail renders only when it has depth
 *  (> 1), so a freshly-loaded top-level page shows no lone crumb. */
export function SectionHeader({
  title,
  subtitle,
  action,
  lineage,
}: {
  title: string;
  subtitle?: string;
  action?: ReactNode;
  /** Data-derived ownership chain for the page's current record (#215). When
   *  present, `Breadcrumbs` offers a Path/Lineage toggle. */
  lineage?: Crumb[];
}) {
  return (
    <>
      <Breadcrumbs lineage={lineage} />
      <div className="pagehead">
        <div>
          <div className="pt">{title}</div>
          {subtitle && <div className="pd">{subtitle}</div>}
        </div>
        {action && <div className="ph-actions">{action}</div>}
      </div>
    </>
  );
}

const RISK_PILL: Record<RiskLevel, string> = {
  high: "red",
  medium: "amber",
  low: "green",
};

const RISK_DOT: Record<RiskLevel, string> = {
  high: "var(--red)",
  medium: "var(--amber)",
  low: "var(--green)",
};

export type RiskBandSource = "client" | "server";

export function RiskSourcePill({ source }: { source: RiskBandSource }) {
  const { t } = useTranslation();
  return (
    <span className="pill gray" style={{ fontSize: 11 }}>
      {t(source === "client" ? "riskSourceClientShort" : "riskSourceServerShort")}
    </span>
  );
}

export function RiskColumnLabel({ source }: { source: RiskBandSource }) {
  const { t } = useTranslation();
  return (
    <span className="row wrap" style={{ gap: 6, alignItems: "center" }}>
      <span>{t("colRisk")}</span>
      <RiskSourcePill source={source} />
    </span>
  );
}

/** Coloured risk pill (High / Medium / Low), localised. */
export function RiskBadge({ level }: { level: RiskLevel }) {
  const { t } = useTranslation();
  return (
    <span className={`pill ${RISK_PILL[level]}`}>
      <span className="dot" style={{ background: RISK_DOT[level] }} />
      {t(`risk_${level}`)}
    </span>
  );
}

/** Score chip + a thin proportional bar. */
export function ScoreBar({ score, level }: { score: number; level: RiskLevel }) {
  const color = RISK_DOT[level];
  return (
    <span className="scorebar">
      <span className="track">
        <span
          className="fill"
          style={{
            width: `${Math.round(Math.min(1, Math.max(0, score)) * 100)}%`,
            background: color,
          }}
        />
      </span>
      <b className="tabular-nums">{pct(score)}</b>
    </span>
  );
}

const STATUS_PILL: Record<CaseStatus, string> = {
  open: "blue",
  in_review: "purple",
  escalated: "amber",
  confirmed: "red",
  cleared: "green",
};

/** Case-status pill, localised. */
export function StatusPill({ status }: { status: CaseStatus }) {
  const { t } = useTranslation();
  return <span className={`pill ${STATUS_PILL[status]}`}>{t(`status_${status}`)}</span>;
}

type KpiTone = "brand" | "red" | "amber" | "green" | "purple";

const KPI_CHIP: Record<KpiTone, CSSProperties> = {
  brand: { background: "var(--brand-soft)", color: "var(--brand)" },
  red: { background: "var(--red-soft)", color: "var(--red)" },
  amber: { background: "var(--amber-soft)", color: "var(--amber)" },
  green: { background: "var(--green-soft)", color: "var(--green)" },
  purple: { background: "var(--purple-soft)", color: "var(--purple)" },
};

/** KPI tile (label + icon chip, big display value, optional delta).
 *  With `onClick` it renders as a button that jumps to the backing screen. */
export function KpiCard({
  label,
  value,
  tone = "brand",
  icon,
  delta,
  deltaDir = "up",
  onClick,
}: {
  label: string;
  value: ReactNode;
  tone?: KpiTone;
  icon?: ReactNode;
  delta?: ReactNode;
  deltaDir?: "up" | "down";
  onClick?: () => void;
}) {
  const body = (
    <>
      <div className="kt">
        {icon && (
          <span className="ki" style={KPI_CHIP[tone]}>
            {icon}
          </span>
        )}
        {label}
      </div>
      <div className="kv">{value}</div>
      {delta != null && (
        <div className="kd">
          <span className={deltaDir}>{delta}</span>
        </div>
      )}
    </>
  );
  if (onClick) {
    return (
      <button type="button" className="kpi clickable" onClick={onClick}>
        {body}
      </button>
    );
  }
  return <div className="kpi">{body}</div>;
}

/** Sortable column header. Clicking cycles direction via the page's `onSort`
 *  (see lib/sort.ts `nextSort`); the active column shows the direction arrow,
 *  sets `aria-sort` for screen readers, marks its button `aria-pressed`, and —
 *  when active — carries a polite `aria-live` region announcing the new sort so
 *  screen-reader users hear the change without a focus move (issue #110).
 *
 *  `sortLabel` is the plain-text column name used in that announcement; it
 *  defaults to `label` when that is already a string (e.g. a JSX header passes
 *  `sortLabel` explicitly). */
export function SortableTh<K extends string>({
  label,
  sortKey,
  sort,
  onSort,
  align,
  sortLabel,
}: {
  label: ReactNode;
  sortKey: K;
  sort: SortState<K> | null;
  onSort: (key: K) => void;
  align?: "start" | "end";
  sortLabel?: string;
}) {
  const { t } = useTranslation();
  const active = sort?.key === sortKey;
  const dir: SortDir | null = active ? sort!.dir : null;
  const name = sortLabel ?? (typeof label === "string" ? label : "");
  return (
    <th
      aria-sort={dir ? (dir === "asc" ? "ascending" : "descending") : undefined}
      style={align === "end" ? { textAlign: "end" } : undefined}
    >
      <button
        type="button"
        className={`thsort ${active ? "on" : ""}`}
        aria-pressed={active}
        onClick={() => onSort(sortKey)}
      >
        {label}
        <span className="sort-ind" aria-hidden="true">
          {dir === "asc" ? "▲" : dir === "desc" ? "▼" : "↕"}
        </span>
      </button>
      {/* Polite live region: announces the new sort to screen readers without
          stealing focus. Empty when this column isn't the active sort. */}
      <span className="sr-only" aria-live="polite">
        {active && dir
          ? t("sortedByAnnounce", {
              column: name,
              direction: t(dir === "asc" ? "sortAscending" : "sortDescending"),
            })
          : ""}
      </span>
    </th>
  );
}

/** SLA thresholds for open work: amber after a day, red after three. */
const AGE_WARN_H = 24;
const AGE_LATE_H = 72;

/** Relative age ("3h ago") with the absolute timestamp on hover. With
 *  `active` (item still open / awaiting action) the age turns amber past
 *  24h and red past 72h so stale work stands out in a queue. */
export function AgeBadge({ ts, active = false, now }: { ts: number; active?: boolean; now?: number }) {
  const { i18n } = useTranslation();
  const at = now ?? Date.now();
  const hours = (at - ts) / 3_600_000;
  const cls = active && hours >= AGE_LATE_H ? "late" : active && hours >= AGE_WARN_H ? "warn" : "";
  return (
    <span className={`age ${cls}`} title={formatDateTime(ts, i18n.language)}>
      {relativeTime(ts, at)}
    </span>
  );
}

const GROUP_TONE: Record<SeverityBand | RiskBand, string> = {
  critical: "red",
  high: "red",
  medium: "amber",
  low: "green",
  unscored: "gray",
};

export function GroupHeader({
  label,
  aggregate,
  expanded,
  onToggle,
  now,
  openText,
  flaggedText,
}: {
  label: string;
  aggregate: GroupAggregate;
  expanded: boolean;
  onToggle: () => void;
  now?: number;
  openText?: string;
  flaggedText?: string;
}) {
  const { t } = useTranslation();
  const worst = aggregate.worstSeverity ?? aggregate.worstRisk;
  const worstText =
    aggregate.worstSeverity != null
      ? t(`alSeverity_${aggregate.worstSeverity}` as const, aggregate.worstSeverity)
      : aggregate.worstRisk === "unscored"
        ? t("custRiskUnscored")
        : aggregate.worstRisk != null
          ? t(`risk_${aggregate.worstRisk}` as const, aggregate.worstRisk)
          : null;
  const amount =
    aggregate.totalAmount == null
      ? null
      : `${aggregate.totalAmount.toLocaleString()}${aggregate.currency ? ` ${aggregate.currency}` : ""}`;
  return (
    <button
      type="button"
      className={`group-header ${expanded ? "expanded" : "collapsed"} ${aggregate.critical ? "critical" : ""}`}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      <span className="group-main">
        <span className="group-chev" aria-hidden="true">
          {expanded ? "▾" : "▸"}
        </span>
        <span className="group-title">{label}</span>
      </span>
      <span className="group-metrics">
        <span className="pill gray">{t("groupCount", { count: aggregate.count })}</span>
        {worst && worstText && <span className={`pill ${GROUP_TONE[worst]}`}>{worstText}</span>}
        {amount && <span className="group-amount">{amount}</span>}
        {openText && <span className={`pill ${(aggregate.openCount ?? 0) > 0 ? "amber" : "gray"}`}>{openText}</span>}
        {flaggedText && <span className={`pill ${(aggregate.flaggedCount ?? 0) > 0 ? "red" : "gray"}`}>{flaggedText}</span>}
        {aggregate.overdueCount > 0 && <span className="pill red">{t("groupOverdue", { count: aggregate.overdueCount })}</span>}
        {aggregate.oldestActiveTimestamp != null && (
          <span className="group-age">
            <span>{t("groupOldestActive")}</span>
            <AgeBadge ts={aggregate.oldestActiveTimestamp} active now={now} />
          </span>
        )}
        {aggregate.newestTimestamp != null && (
          <span className="group-age">
            <span>{t("groupNewest")}</span>
            <AgeBadge ts={aggregate.newestTimestamp} now={now} />
          </span>
        )}
      </span>
    </button>
  );
}

/** Capped row of small mono pills with a "+N more" tail — for dataset/topic
 *  code lists that would otherwise render as an unreadable wall of text. */
export function PillList({ items, max = 8 }: { items: string[]; max?: number }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0) return <>—</>;
  const hidden = items.length - max;
  const shown = expanded ? items : items.slice(0, max);
  return (
    <span className="row wrap" style={{ gap: 4 }}>
      {shown.map((v, i) => (
        <span key={i} className="pill gray mono" style={{ fontSize: 11 }}>
          {v}
        </span>
      ))}
      {hidden > 0 && (
        <button
          type="button"
          className="lnk pill-more"
          aria-expanded={expanded}
          // Expanders live inside clickable rows/cards (HitsTable, Watchlist,
          // the Cases worklist card); swallow the click so toggling the overflow
          // never also selects/opens the row it sits in.
          onClick={(e) => {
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

/** FollowTheMoney topic codes as readable, severity-toned chips ("Sanctioned",
 *  "PEP", …) — worst first, capped with "+N more". The plain-code variant for
 *  generic lists is PillList; this one is for answering "why is this risky?". */
export function TopicPills({ topics, max = 5 }: { topics: string[]; max?: number }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  if (topics.length === 0) return <>—</>;
  const ordered = sortTopicsBySeverity(topics);
  const hidden = ordered.length - max;
  const shown = expanded ? ordered : ordered.slice(0, max);
  return (
    <span className="row wrap" style={{ gap: 4 }}>
      {shown.map((code) => (
        <span key={code} className={`pill ${topicTone(code)}`} style={{ fontSize: 11 }}>
          {t(topicLabelKey(code), topicFallback(code))}
        </span>
      ))}
      {hidden > 0 && (
        <button
          type="button"
          className="lnk pill-more"
          aria-expanded={expanded}
          // Expanders live inside clickable rows/cards (HitsTable, Watchlist,
          // the Cases worklist card); swallow the click so toggling the overflow
          // never also selects/opens the row it sits in.
          onClick={(e) => {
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

/** One-click segmented button group — replaces small <select> dropdowns. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  className = "",
}: {
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string }[];
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <div className={`seg ${className}`} role="group" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={o.value === value ? "on" : ""}
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Open-overlay stack so the Escape key only closes the TOPMOST overlay. Each
 *  overlay registers a unique token on mount and the document-level Escape
 *  handlers consult this — a Modal raised over a Drawer must consume Escape for
 *  itself, not collapse the drawer underneath it in the same keypress (PR #311
 *  review). Mount order is stacking order: an overlay opened over another mounts
 *  after it, so the last token is the topmost. Newest (topmost) is last. */
const overlayStack: object[] = [];

/** Shared overlay focus management for the slide-over `Drawer` and the centred
 *  `Modal` (issue #110, unified so the two surfaces behave identically). On
 *  open: focus `initialFocusRef` if given, else the first focusable inside the
 *  panel, else the panel itself. When `trap`, Tab/Shift-Tab cycle within the
 *  panel. On close it ALWAYS restores focus to whatever opened the overlay —
 *  including companion (non-modal) panels, which previously stranded focus on
 *  `<body>` (focus-return is orthogonal to trapping). `onEscape`, when given,
 *  closes on the Escape key — but only while this overlay is the topmost on the
 *  stack, so a stacked modal doesn't also close the drawer beneath it. Runs once
 *  per open (no deps) so re-renders don't yank focus back to the top. */
function useOverlayFocus(
  panelRef: RefObject<HTMLElement | null>,
  {
    trap,
    onEscape,
    initialFocusRef,
  }: { trap: boolean; onEscape?: () => void; initialFocusRef?: RefObject<HTMLElement | null> },
) {
  // A stable per-overlay token; registered on the stack for the overlay's life.
  const tokenRef = useRef<object | null>(null);
  if (tokenRef.current === null) tokenRef.current = {};

  useEffect(() => {
    const token = tokenRef.current!;
    overlayStack.push(token);
    return () => {
      const i = overlayStack.lastIndexOf(token);
      if (i >= 0) overlayStack.splice(i, 1);
    };
  }, []);

  useEffect(() => {
    if (!onEscape) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Only the topmost overlay handles Escape — so a modal over a drawer
      // closes the modal, leaving the drawer (and its in-progress state) intact.
      if (overlayStack[overlayStack.length - 1] !== tokenRef.current) return;
      onEscape();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onEscape]);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    // Skip only genuinely-hidden controls. We deliberately do NOT use
    // `offsetParent` for this: it's null under jsdom (no layout) for every
    // element, which would wrongly hide the whole panel from the trap.
    const isHidden = (el: HTMLElement) => {
      if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
      const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
      return style ? style.display === "none" || style.visibility === "hidden" : false;
    };
    const focusables = () =>
      panel
        ? Array.from(
            panel.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => !isHidden(el))
        : [];

    // Initial focus: an explicit target (e.g. a confirm button), else the first
    // focusable inside the panel, else the panel itself.
    const initial = initialFocusRef?.current ?? focusables()[0];
    if (initial) initial.focus();
    else panel?.focus();

    // Restore focus to whatever opened the overlay, if it's still around.
    const restore = () => {
      if (opener && typeof opener.focus === "function" && document.contains(opener)) opener.focus();
    };
    // Companion (non-modal) overlays don't trap Tab, but still restore focus.
    if (!trap) return restore;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !panel) return;
      const items = focusables();
      if (items.length === 0) {
        // Nothing tabbable but the panel — keep focus on it.
        e.preventDefault();
        panel.focus();
        return;
      }
      const firstEl = items[0];
      const lastEl = items[items.length - 1];
      const activeEl = document.activeElement;
      if (e.shiftKey) {
        if (activeEl === firstEl || !panel.contains(activeEl)) {
          e.preventDefault();
          lastEl.focus();
        }
      } else if (activeEl === lastEl || !panel.contains(activeEl)) {
        e.preventDefault();
        firstEl.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      restore();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** Slide-over panel from the inline end (right in LTR) — the house style for
 *  data-entry and detail windows. Closes on overlay click, ✕, or Escape.
 *
 *  `modal` (default true) dims the page and traps focus — right for data entry.
 *  Pass `modal={false}` for a companion panel (the assistant): no backdrop, no
 *  focus trap, and the rest of the app stays visible and interactive while it's
 *  open. It still closes on ✕ or Escape (and returns focus to its opener). */
export function Drawer({
  title,
  kicker,
  subtitle,
  width = 480,
  onClose,
  children,
  footer,
  ariaLabel,
  modal = true,
}: {
  title: ReactNode;
  kicker?: string;
  subtitle?: ReactNode;
  width?: number;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  ariaLabel?: string;
  modal?: boolean;
}) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLElement | null>(null);

  // Escape-close + focus trap/return, shared with the centred Modal. A modal
  // drawer traps Tab; a companion (non-modal) one doesn't, but both restore
  // focus to their opener on close.
  useOverlayFocus(panelRef, { trap: modal, onEscape: onClose });

  return (
    <div
      className={modal ? "drawer-root" : "drawer-root nonmodal"}
      role="dialog"
      aria-modal={modal}
      aria-label={ariaLabel ?? (typeof title === "string" ? title : kicker)}
    >
      {/* The dimming backdrop is modal-only. Without it the page stays visible,
          and `.nonmodal` lets clicks fall through everywhere but the panel. */}
      {modal && <div className="drawer-ov" onClick={onClose} />}
      <aside className="drawer-panel" style={{ maxWidth: width }} ref={panelRef} tabIndex={-1}>
        <header className="drawer-head">
          <div className="min-w-0">
            {kicker && <p className="drawer-kicker mono">{kicker}</p>}
            <h3 className="drawer-title truncate">{title}</h3>
            {subtitle && <p className="drawer-sub">{subtitle}</p>}
          </div>
          <Tooltip label={t("tipCloseDrawer")} placement="bottom">
            <button type="button" onClick={onClose} className="iconbtn" aria-label={t("close")}>
              <IconClose className="h-5 w-5" />
            </button>
          </Tooltip>
        </header>
        <div className="drawer-body">{children}</div>
        {footer && <footer className="drawer-foot">{footer}</footer>}
      </aside>
    </div>
  );
}

/** Centred modal card — the house style for confirmations and run reports
 *  (`ConfirmDialog`, `BulkReport`). Shares the drawer overlay/scrim mechanics
 *  but pops a compact card in the middle, and — via the same `useOverlayFocus`
 *  the slide-over Drawer uses — gets the identical Escape, Tab focus-trap and
 *  focus-return-to-opener, so "centred modal" has one implementation the way
 *  "slide-over" has one (Drawer). `dismissable` (default true) gates the Escape
 *  key and backdrop click — a bulk run sets it false until done so the report
 *  can't be dismissed mid-run; `initialFocusRef` lands focus on a specific
 *  control (e.g. a confirm button). Sits a z-rung above drawers (`.modal-root`).
 */
export function Modal({
  title,
  children,
  footer,
  onClose,
  dismissable = true,
  initialFocusRef,
  ariaLabel,
}: {
  title?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  dismissable?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  ariaLabel?: string;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  useOverlayFocus(panelRef, {
    trap: true,
    onEscape: dismissable ? onClose : undefined,
    initialFocusRef,
  });
  return (
    <div
      className="drawer-root modal-root"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel ?? (typeof title === "string" ? title : undefined)}
    >
      <div className="drawer-ov" onClick={dismissable ? onClose : undefined} />
      <div className="confirm-card" role="document" ref={panelRef} tabIndex={-1}>
        {title != null && <h3 className="confirm-title">{title}</h3>}
        {children}
        {footer != null && <div className="confirm-actions">{footer}</div>}
      </div>
    </div>
  );
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "success";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: "primary",
  secondary: "ghost",
  ghost: "ghost",
  danger: "danger",
  success: "success",
};

export function Button({
  children,
  variant = "secondary",
  className = "",
  type = "button",
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return (
    <button type={type} className={`btn ${BUTTON_VARIANTS[variant]} ${className}`} {...rest}>
      {children}
    </button>
  );
}

/** Shared input styling (light theme). */
export const fieldClass = "input";

/** Labelled field wrapper. */
export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="field">
      <span className="lbl">{label}</span>
      {children}
      {hint && (
        <span className="muted" style={{ display: "block", fontSize: 11, marginTop: 6 }}>
          {hint}
        </span>
      )}
    </label>
  );
}

/** Data-freshness stamp + manual refresh — a subtle "Updated 2m ago" with the
 *  exact timestamp on hover and a refresh button, for store-backed pages so a
 *  monitoring console never feels stale. `ts` is the last-load epoch (null
 *  before the first load shows just the refresh control); `now` is injectable
 *  for tests. The relative label self-ticks once a minute. */
export function FreshnessStamp({
  ts,
  onRefresh,
  busy = false,
  now,
}: {
  ts: number | null;
  onRefresh: () => void;
  busy?: boolean;
  now?: number;
}) {
  const { t, i18n } = useTranslation();
  // Re-render every minute so "Updated 2m ago" keeps pace (skipped in tests
  // that pin `now`). Cleared on unmount.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (now != null) return;
    const id = window.setInterval(() => setTick((n) => n + 1), 60_000);
    return () => window.clearInterval(id);
  }, [now]);
  const at = now ?? Date.now();
  return (
    <span className="freshness">
      {ts != null && (
        <span className="muted" title={formatDateTime(ts, i18n.language)} style={{ fontSize: 12 }}>
          {t("freshUpdated")} {relativeTime(ts, at)}
        </span>
      )}
      <Tooltip label={t("tipRefreshData")} placement="bottom">
        <button
          type="button"
          className="iconbtn"
          onClick={onRefresh}
          disabled={busy}
          aria-label={t("refresh")}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className={busy ? "animate-spin h-4 w-4" : "h-4 w-4"}
          >
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <path d="M21 4v4h-4" />
          </svg>
        </button>
      </Tooltip>
    </span>
  );
}

/** Empty-state placeholder. `action` turns a dead end into a next step
 *  (e.g. "Run a screening" on an empty history). `compact` drops the dashed
 *  box and heavy padding for empties shown *inside* a card (the card already
 *  supplies the border), so in-card "nothing here" reads consistently with the
 *  full-page empty instead of as a bare line of muted text. */
export function EmptyState({
  icon,
  message,
  action,
  compact = false,
}: {
  icon?: ReactNode;
  message: string;
  action?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div
      className="muted"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: compact ? 8 : 12,
        borderRadius: "var(--radius)",
        border: compact ? "none" : "1px dashed var(--line-2)",
        background: compact ? "transparent" : "var(--surface)",
        padding: compact ? "24px 16px" : "56px 24px",
        textAlign: "center",
      }}
    >
      {icon && (
        <span style={{ color: "var(--ink-3)", opacity: compact ? 0.85 : 1 }} aria-hidden="true">
          {icon}
        </span>
      )}
      <p style={{ fontSize: compact ? 12.5 : 13 }}>{message}</p>
      {action}
    </div>
  );
}

/** Inline "Requires manager" (or custom) note — the standard way to explain why
 *  a gated control is disabled, instead of a mystery gap. The server stays the
 *  enforcer; this is purely an affordance (issues #102/#109). Defaults to the
 *  shared `requiresManagerShort` string. */
export function PermissionNote({ message, tone = "muted" }: { message?: string; tone?: "muted" | "blue" }) {
  const { t } = useTranslation();
  return (
    <span className={`perm-note ${tone}`} role="note">
      <IconShield className="h-3.5 w-3.5" />
      {message ?? t("requiresManagerShort")}
    </span>
  );
}

/** Per-row selection checkbox cell (`<td>`) for the queue tables (issue #102).
 *  A native checkbox so Space toggles it for free; the page passes whether the
 *  click had Shift held so the model can range-select. `stopPropagation` keeps
 *  a checkbox click from also opening the row's detail. */
export function RowCheckbox({
  checked,
  onToggle,
  label,
}: {
  checked: boolean;
  onToggle: (shiftKey: boolean) => void;
  label: string;
}) {
  return (
    <td
      className="sel-cell"
      onClick={(e) => e.stopPropagation()}
      // A shift-click anywhere in the cell range-selects; the checkbox itself
      // handles the keyboard + plain click.
    >
      <input
        type="checkbox"
        className="rowcheck"
        checked={checked}
        aria-label={label}
        onChange={() => undefined}
        onClick={(e) => {
          e.stopPropagation();
          onToggle(e.shiftKey);
        }}
      />
    </td>
  );
}

/** Tri-state header checkbox cell (`<th>`): checked when every visible row is
 *  selected, indeterminate when some are. Clicking selects/clears the visible
 *  page. */
export function SelectAllHeader({ state, onToggle, label }: { state: HeaderState; onToggle: () => void; label: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === "some";
  }, [state]);
  return (
    <th className="sel-cell">
      <input
        ref={ref}
        type="checkbox"
        className="rowcheck"
        checked={state === "all"}
        aria-label={label}
        onChange={onToggle}
      />
    </th>
  );
}

/** Sticky contextual action bar shown when ≥1 row is selected (issue #102):
 *  the selection count, the page's applicable bulk actions, and a clear control.
 *  Renders nothing when the selection is empty so it never adds chrome to an
 *  idle table. */
export function SelectionBar({
  count,
  onClear,
  children,
}: {
  count: number;
  onClear: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  if (count < 1) return null;
  return (
    <div className="selbar" role="region" aria-label={t("selectionBarLabel")}>
      <span className="selbar-count">{t("selectionCount", { n: count })}</span>
      <div className="selbar-actions">{children}</div>
      <button type="button" className="lnk selbar-clear" onClick={onClear}>
        {t("clearSelection")}
      </button>
    </div>
  );
}

/** Live progress + per-row success/failure report for a client-side bulk run
 *  (issue #102 — the gateway has per-id endpoints only, so v1 loops and reports
 *  each outcome). Shown in a small dialog while a batch runs and after it
 *  finishes; failed rows are listed with their error so nothing fails silently. */
export function BulkReport({
  title,
  progress,
  outcomes,
  onClose,
}: {
  title: string;
  progress: BulkProgress | null;
  outcomes: BulkOutcome[] | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const done = outcomes != null;
  const list = outcomes ?? progress?.outcomes ?? [];
  const okCount = list.filter((o) => o.ok).length;
  const failCount = list.filter((o) => !o.ok).length;
  const total = progress?.total ?? list.length;
  return (
    <Modal
      title={title}
      onClose={onClose}
      dismissable={done}
      footer={
        <Button variant="primary" onClick={onClose} disabled={!done}>
          {t("close")}
        </Button>
      }
    >
      <div className="bulk-report">
        {!done ? (
          <p className="bulk-progress" aria-live="polite">
            {t("bulkProgress", { done: progress?.done ?? 0, total })}
          </p>
        ) : (
          <p className="bulk-summary" aria-live="polite">
            <span className="pill green">{t("bulkOk", { n: okCount })}</span>
            {failCount > 0 && <span className="pill red">{t("bulkFailed", { n: failCount })}</span>}
          </p>
        )}
        {list.length > 0 && (
          <ul className="bulk-rows">
            {list.map((o) => (
              <li key={o.id} className={o.ok ? "ok" : "fail"}>
                <span className="bulk-row-ic" aria-hidden="true">
                  {o.ok ? <IconCheck className="h-3.5 w-3.5" /> : <IconClose className="h-3.5 w-3.5" />}
                </span>
                <span className="bulk-row-label">{o.label}</span>
                {!o.ok && <span className="bulk-row-err">{o.error}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
