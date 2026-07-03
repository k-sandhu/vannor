import { beforeEach, describe, expect, it, vi } from "vitest";
import { jumpTo, peekJump } from "./jump";
import { clearTrail, getTrail } from "./trail";

describe("jumpTo (#199 Phase 2)", () => {
  beforeEach(() => {
    sessionStorage.clear();
    clearTrail();
  });

  it("hands off the record, appends a labeled destination crumb, and navigates", () => {
    const navigate = vi.fn();
    jumpTo(navigate, "customers", "cust-1", { label: "ACME Corp" });

    // One-shot hand-off so the destination page selects the record.
    expect(peekJump("customers")).toMatchObject({ id: "cust-1", label: "ACME Corp" });
    // Navigates to the target's route (bare, no params — same arity as the
    // hand-written jump it replaces).
    expect(navigate).toHaveBeenCalledWith("customers");
    // Labels the trail leaf on arrival (before the page's own effects run).
    const trail = getTrail();
    expect(trail[trail.length - 1]).toMatchObject({ route: "customers", label: "ACME Corp", recordId: "cust-1" });
  });

  it("maps a customer-filtered target to its list route and keeps a page-level crumb when unlabeled", () => {
    const navigate = vi.fn();
    jumpTo(navigate, "alertsCustomer", "cust-9", { params: { customerId: "cust-9" } });

    expect(navigate).toHaveBeenCalledWith("alerts", { customerId: "cust-9" });
    const leaf = getTrail()[getTrail().length - 1];
    // No label → falls back to the page's nav key, not a record name.
    expect(leaf).toMatchObject({ route: "alerts", labelKey: "navAlerts" });
    expect(leaf.label).toBeUndefined();
  });
});
