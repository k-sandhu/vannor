import type { ScreenRequest } from "../api";

/** One-shot hand-off of a query to the Screening page (e.g. "re-screen" from
 *  History, or "quick screen" from the Dashboard). Kept module-local so it
 *  survives a hash navigation without a global store entry. */
let pending: ScreenRequest | null = null;

export function setPrefill(q: ScreenRequest): void {
  pending = q;
}

/** Returns the pending query once, then clears it. */
export function takePrefill(): ScreenRequest | null {
  const p = pending;
  pending = null;
  return p;
}
