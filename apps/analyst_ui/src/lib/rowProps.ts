import type { CSSProperties, KeyboardEvent, MouseEvent } from "react";

/** Options for {@link clickableRowProps}. */
export interface ClickableRowOptions {
  /** When the row represents a selectable item, mirror its selected state to
   *  assistive tech via `aria-selected`. Omit for rows with no selection. */
  selected?: boolean;
  /** When the row toggles an inline pop-down, mirror it via `aria-expanded`.
   *  Omit for rows that don't expand. */
  expanded?: boolean;
  /** Extra class(es) to merge after the shared `rowclick` marker. */
  className?: string;
  /** Extra inline styles merged after the shared ones (cursor). */
  style?: CSSProperties;
}

/** Props returned by {@link clickableRowProps}, spreadable onto a `<tr>`. */
export interface ClickableRowProps {
  tabIndex: 0;
  className: string;
  style: CSSProperties;
  onClick: (e: MouseEvent) => void;
  onKeyDown: (e: KeyboardEvent) => void;
  /** Present only when `selected` / `expanded` were supplied. */
  "aria-selected"?: boolean;
  "aria-expanded"?: boolean;
  /** Always undefined — we keep native `<tr>` row semantics (see note below). */
  role?: undefined;
}

/**
 * Props that turn a click-only table row into a keyboard- and
 * screen-reader-operable control (issue #110).
 *
 * Spread the return value onto a `<tr>`:
 * ```tsx
 * <tr {...clickableRowProps(() => select(row), { selected: row.id === sel })}>
 * ```
 *
 * Behaviour:
 * - `onClick` and Enter/Space both fire `onActivate`.
 * - Space additionally `preventDefault()`s so it activates the row instead of
 *   scrolling the page; Enter `preventDefault()`s for symmetry.
 * - `tabIndex={0}` puts the row in the tab order; `:focus-visible` draws a
 *   ring (see `.rowclick` in `index.css`).
 * - `aria-selected` / `aria-expanded` are forwarded when supplied.
 *
 * We deliberately keep the row's implicit `role="row"` (no `role="button"`):
 * swapping a `<tr>`'s role to `button` removes it from the table's
 * accessibility tree (breaking row/column navigation). Operability comes from
 * the focusability + key handling, not from masquerading as a button.
 *
 * Inner buttons/links keep their own `stopPropagation` + tab order, so a row
 * stays one focusable stop while its inner actions remain separately reachable.
 */
export function clickableRowProps(
  onActivate: () => void,
  opts: ClickableRowOptions = {},
): ClickableRowProps {
  const props: ClickableRowProps = {
    tabIndex: 0,
    className: `rowclick${opts.className ? ` ${opts.className}` : ""}`,
    style: { cursor: "pointer", ...opts.style },
    onClick: () => onActivate(),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onActivate();
      }
    },
  };
  if (opts.selected !== undefined) props["aria-selected"] = opts.selected;
  if (opts.expanded !== undefined) props["aria-expanded"] = opts.expanded;
  return props;
}
