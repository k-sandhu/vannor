const GROUP_PREFIX = "aml.groupBy.";
const COLLAPSE_PREFIX = "aml.groupCollapse.";

export function initialGroupBy<T extends string>(
  page: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const fromHash = readHashGroup();
  if (fromHash && allowed.includes(fromHash as T)) return fromHash as T;

  try {
    const stored = sessionStorage.getItem(`${GROUP_PREFIX}${page}`);
    if (stored && allowed.includes(stored as T)) return stored as T;
  } catch {
    // Keep rendering if storage is unavailable.
  }

  return fallback;
}

export function persistGroupBy(page: string, value: string, fallback = "none") {
  try {
    sessionStorage.setItem(`${GROUP_PREFIX}${page}`, value);
  } catch {
    // Non-essential preference.
  }
  writeHashGroup(value === fallback ? null : value);
}

export function readCollapsedGroupKeys(page: string): Set<string> {
  try {
    const raw = sessionStorage.getItem(`${COLLAPSE_PREFIX}${page}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

export function writeCollapsedGroupKeys(page: string, keys: Set<string>) {
  try {
    sessionStorage.setItem(`${COLLAPSE_PREFIX}${page}`, JSON.stringify(Array.from(keys)));
  } catch {
    // Non-essential preference.
  }
}

export function groupCollapseKey(groupBy: string, key: string): string {
  return `${groupBy}:${key}`;
}

function readHashGroup(): string | null {
  const hash = window.location.hash;
  const query = hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "";
  return new URLSearchParams(query).get("group");
}

function writeHashGroup(value: string | null) {
  const hash = window.location.hash || "#/dashboard";
  const [route, query = ""] = hash.split("?");
  const params = new URLSearchParams(query);
  if (value) params.set("group", value);
  else params.delete("group");
  const next = `${route}${params.toString() ? `?${params.toString()}` : ""}`;
  if (next !== hash) window.location.hash = next;
}
