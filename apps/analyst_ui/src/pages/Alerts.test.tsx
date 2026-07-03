import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen as rtl, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const authMock = vi.hoisted(() => ({ roles: vi.fn(() => ["analyst_l1"] as string[]) }));
vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: authMock.roles,
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;

const ALERT = {
  id: "a1",
  ref: "ALRT-0001",
  createdTs: NOW - 90 * HOUR,
  updatedTs: NOW - 90 * HOUR,
  source: "monitoring",
  typology: "structuring",
  severity: "critical",
  score: 0.98,
  customerId: "cu1",
  subjectName: "Atlas Exchange",
  entityId: "e1",
  detail: {},
  status: "new",
  caseId: null,
  assignee: "",
  resolvedBy: null,
  resolvedTs: null,
  resolution: null,
};

const api = vi.hoisted(() => ({
  listAlerts: vi.fn(),
  escalateAlert: vi.fn(),
  dismissAlert: vi.fn(),
  holdAlert: vi.fn(),
  releaseAlert: vi.fn(),
  getCustomer: vi.fn(),
}));
vi.mock("../api", () => api);

// Customer fixture for the evidence packet (#267): the alert's `customerId`
// resolves to this record via getCustomer.
const CUSTOMER = {
  id: "cu1",
  ref: "CUST-000007",
  createdTs: NOW - 200 * HOUR,
  updatedTs: NOW - 10 * HOUR,
  name: "Atlas Exchange LLC",
  schema: "Company",
  nationality: "NL",
  branch: "Riverton",
  birthDate: null,
  idNumber: null,
  passportNumber: null,
  registrationNumber: "REG-991",
  address: "Riverton, Westland",
  risk: "high",
  riskScore: 0.9,
  status: "active",
  screeningRunId: "run-1",
  screenedTs: NOW - 24 * HOUR,
  createdBy: "analyst1",
  openAlerts: 3,
  events: [],
};

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { peekJump } from "../lib/jump";
import { clearTrail, getTrail, pageCrumb, pushTrail, resetTrailTo } from "../lib/trail";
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

// Issue #109 auto-selects the first alert, so a ref now renders both in its
// table row (.miniid) AND in the detail header (.ct). These helpers scope ref
// queries to the worklist table so they stay unambiguous.
const worklist = () => rtl.getByRole("table");
// Waits for the worklist table to mount, then for the ref row within it.
async function findRowRef(ref: string) {
  const table = await rtl.findByRole("table");
  return within(table).findByText(ref);
}
const rowRefIn = (ref: string) => within(worklist()).getByText(ref);
const queryRowRef = (ref: string) => within(worklist()).queryByText(ref);

function mockNarrowSplit(matches = true) {
  const mql = {
    matches,
    media: "(max-width: 1180px)",
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  };
  vi.stubGlobal("matchMedia", vi.fn(() => mql));
  return mql;
}

describe("Alerts", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    window.location.hash = "";
    sessionStorage.clear();
    clearTrail();
    authMock.roles.mockReturnValue(["analyst_l1"]);
    Object.values(api).forEach((fn) => fn.mockReset());
    api.getCustomer.mockResolvedValue(CUSTOMER);
    api.listAlerts.mockResolvedValue([
      ALERT,
      {
        ...ALERT,
        id: "a2",
        ref: "ALRT-0002",
        createdTs: NOW - HOUR,
        updatedTs: NOW - HOUR,
        severity: "medium",
        typology: "velocity",
        subjectName: "Harbor Trading",
        status: "in_review",
      },
    ]);
  });

  it("nests the master/detail split in a flex .fill-host so each pane owns its scroll, not the whole page", async () => {
    // Scroll containment (index.css `.page:has(.fill-shell) > .fill-host` flex
    // column) only works if `.split.fill-shell` is a descendant of the
    // `.fill-host` page wrapper. A bare wrapper leaves the split's flex:1 inert
    // and the long list/detail clipped with no scrollbar — guard the contract.
    const { container } = renderAlerts();
    await rtl.findByRole("table");
    const host = container.querySelector(".fill-host");
    expect(host).not.toBeNull();
    expect(host!.querySelector(".split.fill-shell")).not.toBeNull();
  });

  it("groups alerts by severity with visible critical/open/overdue rollups", async () => {
    const user = userEvent.setup();
    renderAlerts();
    await findRowRef("ALRT-0001");

    const groupControl = rtl.getByRole("group", { name: "Group by" });
    await user.click(within(groupControl).getByRole("button", { name: "Severity" }));

    const critical = rtl.getByRole("button", { name: /Severity · Critical/ });
    expect(critical).toHaveClass("critical");
    expect(critical).toHaveAttribute("aria-expanded", "true");
    expect(critical).toHaveTextContent("Critical");
    expect(critical).toHaveTextContent("1 open alert");
    expect(critical).toHaveTextContent("1 overdue");

    critical.focus();
    await user.keyboard("{Enter}");
    expect(critical).toHaveAttribute("aria-expanded", "false");
    // The collapsed critical row leaves the worklist (its ref may still show in
    // the auto-selected detail header, so scope to the table).
    expect(queryRowRef("ALRT-0001")).not.toBeInTheDocument();
    expect(rowRefIn("ALRT-0002")).toBeInTheDocument();
  });

  it("reloads subject text searches through the alerts API", async () => {
    const user = userEvent.setup();
    renderAlerts();
    await findRowRef("ALRT-0001");

    await user.type(rtl.getByPlaceholderText(/Filter by subject or ref/), "harbor");

    await waitFor(() => {
      expect(api.listAlerts).toHaveBeenCalledWith(expect.objectContaining({ q: "harbor" }));
    });
  });

  it("shows active-filter chips, reflects them in the hash, and clears them", async () => {
    const user = userEvent.setup();
    renderAlerts();
    await findRowRef("ALRT-0001");

    // Pick a severity from the Segmented control (house convention #101: short,
    // bounded option sets are inline buttons, never a <select> dropdown).
    const severityGroup = rtl.getByRole("group", { name: "Severity" });
    await user.click(within(severityGroup).getByRole("button", { name: "Critical" }));

    // A chip summarises the active filter and the hash carries it (shareable).
    expect(await rtl.findByText("Severity: Critical")).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toContain("severity=critical"));

    // Clearing just that filter removes the chip and drops it from the hash.
    await user.click(rtl.getByRole("button", { name: "Clear Severity: Critical filter" }));
    expect(rtl.queryByText("Severity: Critical")).not.toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).not.toContain("severity="));
  });

  it("seeds filters from the URL hash on mount", async () => {
    window.location.hash = "#/alerts?severity=critical";
    renderAlerts();
    await findRowRef("ALRT-0001");

    // The Segmented severity control reflects the seeded value via aria-pressed.
    const severityGroup = rtl.getByRole("group", { name: "Severity" });
    expect(within(severityGroup).getByRole("button", { name: "Critical" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(rtl.getByText("Severity: Critical")).toBeInTheDocument();
    await waitFor(() =>
      expect(api.listAlerts).toHaveBeenCalledWith(expect.objectContaining({ severity: "critical" })),
    );
  });

  // Issue #101 — severity/typology/source filters are Segmented controls, not
  // native <select> dropdowns (their option sets are short and bounded).
  it("renders severity, typology, and source as Segmented controls (no native selects)", async () => {
    const user = userEvent.setup();
    renderAlerts();
    await findRowRef("ALRT-0001");

    // None of the three filters is a <select> anymore.
    expect(rtl.queryByRole("combobox", { name: "Severity" })).not.toBeInTheDocument();
    expect(rtl.queryByRole("combobox", { name: "Typology" })).not.toBeInTheDocument();
    expect(rtl.queryByRole("combobox", { name: "Source" })).not.toBeInTheDocument();

    // Each is a labelled button group with an "All" reset plus one per value.
    const typologyGroup = rtl.getByRole("group", { name: "Typology" });
    expect(within(typologyGroup).getByRole("button", { name: "Structuring" })).toBeInTheDocument();
    const sourceGroup = rtl.getByRole("group", { name: "Source" });
    expect(within(sourceGroup).getByRole("button", { name: "Monitoring" })).toBeInTheDocument();

    // Selecting a source segment drives the server query and marks it pressed.
    await user.click(within(sourceGroup).getByRole("button", { name: "Monitoring" }));
    await waitFor(() =>
      expect(api.listAlerts).toHaveBeenCalledWith(expect.objectContaining({ source: "monitoring" })),
    );
    expect(within(sourceGroup).getByRole("button", { name: "Monitoring" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  // Issue #109 — the detail pane is never an empty void on load: the first
  // visible alert is auto-selected, exactly like the Cases worklist.
  it("auto-selects the first visible alert on load", async () => {
    renderAlerts();
    // The first row's detail (escalate CTA + its ref in the panel) is present
    // without any click.
    expect(await rtl.findByRole("button", { name: /Escalate/ })).toBeInTheDocument();
    const firstRow = rowRefIn("ALRT-0001").closest("tr")!;
    expect(firstRow).toHaveAttribute("aria-selected", "true");
  });

  it("shows empty-pane guidance when no alert is selectable", async () => {
    api.listAlerts.mockResolvedValueOnce([]);
    renderAlerts();
    // Empty list → intentional copy, not a blank void, and no escalate CTA
    // (nothing is auto-selectable).
    await rtl.findByText("No alerts match the current filters.");
    expect(rtl.queryByRole("button", { name: /Escalate/ })).not.toBeInTheDocument();
  });

  it("opens the alert detail in a drawer when the split pane has collapsed", async () => {
    const user = userEvent.setup();
    mockNarrowSplit();
    renderAlerts();

    await user.click(await findRowRef("ALRT-0002"));

    const drawer = await rtl.findByRole("dialog", { name: /ALRT-0002/ });
    expect(drawer).toBeInTheDocument();
    expect(within(drawer).getAllByText("Harbor Trading").length).toBeGreaterThan(0);
  });

  it("closes the desktop detail back to the auto-selected first alert (✕ is not inert)", async () => {
    const user = userEvent.setup();
    renderAlerts();
    await findRowRef("ALRT-0001");

    // Wide split (jsdom has no matchMedia): #109 auto-selects the first alert,
    // whose ref shows in the detail header (.ct), distinct from the row .miniid.
    const detailRef = () => document.querySelector(".ct")?.textContent;
    expect(detailRef()).toBe("ALRT-0001");

    // Selecting another alert moves the detail to it…
    await user.click(rowRefIn("ALRT-0002"));
    await waitFor(() => expect(detailRef()).toBe("ALRT-0002"));

    // …and the detail ✕ clears the explicit selection, reverting to the first
    // alert instead of doing nothing (regression: it was wired drawer-only, a
    // no-op in the desktop split-pane).
    await user.click(rtl.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(detailRef()).toBe("ALRT-0001"));
  });

  it("labels the breadcrumb trail leaf with the alert ref on selection (#199 Phase 2)", async () => {
    const user = userEvent.setup();
    // Seed a 2-deep trail so the alerts page is the leaf (as if reached via a jump).
    resetTrailTo({ route: "customers", labelKey: "navCustomers" });
    pushTrail(pageCrumb("alerts"));
    renderAlerts();

    await user.click(await findRowRef("ALRT-0002"));

    await waitFor(() => {
      const trail = getTrail();
      expect(trail[trail.length - 1]).toMatchObject({ route: "alerts", label: "ALRT-0002", recordId: "a2" });
    });
  });

  it("shows per-status counts over the loaded rows on the status tabs", async () => {
    renderAlerts();
    await findRowRef("ALRT-0001");

    // Two loaded rows, both open-like (new / in_review) → Open (2), All (2).
    const statusGroup = rtl.getByRole("group", { name: "Status" });
    expect(within(statusGroup).getByRole("button", { name: /Open/ })).toHaveTextContent("2");
    expect(within(statusGroup).getByRole("button", { name: /All/ })).toHaveTextContent("2");
  });

  it("links alert detail transaction refs to the transaction ledger", async () => {
    const user = userEvent.setup();
    api.listAlerts.mockResolvedValueOnce([
      {
        ...ALERT,
        detail: { txnRefs: ["TX-1001", "TX-1002"] },
      },
    ]);

    renderAlerts();
    // (auto-selected already, but an explicit click keeps the intent clear)
    await user.click(await findRowRef("ALRT-0001"));
    await user.click(rtl.getByRole("button", { name: "TX-1001" }));

    expect(window.location.hash).toBe("#/transactions");
    expect(peekJump("transactions")?.id).toBe("TX-1001");
  });

  it("offers a customer search when the alert subject has no resolved customer", async () => {
    const user = userEvent.setup();
    api.listAlerts.mockResolvedValueOnce([
      {
        ...ALERT,
        customerId: null,
        subjectName: "Harbor Trading",
      },
    ]);

    renderAlerts();
    await user.click(await findRowRef("ALRT-0001"));
    await user.click(await rtl.findByRole("button", { name: "Find customer" }));

    expect(window.location.hash).toBe("#/customers?q=Harbor+Trading");
  });

  // Issue #110 — keyboard & screen-reader operability of the queue rows.
  it("opens the alert detail from the keyboard (focusable row, Enter activates)", async () => {
    const user = userEvent.setup();
    renderAlerts();
    const ref = await findRowRef("ALRT-0001");
    const row = ref.closest("tr")!;

    // The row is a real tab stop, not a click-only div.
    expect(row).toHaveAttribute("tabindex", "0");
    row.focus();
    expect(row).toHaveFocus();

    // Enter activates the row → the detail panel opens (escalate CTA appears).
    await user.keyboard("{Enter}");
    expect(await rtl.findByRole("button", { name: /Escalate/ })).toBeInTheDocument();
    expect(row).toHaveAttribute("aria-selected", "true");
  });

  // Issue #101 — urgency accents on critical/high rows + IDs as quiet refs.
  it("accents critical and high rows and keeps the ref a quiet secondary chip", async () => {
    api.listAlerts.mockResolvedValueOnce([
      ALERT, // critical
      { ...ALERT, id: "a2", ref: "ALRT-0002", severity: "high" },
      { ...ALERT, id: "a3", ref: "ALRT-0003", severity: "low" },
    ]);
    renderAlerts();

    const crit = (await findRowRef("ALRT-0001")).closest("tr")!;
    const high = rowRefIn("ALRT-0002").closest("tr")!;
    const low = rowRefIn("ALRT-0003").closest("tr")!;
    expect(crit).toHaveClass("row-urgent-critical");
    expect(high).toHaveClass("row-urgent-high");
    expect(low).not.toHaveClass("row-urgent-high");
    expect(low).not.toHaveClass("row-urgent-critical");

    // The UUID-like ref renders as a quiet, secondary `.miniid` chip in its row.
    expect(rowRefIn("ALRT-0001")).toHaveClass("miniid");
  });

  // Issue #267 — alert evidence packet: inline customer context, why-it-fired
  // summary, linked transactions, and one obvious primary next action.
  describe("evidence packet (#267)", () => {
    it("composes inline customer context, why-it-fired and linked transactions for a customer alert", async () => {
      api.listAlerts.mockResolvedValueOnce([
        {
          ...ALERT,
          customerId: "cu1",
          typology: "structuring",
          detail: {
            rule: "STR-001 Structuring / Smurfing",
            count: 4,
            threshold: 10000,
            windowHours: 24,
            total: 38000,
            txnRefs: ["TX-1001", "TX-1002"],
          },
        },
      ]);
      const { container } = renderAlerts();

      // Customer identity + standing + KYC recency + open work, fetched once.
      await rtl.findByText("Customer context");
      await waitFor(() => expect(api.getCustomer).toHaveBeenCalledWith("cu1"));
      const detail = container.querySelector(".split-detail")!;
      expect(within(detail as HTMLElement).getByText("Atlas Exchange LLC")).toBeInTheDocument();
      expect(within(detail as HTMLElement).getByText("CUST-000007")).toBeInTheDocument();
      expect(within(detail as HTMLElement).getByText("Active")).toBeInTheDocument();
      expect(within(detail as HTMLElement).getByText("High")).toBeInTheDocument();
      // openAlerts count from the customer record.
      expect(within(detail as HTMLElement).getByText("3")).toBeInTheDocument();

      // Why it fired — a prose summary with the breached threshold figures.
      expect(rtl.getByText("Why it fired")).toBeInTheDocument();
      expect(rtl.getByText(/structuring threshold/i)).toBeInTheDocument();

      // Linked transactions grouped under their own subheading, still clickable.
      expect(rtl.getByText("Linked transactions")).toBeInTheDocument();
      expect(rtl.getByRole("button", { name: "TX-1001" })).toBeInTheDocument();

      // Open cases deep-link to that customer's cases.
      const user = userEvent.setup();
      await user.click(within(detail as HTMLElement).getByRole("button", { name: /Open cases/ }));
      expect(window.location.hash).toBe("#/cases");
      expect(peekJump("casesCustomer")?.id).toBe("cu1");
    });

    it("fetches the customer context once per alert (no refetch storm)", async () => {
      api.listAlerts.mockResolvedValueOnce([
        { ...ALERT, customerId: "cu1" },
        { ...ALERT, id: "a2", ref: "ALRT-0002", customerId: "cu1", subjectName: "Harbor Trading" },
      ]);
      const user = userEvent.setup();
      renderAlerts();
      await rtl.findByText("Customer context");
      await waitFor(() => expect(api.getCustomer).toHaveBeenCalledTimes(1));

      // Switching to a second alert that shares the customer reuses the cache.
      await user.click(rowRefIn("ALRT-0002"));
      await waitFor(() => expect(document.querySelector(".ct")?.textContent).toBe("ALRT-0002"));
      expect(api.getCustomer).toHaveBeenCalledTimes(1);
    });

    it("still renders and keeps the Find-customer path for an alert without a customer", async () => {
      api.listAlerts.mockResolvedValueOnce([
        { ...ALERT, customerId: null, subjectName: "Harbor Trading", detail: {} },
      ]);
      const user = userEvent.setup();
      renderAlerts();

      await rtl.findByText("Customer context");
      // No customer fetch when there's nothing to resolve.
      expect(api.getCustomer).not.toHaveBeenCalled();
      // The Find-customer affordance survives.
      await user.click(await rtl.findByRole("button", { name: "Find customer" }));
      expect(window.location.hash).toBe("#/customers?q=Harbor+Trading");
    });

    it("makes the primary next action switch with the alert status", async () => {
      // Open alert → Escalate is the primary CTA.
      api.listAlerts.mockResolvedValueOnce([{ ...ALERT, customerId: "cu1", status: "new", caseId: null }]);
      const { unmount } = renderAlerts();
      const escalate = await rtl.findByRole("button", { name: /Escalate/ });
      expect(escalate).toHaveClass("primary");
      expect(rtl.queryByRole("button", { name: "View case" })).not.toBeInTheDocument();
      unmount();

      // Escalated alert → View case becomes the primary CTA, no Escalate.
      api.listAlerts.mockResolvedValueOnce([
        { ...ALERT, customerId: "cu1", status: "escalated", caseId: "case-1" },
      ]);
      renderAlerts();
      const viewCase = await rtl.findByRole("button", { name: "View case" });
      expect(viewCase).toHaveClass("primary");
      expect(rtl.queryByRole("button", { name: /Escalate/ })).not.toBeInTheDocument();
    });
  });

  // Issue #295 — payment-party interdiction: the matched sanctioned entity reads
  // prominently and the manager-gated hold/release flow (match adjudication).
  describe("interdiction (#295)", () => {
    const INTERDICTION = {
      ...ALERT,
      id: "ix1",
      ref: "ALRT-0009",
      typology: "sanctions_counterparty",
      source: "monitoring",
      subjectName: "Viktor Bout",
      score: 0.93,
      status: "new",
      detail: {
        rule: "INT-001 Payment-Party Interdiction",
        matchedEntity: "Viktor Bout",
        score: 0.93,
        datasets: ["default"],
        topics: ["sanction"],
        counterparty: "Viktor Bout",
        txnRefs: ["WIRE-1"],
      },
    };

    it("renders the matched sanctioned entity prominently in the detail", async () => {
      api.listAlerts.mockResolvedValueOnce([INTERDICTION]);
      const { container } = renderAlerts();
      await findRowRef("ALRT-0009");

      const detail = container.querySelector(".split-detail") as HTMLElement;
      expect(within(detail).getByText("Sanctioned counterparty")).toBeInTheDocument();
      // The matched entity name + its match score + datasets + topics.
      expect(within(detail).getByText("Matched entity")).toBeInTheDocument();
      expect(within(detail).getAllByText("Viktor Bout").length).toBeGreaterThan(0);
      // datasets/topics also appear in the raw detail dump below, so just assert
      // presence (the prominent block renders them as pills near the top). The
      // dataset code renders as a context-bearing ListBadge — humanized title
      // when no list metadata is loaded (#308).
      expect(within(detail).getAllByText("Default").length).toBeGreaterThan(0);
      expect(within(detail).getAllByText("sanction").length).toBeGreaterThan(0);
    });

    it("shows a permission note instead of hold for a non-manager", async () => {
      api.listAlerts.mockResolvedValueOnce([INTERDICTION]);
      renderAlerts();
      await findRowRef("ALRT-0009");
      expect(
        await rtl.findByText(/Holding or releasing an interdiction alert requires a manager/),
      ).toBeInTheDocument();
      expect(rtl.queryByRole("button", { name: "Hold (interdiction alert)" })).not.toBeInTheDocument();
    });

    it("lets a manager hold a payment, then release it with a required rationale", async () => {
      authMock.roles.mockReturnValue(["manager_l2", "analyst_l1"]);
      const user = userEvent.setup();
      api.listAlerts.mockResolvedValue([INTERDICTION]);
      // Hold returns the held alert; release returns the released alert.
      api.holdAlert.mockResolvedValue({ ...INTERDICTION, status: "held", assignee: "manager1" });
      api.releaseAlert.mockResolvedValue({
        ...INTERDICTION,
        status: "released",
        resolvedBy: "manager1",
        resolution: "name collision, different DoB",
      });

      renderAlerts();
      await findRowRef("ALRT-0009");

      // Manager sees Hold; clicking it calls the gateway.
      await user.click(await rtl.findByRole("button", { name: "Hold (interdiction alert)" }));
      await waitFor(() => expect(api.holdAlert).toHaveBeenCalledWith("ix1"));

      // Now held → the release control appears with the rationale input.
      const releaseBtn = await rtl.findByRole("button", { name: /Release/ });
      // Release is disabled until a rationale is entered (match adjudication).
      expect(releaseBtn).toBeDisabled();
      await user.type(
        rtl.getByPlaceholderText(/Why is this a false positive/),
        "name collision, different DoB",
      );
      expect(releaseBtn).toBeEnabled();
      await user.click(releaseBtn);
      await waitFor(() =>
        expect(api.releaseAlert).toHaveBeenCalledWith("ix1", "name collision, different DoB"),
      );
    });
  });
});
