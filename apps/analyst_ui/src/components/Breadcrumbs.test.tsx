import { beforeEach, describe, expect, it } from "vitest";
import { render, screen as rtl, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../i18n";
import { RouterProvider } from "../router";
import { clearTrail, getTrail, pushTrail, resetTrailTo, type Crumb } from "../lib/trail";
import { peekJump } from "../lib/jump";
import { Breadcrumbs } from "./Breadcrumbs";

function renderCrumbs(lineage?: Crumb[]) {
  return render(
    <RouterProvider>
      <Breadcrumbs lineage={lineage} />
    </RouterProvider>,
  );
}

// A typical case lineage: customer › alert › case (data-derived, #215).
const CASE_LINEAGE: Crumb[] = [
  { route: "customers", recordId: "cust-1", label: "ACME Corp" },
  { route: "alerts", recordId: "a7", label: "ALERT-7" },
  { route: "cases", recordId: "c3", label: "CASE-3" },
];

beforeEach(() => {
  sessionStorage.clear();
  window.location.hash = "";
  clearTrail();
});

describe("Breadcrumbs (#199)", () => {
  it("renders nothing for a top-level page (trail length <= 1)", () => {
    resetTrailTo({ route: "customers", labelKey: "navCustomers" });
    renderCrumbs();
    expect(rtl.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
  });

  it("renders ancestors as buttons and the leaf as aria-current page", () => {
    resetTrailTo({ route: "customers", labelKey: "navCustomers" });
    pushTrail({ route: "alerts", labelKey: "navAlerts" });
    pushTrail({ route: "cases", recordId: "c3", label: "CASE-3" });
    renderCrumbs();

    const nav = rtl.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(nav).getByRole("button", { name: "Customers" })).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: "Alert inbox" })).toBeInTheDocument();

    const leaf = within(nav).getByText("CASE-3");
    expect(leaf).toHaveAttribute("aria-current", "page");
    expect(leaf.tagName).toBe("SPAN");
    expect(within(nav).queryByRole("button", { name: "CASE-3" })).toBeNull();
  });

  it("clicking an ancestor truncates the trail and navigates with its params restored", async () => {
    const user = userEvent.setup();
    resetTrailTo({ route: "customers", labelKey: "navCustomers", params: { q: "acme" } });
    pushTrail({ route: "alerts", labelKey: "navAlerts" });
    pushTrail({ route: "cases", recordId: "c3", label: "CASE-3" });
    renderCrumbs();

    await user.click(rtl.getByRole("button", { name: "Customers" }));

    expect(window.location.hash).toBe("#/customers?q=acme");
    expect(getTrail()).toEqual([{ route: "customers", labelKey: "navCustomers", params: { q: "acme" } }]);
  });

  it("collapses a deep trail behind a … expander that reveals the full path", async () => {
    const user = userEvent.setup();
    resetTrailTo({ route: "customers", labelKey: "navCustomers" });
    for (let i = 1; i <= 5; i++) pushTrail({ route: "cases", recordId: `c${i}`, label: `CASE-${i}` });
    renderCrumbs();

    // Deep trail collapses the middle — an interior crumb is hidden until expand.
    expect(rtl.queryByText("CASE-2")).toBeNull();
    await user.click(rtl.getByRole("button", { name: "Show full trail" }));
    expect(rtl.getByText("CASE-2")).toBeInTheDocument();
  });
});

describe("Breadcrumbs — relationship-lineage view (#215)", () => {
  it("renders a data-derived lineage on a cold landing (no walked path), without a toggle", () => {
    clearTrail(); // no path depth → only the lineage view applies
    renderCrumbs(CASE_LINEAGE);

    const nav = rtl.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(nav).getByRole("button", { name: "ACME Corp" })).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: "ALERT-7" })).toBeInTheDocument();
    const leaf = within(nav).getByText("CASE-3");
    expect(leaf).toHaveAttribute("aria-current", "page");
    expect(leaf.tagName).toBe("SPAN");
    // With no walked path there is nothing to toggle to.
    expect(rtl.queryByRole("group", { name: "Trail view" })).toBeNull();
  });

  it("stays hidden when neither a path nor a lineage has depth", () => {
    clearTrail();
    renderCrumbs([{ route: "customers", recordId: "cust-1", label: "ACME Corp" }]); // length 1
    expect(rtl.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
  });

  it("offers a Path/Lineage toggle when both a walked path and a lineage exist", () => {
    resetTrailTo({ route: "customers", labelKey: "navCustomers" });
    pushTrail({ route: "cases", recordId: "c3", label: "CASE-3" }); // path depth 2
    renderCrumbs(CASE_LINEAGE);

    const nav = rtl.getByRole("navigation", { name: "Breadcrumb" });
    // Default view is Path: the walked path (Customers › CASE-3), not the chain.
    expect(within(nav).getByRole("button", { name: "Customers" })).toBeInTheDocument();
    expect(within(nav).queryByText("ALERT-7")).toBeNull();
    const toggle = rtl.getByRole("group", { name: "Trail view" });
    expect(within(toggle).getByRole("button", { name: "Path" })).toHaveAttribute("aria-pressed", "true");
    expect(within(toggle).getByRole("button", { name: "Lineage" })).toHaveAttribute("aria-pressed", "false");
  });

  it("switches to the derived chain when the Lineage toggle is activated by keyboard", async () => {
    const user = userEvent.setup();
    resetTrailTo({ route: "customers", labelKey: "navCustomers" });
    pushTrail({ route: "cases", recordId: "c3", label: "CASE-3" });
    renderCrumbs(CASE_LINEAGE);

    const toggle = rtl.getByRole("group", { name: "Trail view" });
    const lineageBtn = within(toggle).getByRole("button", { name: "Lineage" });
    lineageBtn.focus();
    await user.keyboard("{Enter}");

    expect(lineageBtn).toHaveAttribute("aria-pressed", "true");
    const nav = rtl.getByRole("navigation", { name: "Breadcrumb" });
    // The derived chain now shows the alert that the walked path never visited.
    expect(within(nav).getByRole("button", { name: "ALERT-7" })).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: "ACME Corp" })).toBeInTheDocument();
  });

  it("jumps to a record (one-shot hand-off + navigation) when a lineage ancestor is clicked", async () => {
    const user = userEvent.setup();
    clearTrail();
    renderCrumbs(CASE_LINEAGE);

    await user.click(rtl.getByRole("button", { name: "ACME Corp" }));

    expect(window.location.hash).toBe("#/customers");
    expect(peekJump("customers")).toMatchObject({ id: "cust-1", label: "ACME Corp" });
  });
});
