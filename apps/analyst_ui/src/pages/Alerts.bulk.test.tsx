import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Mutable role set so a single mock can serve both the manager (bulk dismiss)
// and analyst (gated) cases — the gateway stays the real enforcer regardless.
const auth = vi.hoisted(() => ({ roleList: ["manager_l2", "analyst_l1"] as string[] }));
vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "manager1",
  roles: () => auth.roleList,
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;

function alert(id: string, ref: string, over: Partial<Record<string, unknown>> = {}) {
  return {
    id,
    ref,
    createdTs: NOW - 5 * HOUR,
    updatedTs: NOW - 5 * HOUR,
    source: "monitoring",
    typology: "structuring",
    severity: "high",
    score: 0.9,
    customerId: "cu1",
    subjectName: `Subject ${id}`,
    entityId: `e-${id}`,
    detail: {},
    status: "new",
    caseId: null,
    assignee: "",
    resolvedBy: null,
    resolvedTs: null,
    resolution: null,
    ...over,
  };
}

const api = vi.hoisted(() => ({
  listAlerts: vi.fn(),
  escalateAlert: vi.fn(),
  dismissAlert: vi.fn(),
  getCustomer: vi.fn(),
}));
vi.mock("../api", () => api);

// Minimal customer record so the evidence packet's getCustomer (#267) resolves.
const CUSTOMER = {
  id: "cu1",
  ref: "CUST-000001",
  createdTs: NOW - 100 * HOUR,
  updatedTs: NOW - 100 * HOUR,
  name: "Bulk Subject",
  schema: "Person",
  nationality: "NL",
  branch: "Riverton",
  birthDate: null,
  idNumber: null,
  passportNumber: null,
  registrationNumber: null,
  address: null,
  risk: "medium",
  riskScore: 0.5,
  status: "active",
  screeningRunId: null,
  screenedTs: null,
  createdBy: "manager1",
  openAlerts: 1,
  events: [],
};

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { RouterProvider } from "../router";
import { Alerts } from "./Alerts";

function renderAlerts() {
  return render(
    <RouterProvider>
      <ToastProvider>
        <Alerts />
      </ToastProvider>
    </RouterProvider>,
  );
}

const THREE = [alert("a1", "ALRT-1"), alert("a2", "ALRT-2"), alert("a3", "ALRT-3")];

describe("Alerts bulk selection (issue #102)", () => {
  beforeEach(() => {
    window.location.hash = "";
    sessionStorage.clear();
    auth.roleList = ["manager_l2", "analyst_l1"];
    Object.values(api).forEach((fn) => fn.mockReset());
    api.getCustomer.mockResolvedValue(CUSTOMER);
    api.listAlerts.mockResolvedValue(THREE);
  });

  it("selecting 3 alerts and dismissing applies the reason to each, reports outcomes, and refreshes", async () => {
    const user = userEvent.setup();
    api.dismissAlert.mockImplementation((id: string) => Promise.resolve(alert(id, `ALRT-${id}`, { status: "dismissed" })));
    renderAlerts();
    await rtl.findAllByText("ALRT-1"); // #109 auto-select also echoes the ref in the detail header
    expect(api.listAlerts).toHaveBeenCalledTimes(1);

    // Select all three via the header checkbox.
    await user.click(rtl.getByRole("checkbox", { name: "Select all rows" }));

    // The contextual bar appears with the count and the bulk actions.
    expect(rtl.getByText("3 selected")).toBeInTheDocument();
    const bar = rtl.getByRole("region", { name: /Bulk actions/ });

    // Enter one shared reason and dismiss.
    await user.type(within(bar).getByPlaceholderText(/applied to all selected/), "duplicate alert");
    await user.click(within(bar).getByRole("button", { name: "Dismiss" }));

    // Each selected alert was dismissed with the shared reason.
    await waitFor(() => expect(api.dismissAlert).toHaveBeenCalledTimes(3));
    expect(api.dismissAlert).toHaveBeenCalledWith("a1", "duplicate alert");
    expect(api.dismissAlert).toHaveBeenCalledWith("a2", "duplicate alert");
    expect(api.dismissAlert).toHaveBeenCalledWith("a3", "duplicate alert");

    // The per-row report shows every outcome succeeded (scoped to the report
    // dialog — the toast carries the same text).
    const report = await rtl.findByRole("dialog", { name: /Dismissing 3 alerts/ });
    expect(within(report).getByText("3 succeeded")).toBeInTheDocument();

    // The list refreshed after the batch (initial load + post-bulk reload).
    await waitFor(() => expect(api.listAlerts).toHaveBeenCalledTimes(2));
  });

  it("reports a partial failure without aborting the batch", async () => {
    const user = userEvent.setup();
    api.dismissAlert.mockImplementation((id: string) =>
      id === "a2"
        ? Promise.reject(new Error("Gateway 403: forbidden"))
        : Promise.resolve(alert(id, `ALRT-${id}`, { status: "dismissed" })),
    );
    renderAlerts();
    await rtl.findAllByText("ALRT-1"); // #109 auto-select also echoes the ref in the detail header

    await user.click(rtl.getByRole("checkbox", { name: "Select all rows" }));
    const bar = rtl.getByRole("region", { name: /Bulk actions/ });
    await user.type(within(bar).getByPlaceholderText(/applied to all selected/), "noise");
    await user.click(within(bar).getByRole("button", { name: "Dismiss" }));

    await waitFor(() => expect(api.dismissAlert).toHaveBeenCalledTimes(3)); // did not stop at a2
    const report = await rtl.findByRole("dialog", { name: /Dismissing 3 alerts/ });
    expect(within(report).getByText("2 succeeded")).toBeInTheDocument();
    expect(within(report).getByText("1 failed")).toBeInTheDocument();
    // The failed alert is named with its gateway error.
    expect(within(report).getByText(/Gateway 403/)).toBeInTheDocument();
  });

  it("range-selects with shift-click between two rows", async () => {
    const user = userEvent.setup();
    renderAlerts();
    await rtl.findAllByText("ALRT-1"); // #109 auto-select also echoes the ref in the detail header

    const boxes = rtl.getAllByRole("checkbox", { name: /Select ALRT/ });
    await user.click(boxes[0]); // anchor on row 1
    // Shift-click must carry the modifier on the native event, so fireEvent
    // (userEvent.click's options don't set event.shiftKey).
    fireEvent.click(boxes[2], { shiftKey: true }); // extend to row 3

    // Rows 1–3 selected (inclusive range) → count is 3.
    expect(await rtl.findByText("3 selected")).toBeInTheDocument();
    expect((boxes[1] as HTMLInputElement).checked).toBe(true); // the middle row joined
  });

  it("disables the bulk dismiss for non-managers with a 'Requires manager' note", async () => {
    auth.roleList = ["analyst_l1"]; // analyst only
    const user = userEvent.setup();
    renderAlerts();
    await rtl.findAllByText("ALRT-1"); // #109 auto-select also echoes the ref in the detail header

    await user.click(rtl.getByRole("checkbox", { name: "Select all rows" }));
    const bar = rtl.getByRole("region", { name: /Bulk actions/ });

    // No dismiss control; the manager-gate note explains why.
    expect(within(bar).queryByRole("button", { name: "Dismiss" })).toBeNull();
    expect(within(bar).getByText("Requires manager")).toBeInTheDocument();
    // Escalate stays available to analysts (mirrors the single-action gates).
    expect(within(bar).getByRole("button", { name: /Escalate/ })).toBeInTheDocument();
  });

  it("clears the selection when a filter changes", async () => {
    const user = userEvent.setup();
    renderAlerts();
    await rtl.findAllByText("ALRT-1"); // #109 auto-select also echoes the ref in the detail header

    await user.click(rtl.getByRole("checkbox", { name: "Select all rows" }));
    expect(rtl.getByText("3 selected")).toBeInTheDocument();

    // Change the severity filter (now a Segmented control, #101) → selection
    // bar disappears.
    const severityGroup = rtl.getByRole("group", { name: "Severity" });
    await user.click(within(severityGroup).getByRole("button", { name: "High" }));
    await waitFor(() => expect(rtl.queryByText("3 selected")).not.toBeInTheDocument());
  });
});
