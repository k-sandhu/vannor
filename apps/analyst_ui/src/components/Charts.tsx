import type { ReactNode } from "react";

export interface DonutSegment {
  value: number;
  color: string;
  label: string;
  title?: string;
  onClick?: () => void;
}

/** Builds a screen-reader label for a chart: "<name>: A 4, B 2, C 1; total 7".
 *  Decorative SVG/divs are invisible to assistive tech, so the figure is exposed
 *  as a single `role="img"` carrying the totals breakdown (issue #110). */
function chartAriaLabel(name: string | undefined, parts: { label: string; value: number }[]): string {
  const total = parts.reduce((s, p) => s + p.value, 0);
  const breakdown = parts.map((p) => `${p.label} ${p.value}`).join(", ");
  const prefix = name ? `${name}: ` : "";
  return breakdown ? `${prefix}${breakdown}; total ${total}` : `${prefix}total ${total}`;
}

/** A lightweight SVG donut. Renders proportional arcs for each segment with a
 *  centred total. No chart library — keeps the bundle small. `ariaLabel` names
 *  the chart for screen readers; the breakdown + total are appended. */
export function Donut({
  segments,
  centerLabel,
  centerValue,
  size = 148,
  ariaLabel,
}: {
  segments: DonutSegment[];
  centerLabel?: string;
  centerValue?: ReactNode;
  size?: number;
  ariaLabel?: string;
}) {
  const total = segments.reduce((s, x) => s + x.value, 0);
  const stroke = 16;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const cx = size / 2;

  let offset = 0;
  return (
    <div className="flex items-center gap-5">
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="shrink-0"
        role="img"
        aria-label={chartAriaLabel(ariaLabel, segments)}
      >
        <circle cx={cx} cy={cx} r={r} fill="none" stroke="var(--line)" strokeWidth={stroke} />
        {total > 0 &&
          segments.map((seg, i) => {
            const frac = seg.value / total;
            const dash = frac * c;
            const clickable = !!seg.onClick;
            const el = (
              <circle
                key={i}
                cx={cx}
                cy={cx}
                r={r}
                fill="none"
                role={clickable ? "button" : undefined}
                tabIndex={clickable ? 0 : undefined}
                /* stroke via style so CSS-variable colours (var(--red)) resolve */
                style={{ stroke: seg.color, cursor: clickable ? "pointer" : undefined }}
                strokeWidth={stroke}
                strokeDasharray={`${dash} ${c - dash}`}
                strokeDashoffset={-offset}
                transform={`rotate(-90 ${cx} ${cx})`}
                strokeLinecap="butt"
                onClick={seg.onClick}
                onKeyDown={
                  clickable
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          seg.onClick?.();
                        }
                      }
                    : undefined
                }
              />
            );
            offset += dash;
            return el;
          })}
        <text
          x="50%"
          y="46%"
          textAnchor="middle"
          dominantBaseline="middle"
          className="font-semibold"
          style={{ fontSize: 26, fill: "var(--ink)", fontFamily: "var(--display)" }}
        >
          {centerValue ?? total}
        </text>
        {centerLabel && (
          <text
            x="50%"
            y="62%"
            textAnchor="middle"
            dominantBaseline="middle"
            style={{ fontSize: 11, fill: "var(--ink-3)" }}
          >
            {centerLabel}
          </text>
        )}
      </svg>
      <ul className="space-y-1.5 text-sm">
        {segments.map((seg) => (
          <li key={seg.label}>
            {seg.onClick ? (
              <button
                type="button"
                className="chart-legend-button"
                onClick={seg.onClick}
                title={seg.title ?? `${seg.label}: ${seg.value}`}
              >
                <span
                  className="inline-block h-2.5 w-2.5 rounded-sm"
                  style={{ backgroundColor: seg.color }}
                />
                {/* Explicit space keeps the accessible name "High 4", not "High4"
                    (whitespace-only text nodes are not rendered in flex layout). */}
                <span style={{ color: "var(--ink-2)" }}>{seg.label}</span>{" "}
                <span className="ms-auto ps-3 tabular-nums" style={{ color: "var(--ink-3)" }}>
                  {seg.value}
                </span>
              </button>
            ) : (
              <span className="chart-legend-row">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-sm"
                  style={{ backgroundColor: seg.color }}
                />
                <span style={{ color: "var(--ink-2)" }}>{seg.label}</span>{" "}
                <span className="ms-auto ps-3 tabular-nums" style={{ color: "var(--ink-3)" }}>
                  {seg.value}
                </span>
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface BarPoint {
  label: string;
  value: number;
  title?: string;
  onClick?: () => void;
}

/** Simple responsive bar chart (CSS heights), brand-gradient bars. Bars with an
 *  `onClick` render as real buttons; plain bars stay non-interactive divs so
 *  decorative charts don't fill the accessibility tree with disabled controls.
 *  `ariaLabel` names the chart; the per-bar values + total are appended. A
 *  purely decorative chart is exposed as one `role="img"`; an interactive one
 *  becomes a labelled `group` so its bar-buttons stay operable (issue #110). */
export function Bars({
  data,
  height = 150,
  ariaLabel,
}: {
  data: BarPoint[];
  height?: number;
  ariaLabel?: string;
}) {
  const max = Math.max(1, ...data.map((d) => d.value));
  const interactive = data.some((d) => d.onClick);
  const label = chartAriaLabel(ariaLabel, data);
  return (
    <div
      className="barchart"
      style={{ height }}
      role={interactive ? "group" : "img"}
      aria-label={label}
    >
      {data.map((d, i) => {
        const body = (
          <>
            <div
              className="b"
              style={{ height: `${(d.value / max) * 100}%`, minHeight: d.value > 0 ? 3 : 0 }}
            />
            <div className="bl">{d.label}</div>
          </>
        );
        return d.onClick ? (
          <button
            key={i}
            type="button"
            className="bar bar-action"
            title={d.title ?? d.label}
            onClick={d.onClick}
          >
            {body}
          </button>
        ) : (
          <div key={i} className="bar" title={d.title ?? d.label}>
            {body}
          </div>
        );
      })}
    </div>
  );
}
