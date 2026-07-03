import type { Route } from "../router";
import type { Crumb } from "./trail";
import type { AlertRecord, CaseRecord, CustomerRecord, TransactionRecord } from "../types";

/** Record routes that can anchor a data-derived lineage (#215). */
export type LineageRoute = Extract<Route, "cases" | "alerts" | "transactions" | "customers">;

/** Loaded record collections the resolver may walk. All optional — the calling
 *  page passes only what it already has in hand; the resolver never fetches. */
export interface LineageStores {
  cases?: readonly CaseRecord[];
  alerts?: readonly AlertRecord[];
  customers?: readonly CustomerRecord[];
  transactions?: readonly TransactionRecord[];
}

/** The leaf record to derive an ownership lineage for. */
export interface LineageLeaf {
  route: LineageRoute;
  id: string;
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

/** A customer ancestor crumb, identified by `customerId`. Prefers the full
 *  customer record's name when loaded, then a caller-supplied fallback (e.g. the
 *  alert's subject name), then a short id. Returns null when there is no link. */
function customerCrumb(
  stores: LineageStores,
  customerId: string | null | undefined,
  fallbackName?: string | null,
): Crumb | null {
  if (!customerId) return null;
  const cust = stores.customers?.find((c) => c.id === customerId);
  return {
    route: "customers",
    recordId: customerId,
    label: cust?.name || fallbackName || shortId(customerId),
  };
}

/** `customer › alert › case` — the case's source alert is the alert that points
 *  back to it (`alert.caseId`); the owning customer comes off that alert. */
function caseLineage(id: string, stores: LineageStores): Crumb[] {
  const record = stores.cases?.find((c) => c.id === id);
  if (!record) return [];
  const alert = stores.alerts?.find((a) => a.caseId === record.id);
  const crumbs: Crumb[] = [];
  const customer = customerCrumb(stores, alert?.customerId, alert?.subjectName ?? record.subjectName);
  if (customer) crumbs.push(customer);
  if (alert) crumbs.push({ route: "alerts", recordId: alert.id, label: alert.ref });
  crumbs.push({ route: "cases", recordId: record.id, label: record.ref });
  return crumbs.length > 1 ? crumbs : [];
}

/** `customer › alert` — the alert carries the owning customer link directly. */
function alertLineage(id: string, stores: LineageStores): Crumb[] {
  const record = stores.alerts?.find((a) => a.id === id);
  if (!record) return [];
  const crumbs: Crumb[] = [];
  const customer = customerCrumb(stores, record.customerId, record.subjectName);
  if (customer) crumbs.push(customer);
  crumbs.push({ route: "alerts", recordId: record.id, label: record.ref });
  return crumbs.length > 1 ? crumbs : [];
}

/** `customer › transaction` — the transaction carries its owning customer. */
function transactionLineage(id: string, stores: LineageStores): Crumb[] {
  const record = stores.transactions?.find((tx) => tx.id === id);
  if (!record) return [];
  const crumbs: Crumb[] = [];
  const customer = customerCrumb(stores, record.customerId);
  if (customer) crumbs.push(customer);
  crumbs.push({ route: "transactions", recordId: record.id, label: record.ref });
  return crumbs.length > 1 ? crumbs : [];
}

/** Derive the semantic ownership chain for a record from its link fields,
 *  independent of the navigation path the analyst walked (#215). Returns an
 *  ordered `Crumb[]` ending in the leaf record, or `[]` when no lineage exists
 *  (a trivial single-record chain — e.g. a customer, the root of every chain,
 *  or a case/alert/transaction with no upstream link). The crumbs reuse the
 *  `Crumb` model so `Breadcrumbs` renders them with the existing RTL/a11y plumbing. */
export function lineageOf(leaf: LineageLeaf, stores: LineageStores): Crumb[] {
  switch (leaf.route) {
    case "cases":
      return caseLineage(leaf.id, stores);
    case "alerts":
      return alertLineage(leaf.id, stores);
    case "transactions":
      return transactionLineage(leaf.id, stores);
    case "customers":
    default:
      // A customer is the root of the ownership chain — no upstream lineage.
      return [];
  }
}
