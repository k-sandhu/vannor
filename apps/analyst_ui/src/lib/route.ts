export type RouteParams = Record<string, string | number | boolean | null | undefined>;

export function buildRouteHash(route: string, params: RouteParams = {}): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value == null || value === "") continue;
    sp.set(key, String(value));
  }
  const query = sp.toString();
  return `#/${route}${query ? `?${query}` : ""}`;
}

export function hashParams(): URLSearchParams {
  const query = window.location.hash.split("?")[1] ?? "";
  return new URLSearchParams(query);
}

export function hashParam(name: string): string {
  return hashParams().get(name) ?? "";
}

/** Read-modify-write the current hash's query in place: keep the route and any
 *  params other code owns (e.g. `group` from lib/groupState), set/replace one
 *  key, and drop it when the value is empty/null/false-ish-empty. Idempotent —
 *  if the resulting hash equals the current one, nothing is written (so it is
 *  safe to call from a filter-sync effect on every render). Empty hash falls
 *  back to the dashboard route. Mirrors the single-param writer in
 *  lib/groupState.ts so the two share one URL-state convention (issue #103). */
export function setHashParam(name: string, value: string | number | boolean | null | undefined): void {
  setHashParams({ [name]: value });
}

/** Batch form of {@link setHashParam}: apply several param updates in one write.
 *  Uses history.replaceState so syncing filters (incl. per-keystroke text search)
 *  reflects in the URL *without* stacking a back-button entry per change — the
 *  route path is unchanged, so the hash router needs no `hashchange` here. The
 *  view stays shareable/bookmarkable and survives refresh. */
export function setHashParams(updates: RouteParams): void {
  const hash = window.location.hash || "#/dashboard";
  const [route, query = ""] = hash.split("?");
  const params = new URLSearchParams(query);
  for (const [key, value] of Object.entries(updates)) {
    if (value == null || value === "") params.delete(key);
    else params.set(key, String(value));
  }
  const next = `${route}${params.toString() ? `?${params.toString()}` : ""}`;
  if (next === hash) return;
  if (typeof window.history?.replaceState === "function") {
    window.history.replaceState(window.history.state, "", next);
  } else {
    window.location.hash = next;
  }
}
