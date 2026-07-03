import { beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTES } from "../router";
import {
  clearTrail,
  getTrail,
  pageCrumb,
  pushCrumb,
  pushTrail,
  reconcile,
  reconcileTrail,
  resetTrail,
  resetTrailTo,
  rootedTrail,
  setLeafLabel,
  setLeafLabelIn,
  subscribeTrail,
  truncateTo,
  truncateTrailTo,
  type Crumb,
} from "./trail";

const customers: Crumb = { route: "customers", labelKey: "navCustomers" };
const alerts: Crumb = { route: "alerts", labelKey: "navAlerts" };
const cases: Crumb = { route: "cases", labelKey: "navCases" };

describe("rootedTrail (pure) — Dashboard-anchored seeding (#199)", () => {
  it("anchors a non-dashboard route at the Dashboard root so it always has a breadcrumb", () => {
    expect(rootedTrail("cases").map((c) => c.route)).toEqual(["dashboard", "cases"]);
  });

  it("keeps the dashboard itself a single crumb — no lone breadcrumb on home", () => {
    expect(rootedTrail("dashboard").map((c) => c.route)).toEqual(["dashboard"]);
    // length 1 → the Breadcrumbs component renders nothing.
    expect(rootedTrail("dashboard")).toHaveLength(1);
  });

  it("carries the deep-link params on the page crumb (filters survive a get-me-home hop back)", () => {
    expect(rootedTrail("cases", { status: "open" })[1]).toMatchObject({
      route: "cases",
      params: { status: "open" },
    });
  });
});

describe("trail reducers (pure)", () => {
  it("appends a crumb for a new route", () => {
    expect(pushCrumb([customers], alerts)).toEqual([customers, alerts]);
  });

  it("replaces the leaf in place when the same route+recordId is re-pushed (label refresh)", () => {
    const t = [customers, { route: "cases" as const, recordId: "c1", label: "CASE-1" }];
    const next = pushCrumb(t, { route: "cases", recordId: "c1", label: "CASE-1 (updated)" });
    expect(next).toHaveLength(2);
    expect(next[1].label).toBe("CASE-1 (updated)");
  });

  it("truncates back to an ancestor on revisit (kills A › B › A loops)", () => {
    const next = pushCrumb([customers, alerts, cases], { ...customers });
    expect(next).toEqual([customers]);
  });

  it("treats different recordIds on the same route as distinct leaves (append)", () => {
    const t = [{ route: "cases" as const, recordId: "c1", label: "CASE-1" }];
    const next = pushCrumb(t, { route: "cases", recordId: "c2", label: "CASE-2" });
    expect(next).toHaveLength(2);
  });

  it("caps the trail length while preserving the root crumb", () => {
    let t: Crumb[] = [customers];
    for (let i = 0; i < 20; i++) t = pushCrumb(t, { route: "cases", recordId: `c${i}`, label: `CASE-${i}` });
    expect(t.length).toBeLessThanOrEqual(8);
    expect(t[0]).toEqual(customers); // root survives the cap
    expect(t[t.length - 1].recordId).toBe("c19"); // newest survives
  });

  it("resetTrail returns a single-root trail", () => {
    expect(resetTrail(alerts)).toEqual([alerts]);
  });

  it("truncateTo slices inclusively at the clicked index", () => {
    expect(truncateTo([customers, alerts, cases], 1)).toEqual([customers, alerts]);
  });

  it("setLeafLabelIn updates only the leaf label + recordId", () => {
    const next = setLeafLabelIn([customers, { route: "cases" }], "CASE-9", "c9");
    expect(next[0]).toEqual(customers);
    expect(next[1]).toEqual({ route: "cases", label: "CASE-9", recordId: "c9" });
  });

  it("pageCrumb maps a route to its nav i18n key", () => {
    expect(pageCrumb("customers")).toEqual({ route: "customers", labelKey: "navCustomers" });
    expect(pageCrumb("transactions")).toEqual({ route: "transactions", labelKey: "navTransactions" });
  });

  it("has a page-level label for every route", () => {
    for (const route of ROUTES) {
      expect(pageCrumb(route)).toMatchObject({ route, labelKey: expect.any(String) });
    }
  });

  it("reconcile truncates to an ancestor that matches the new route", () => {
    expect(reconcile([customers, alerts, cases], "alerts")).toEqual([customers, alerts]);
  });

  it("reconcile appends a page crumb when navigating forward to an unrelated route", () => {
    expect(reconcile([customers, alerts], "history")).toEqual([customers, alerts, pageCrumb("history")]);
  });

  it("reconcile leaves a fresh leaf alone even when the route repeats deeper", () => {
    const t: Crumb[] = [
      customers,
      { route: "cases", recordId: "c1", label: "CASE-1" },
      alerts,
      { route: "cases", recordId: "c2", label: "CASE-2" },
    ];
    // Leaf is CASE-2 on route "cases"; must NOT truncate back to the CASE-1 occurrence.
    expect(reconcile(t, "cases")).toBe(t);
  });
});

describe("trail store (module state + sessionStorage)", () => {
  beforeEach(() => {
    sessionStorage.clear();
    clearTrail();
  });

  it("pushTrail mutates module state and getTrail reflects it", () => {
    resetTrailTo(customers);
    pushTrail(alerts);
    expect(getTrail()).toEqual([customers, alerts]);
  });

  it("persists to sessionStorage under aml.analyst.trail.v1", () => {
    resetTrailTo(customers);
    pushTrail(alerts);
    expect(JSON.parse(sessionStorage.getItem("aml.analyst.trail.v1")!)).toEqual([customers, alerts]);
  });

  it("setLeafLabel rewrites the current leaf", () => {
    resetTrailTo(customers);
    pushTrail({ route: "cases", recordId: "c3" });
    setLeafLabel("CASE-3", "c3");
    expect(getTrail()[1]).toEqual({ route: "cases", recordId: "c3", label: "CASE-3" });
  });

  it("truncateTrailTo slices the live trail", () => {
    resetTrailTo(customers);
    pushTrail(alerts);
    pushTrail(cases);
    truncateTrailTo(0);
    expect(getTrail()).toEqual([customers]);
  });

  it("reconcileTrail keeps the live trail honest with the route", () => {
    resetTrailTo(customers);
    pushTrail(alerts);
    pushTrail(cases);
    reconcileTrail("alerts");
    expect(getTrail()).toEqual([customers, alerts]);
  });

  it("notifies subscribers on change", () => {
    const fn = vi.fn();
    const unsub = subscribeTrail(fn);
    resetTrailTo(customers);
    expect(fn).toHaveBeenCalled();
    unsub();
    fn.mockClear();
    pushTrail(alerts);
    expect(fn).not.toHaveBeenCalled();
  });
});
