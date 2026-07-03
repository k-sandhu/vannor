/** Saved filter views — per page, a named snapshot of the URL-encoded filter
 *  state (see lib/route.ts). Persisted in localStorage so a saved view survives
 *  sessions; applied atomically by writing its params back onto the route.
 *  Storage shape: `{ [page]: SavedView[] }`. */

export const VIEWS_KEY = "aml.analyst.views.v1";

export interface SavedView {
  name: string;
  params: Record<string, string>;
}

type Store = Record<string, SavedView[]>;

function readStore(): Store {
  try {
    const raw = localStorage.getItem(VIEWS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Store) : {};
  } catch {
    // Corrupt JSON / storage unavailable — start clean rather than throw.
    return {};
  }
}

function writeStore(store: Store): void {
  try {
    localStorage.setItem(VIEWS_KEY, JSON.stringify(store));
  } catch {
    // Quota / private-mode failures are non-fatal for an ergonomics feature.
  }
}

/** Drop blank values so a saved view only carries meaningful filters. */
function cleanParams(params: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(params).filter(([, v]) => v != null && v !== ""),
  );
}

export function listViews(page: string): SavedView[] {
  return readStore()[page] ?? [];
}

/** Upsert a view by name (case-insensitive, trimmed). An empty name is a
 *  no-op. The most recent display name and params win. */
export function saveView(page: string, name: string, params: Record<string, string>): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  const store = readStore();
  const list = store[page] ?? [];
  const key = trimmed.toLowerCase();
  const next = list.filter((v) => v.name.trim().toLowerCase() !== key);
  next.push({ name: trimmed, params: cleanParams(params) });
  store[page] = next;
  writeStore(store);
}

export function deleteView(page: string, name: string): void {
  const store = readStore();
  const list = store[page];
  if (!list) return;
  const key = name.trim().toLowerCase();
  store[page] = list.filter((v) => v.name.trim().toLowerCase() !== key);
  writeStore(store);
}
