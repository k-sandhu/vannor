import { useSyncExternalStore } from "react";
import type { Route } from "../router";
import type { RouteParams } from "./route";

/** A single step in the wayfinding trail. The spine is the *navigation path*
 *  the analyst walked; `label` (a resolved record name, e.g. a customer) wins
 *  over the page-level `labelKey` when present (#199). */
export interface Crumb {
  route: Route;
  /** Restores the page's filters/deep-link via buildRouteHash (lib/route.ts). */
  params?: RouteParams;
  /** i18n key for page-level crumbs (reuses the existing nav* keys). */
  labelKey?: string;
  /** Resolved record/display label; overrides labelKey when present. */
  label?: string;
  /** Drives leaf-replace vs append and revisit dedup. */
  recordId?: string;
}

const STORAGE_KEY = "aml.analyst.trail.v1";
const MAX = 8;

/** route → existing nav i18n key, so page-level crumbs reuse translated labels. */
const ROUTE_LABEL_KEY: Record<Route, string> = {
  dashboard: "navDashboard",
  customers: "navCustomers",
  screening: "navScreening",
  batch: "navBatch",
  watchlist: "navWatchlist",
  alerts: "navAlerts",
  cases: "navCases",
  ctr: "navCtr",
  transactions: "navTransactions",
  query: "navQuery",
  network: "navNetwork",
  analytics: "navAnalytics",
  bi: "navBI",
  history: "navHistory",
  "assistant-workspace": "navAssistant",
  users: "navUsers",
  integration: "navIntegration",
  sanctions: "navSanctions",
  system: "navSystemHealth",
  assistant: "navAssistant",
  settings: "navSettings",
  // Standalone pages (rendered outside the app shell, so never actually pushed
  // onto the in-shell trail) — mapped only to satisfy the Record<Route> type.
  docs: "navDocs",
  features: "navFeatures",
};

/** A page-level crumb for `route` (no record label). */
export function pageCrumb(route: Route): Crumb {
  return { route, labelKey: ROUTE_LABEL_KEY[route] };
}

/** A Dashboard-rooted trail for `route`: `[Dashboard, <page>]`, or just
 *  `[Dashboard]` on the dashboard itself. Top-level navigation and cold landings
 *  seed this so every non-dashboard screen shows at least "Command Center ›
 *  <page>" — the breadcrumb only renders at depth > 1, so the dashboard stays
 *  bare (no lone crumb) while every other page is anchored to a get-me-home
 *  ancestor, including on a hard refresh / deep link where the trail was empty. */
export function rootedTrail(route: Route, params?: RouteParams): Crumb[] {
  const root = pageCrumb("dashboard");
  if (route === "dashboard") return [root];
  const page = params ? { ...pageCrumb(route), params } : pageCrumb(route);
  return [root, page];
}

/** Same node = same route AND same recordId (page-level crumbs have no id, so
 *  two visits to a listing collapse onto one). */
function sameNode(a: Crumb, b: Crumb): boolean {
  return a.route === b.route && a.recordId === b.recordId;
}

// ---- pure reducers (unit-testable, no module state) -----------------------

export function pushCrumb(trail: Crumb[], crumb: Crumb): Crumb[] {
  const leaf = trail[trail.length - 1];
  if (leaf && sameNode(leaf, crumb)) {
    // Re-render of the same record: refresh the leaf (e.g. resolved label).
    return [...trail.slice(0, -1), crumb];
  }
  const idx = trail.findIndex((c) => sameNode(c, crumb));
  if (idx >= 0) {
    // Revisiting an ancestor: truncate back to it (kills A › B › A loops and
    // gives a natural "back").
    return [...trail.slice(0, idx), crumb];
  }
  const next = [...trail, crumb];
  if (next.length <= MAX) return next;
  // Cap: keep the root (get-me-home) + the most recent MAX-1, never silently
  // dropping the origin.
  return [next[0], ...next.slice(next.length - (MAX - 1))];
}

export function resetTrail(root: Crumb): Crumb[] {
  return [root];
}

export function truncateTo(trail: Crumb[], index: number): Crumb[] {
  return trail.slice(0, index + 1);
}

export function setLeafLabelIn(trail: Crumb[], label: string, recordId?: string): Crumb[] {
  if (trail.length === 0) return trail;
  const leaf = trail[trail.length - 1];
  return [...trail.slice(0, -1), { ...leaf, label, recordId: recordId ?? leaf.recordId }];
}

/** Keep the trail honest with the URL on back/forward / untracked navigations:
 *  truncate to the matching ancestor, else start fresh at the new page. */
export function reconcile(trail: Crumb[], route: Route, params?: RouteParams): Crumb[] {
  const leaf = trail[trail.length - 1];
  // Leaf already matches the URL → a producer (jumpTo / reset / truncate) just
  // set it; leave it untouched so a route that repeats deeper in the trail with
  // a different record (Customers › CASE-1 › alert › CASE-2) isn't clobbered
  // back to the earlier occurrence.
  if (leaf && leaf.route === route) return trail;
  const idx = trail.findIndex((c) => c.route === route);
  // Revisiting an ancestor (browser back, lateral hop) → truncate back to it.
  if (idx >= 0) return trail.slice(0, idx + 1);
  // Forward navigation to a new page → append a page-level crumb, so the trail
  // grows with the path the analyst walked without any per-page wiring.
  const crumb = params ? { ...pageCrumb(route), params } : pageCrumb(route);
  const next = [...trail, crumb];
  return next.length > MAX ? [next[0], ...next.slice(next.length - (MAX - 1))] : next;
}

// ---- module store (sessionStorage-backed, useSyncExternalStore) -----------

let trail: Crumb[] = load();
const listeners = new Set<() => void>();

function load(): Crumb[] {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Crumb[]) : [];
  } catch {
    return [];
  }
}

function commit(next: Crumb[]): void {
  if (next === trail) return; // reconcile no-op (same ref) — skip persist + notify
  trail = next;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(trail));
  } catch {
    /* sessionStorage unavailable — trail stays in-memory for the session */
  }
  for (const listener of listeners) listener();
}

export function getTrail(): Crumb[] {
  return trail;
}

export function pushTrail(crumb: Crumb): void {
  commit(pushCrumb(trail, crumb));
}

export function resetTrailTo(root: Crumb): void {
  commit(resetTrail(root));
}

/** Commit a Dashboard-rooted trail — top-level navigation and cold landings. */
export function resetToRooted(route: Route, params?: RouteParams): void {
  commit(rootedTrail(route, params));
}

export function truncateTrailTo(index: number): void {
  commit(truncateTo(trail, index));
}

export function setLeafLabel(label: string, recordId?: string): void {
  commit(setLeafLabelIn(trail, label, recordId));
}

export function reconcileTrail(route: Route, params?: RouteParams): void {
  commit(reconcile(trail, route, params));
}

export function clearTrail(): void {
  commit([]);
}

export function subscribeTrail(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTrail(): Crumb[] {
  return useSyncExternalStore(subscribeTrail, getTrail, getTrail);
}
