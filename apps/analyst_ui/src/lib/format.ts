/** Score (0–1) → integer percentage string, e.g. 0.873 → "87%". */
export function pct(score: number): string {
  return `${Math.round(score * 100)}%`;
}

/** Locale-aware absolute timestamp. `lng` flips the calendar locale. The short
 *  timezone name (e.g. "GMT+4", "UTC") is appended so a bare "04:30" is never
 *  ambiguous when an analyst and a record sit in different zones (issue #109). */
export function formatDateTime(ts: number, lng = "en"): string {
  const locale = lng === "ar" ? "ar" : "en-GB";
  return new Date(ts).toLocaleString(locale, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

/** Short date only (no time). */
export function formatDate(ts: number, lng = "en"): string {
  const locale = lng === "ar" ? "ar" : "en-GB";
  return new Date(ts).toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "2-digit",
  });
}

/** Compact relative time, e.g. "5m ago", "2h ago", "3d ago". English only —
 *  fine for dense tables; absolute time is available on hover/detail. */
export function relativeTime(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
}

/** Title-case a snake/kebab/camel property key for display ("birthDate" → "Birth Date"). */
export function humanizeKey(key: string): string {
  return key
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/** Human-readable file size, e.g. 2048 → "2 KB", 5_242_880 → "5 MB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded =
    value >= 10 || Number.isInteger(value) ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[unit]}`;
}
