import type { Route } from "../router";
import type { RouteParams } from "./route";
import { pageCrumb, pushTrail } from "./trail";

/** One-shot hand-off of a record selection to a page (e.g. picking a topbar
 *  search result). Mirrors lib/prefill.ts — module-local so it survives a
 *  hash navigation without a global store entry.
 *  Targets: `alerts` selects an alert by id; `alertsCustomer` opens the inbox
 *  pre-filtered to one customer's alerts; `casesCustomer` opens the cases list
 *  pre-filtered to one customer's cases; `history` expands one screening run;
 *  `historySubject` prefills the history subject filter (id carries the
 *  subject name); `watchlist` prefills the manager's
 *  search with an entry id; `transactions` marks one row in the txn table
 *  (by id or ref); `transactionsCustomer` opens the txn list pre-filtered to
 *  one customer. */
export type JumpTarget =
  | "cases"
  | "casesCustomer"
  | "customers"
  | "history"
  | "historySubject"
  | "alerts"
  | "alertsCustomer"
  | "watchlist"
  | "transactions"
  | "transactionsCustomer"
  | "network";

let pending: { target: JumpTarget; id: string; label: string | null } | null = null;

export function setJump(target: JumpTarget, id: string, label: string | null = null): void {
  pending = { target, id, label };
}

/** Returns the pending record id for `target` once, then clears it. */
export function takeJump(target: JumpTarget): string | null {
  return takeJumpRef(target)?.id ?? null;
}

/** Like takeJump but keeps the display label the sender attached (e.g. the
 *  customer name behind a customer-id filter). */
export function takeJumpRef(target: JumpTarget): { id: string; label: string | null } | null {
  if (!pending || pending.target !== target) return null;
  const { id, label } = pending;
  pending = null;
  return { id, label };
}

/** Non-consuming read, for useState initializers: React StrictMode invokes
 *  initializers twice in dev, so a consuming take there loses the hand-off.
 *  Peek in the initializer, then clearJump() in a mount effect. */
export function peekJump(target: JumpTarget): { id: string; label: string | null } | null {
  if (!pending || pending.target !== target) return null;
  return { id: pending.id, label: pending.label };
}

export function clearJump(target: JumpTarget): void {
  if (pending?.target === target) pending = null;
}

/** JumpTarget → the route it lands on (several targets share a route, e.g.
 *  `alertsCustomer` opens the alerts page pre-filtered to one customer). */
const JUMP_ROUTE: Record<JumpTarget, Route> = {
  cases: "cases",
  casesCustomer: "cases",
  customers: "customers",
  history: "history",
  historySubject: "history",
  alerts: "alerts",
  alertsCustomer: "alerts",
  watchlist: "watchlist",
  transactions: "transactions",
  transactionsCustomer: "transactions",
  network: "network",
};

/** Cross-record jump in one call: the one-shot record hand-off (`setJump`) +
 *  a labeled wayfinding crumb for the destination, appended *before* navigating
 *  so a jumped-to record is labeled on arrival (ahead of the destination page's
 *  own effects) + the navigation (#199 Phase 2). Pass `label` when the record's
 *  display name is known at the call site; omit it for filtered-list jumps to
 *  keep a page-level crumb. */
export function jumpTo(
  navigate: (to: Route, params?: RouteParams) => void,
  target: JumpTarget,
  id: string,
  opts: { label?: string | null; params?: RouteParams; recordId?: string } = {},
): void {
  setJump(target, id, opts.label ?? null);
  const route = JUMP_ROUTE[target];
  pushTrail({
    ...pageCrumb(route),
    recordId: opts.recordId ?? id,
    label: opts.label ?? undefined,
    params: opts.params,
  });
  // Match the bare `navigate(route)` call shape this replaces when there are no
  // params, so the arity stays identical to the hand-written jumps.
  if (opts.params) navigate(route, opts.params);
  else navigate(route);
}
