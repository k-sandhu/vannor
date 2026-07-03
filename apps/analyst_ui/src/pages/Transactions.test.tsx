import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen as rtl, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: () => ["analyst_l1"],
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const TXN = {
  id: "t1",
  ref: "TX-1001",
  customerId: "cu1",
  ts: 1700000000000,
  amount: 9000,
  currency: "USD",
  direction: "credit",
  channel: "cash",
  counterpartyName: "Vladimir Putin",
  counterpartyCountry: "ae",
  description: "Cash counter deposit",
  ingestBatchId: "b1",
  ingestedTs: 1700000000000,
  alertIds: ["a1"],
  interdictionStatus: null,
};

const ALERT = {
  id: "a1",
  ref: "ALRT-0001",
  createdTs: 1700000000000,
  updatedTs: 1700000000000,
  source: "monitoring",
  typology: "structuring",
  severity: "high",
  score: 0.88,
  customerId: "cu1",
  subjectName: "Acme Trading",
  entityId: null,
  detail: { txnRefs: ["TX-1001"] },
  status: "new",
  caseId: "case1",
  assignee: "",
  resolvedBy: null,
  resolvedTs: null,
  resolution: null,
};

const ALERT_2 = {
  ...ALERT,
  id: "a2",
  ref: "ALRT-0002",
  severity: "critical",
  typology: "velocity",
  caseId: "case2",
};

const api = vi.hoisted(() => ({
  listTransactions: vi.fn(),
  listCustomers: vi.fn(),
  listAlerts: vi.fn(),
}));
vi.mock("../api", () => api);

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { clearJump, peekJump, setJump } from "../lib/jump";
import { RouterProvider } from "../router";
import { Transactions } from "./Transactions";

function renderTransactions() {
  return render(
    <RouterProvider>
      <ToastProvider>
        <Transactions />
      </ToastProvider>
    </RouterProvider>,
  );
}

describe("Transactions", () => {
  beforeEach(() => {
    window.location.hash = "";
    sessionStorage.clear();
    clearJump("alerts");
    clearJump("transactions");
    clearJump("transactionsCustomer");
    Object.values(api).forEach((fn) => fn.mockReset());
    api.listTransactions.mockResolvedValue([
      TXN,
      { ...TXN, id: "t2", ref: "TX-1002", counterpartyName: "Acme Corp", alertIds: [] },
      {
        ...TXN,
        id: "t3",
        ref: "TX-2001",
        customerId: "cu2",
        amount: 2000,
        channel: "wire",
        counterpartyName: "North Bridge LLC",
        alertIds: [],
      },
    ]);
    api.listAlerts.mockResolvedValue([ALERT]);
    api.listCustomers.mockResolvedValue([
      {
        id: "cu1",
        ref: "CUST-000001",
        name: "Acme Trading",
        createdTs: 1700000000000,
        updatedTs: 1700000000000,
        schema: "Company",
        nationality: null,
        branch: "Capital Central",
        birthDate: null,
        risk: "low",
        riskScore: 0,
        status: "active",
        screeningRunId: null,
        screenedTs: null,
        createdBy: "analyst1",
        openAlerts: 0,
        events: [],
      },
      {
        id: "cu2",
        ref: "CUST-000002",
        name: "Harbor Trading",
        createdTs: 1700000000000,
        updatedTs: 1700000000000,
        schema: "Company",
        nationality: null,
        branch: "Capital Central",
        birthDate: null,
        risk: "low",
        riskScore: 0,
        status: "active",
        screeningRunId: null,
        screenedTs: null,
        createdBy: "analyst1",
        openAlerts: 0,
        events: [],
      },
    ]);
  });

  it("lists ingested transactions", async () => {
    renderTransactions();
    expect(await rtl.findByText("TX-1001")).toBeInTheDocument();
    expect(rtl.getByText("Acme Corp")).toBeInTheDocument();
    expect(rtl.queryByText("Ingest transactions")).not.toBeInTheDocument();
  });

  it("opens the row a global-search jump points at", async () => {
    setJump("transactions", "t2");
    renderTransactions();

    const ref = await rtl.findByText("TX-1002");
    expect(ref.closest("tr")).toHaveAttribute("aria-current", "true");
    expect(rtl.getByText("TX-1001").closest("tr")).not.toHaveAttribute("aria-current");
    const drawer = await rtl.findByRole("dialog", { name: "TX-1002" });
    expect(drawer).toHaveTextContent("Acme Corp");
    await waitFor(() => expect(peekJump("transactions")).toBeNull()); // one-shot
  });

  // Issue #110 — the row is keyboard-operable (Enter opens the detail drawer).
  it("opens the detail drawer from the keyboard (focusable row, Enter activates)", async () => {
    const user = userEvent.setup();
    renderTransactions();
    const row = (await rtl.findByText("TX-1001")).closest("tr")!;
    expect(row).toHaveAttribute("tabindex", "0");
    row.focus();
    await user.keyboard("{Enter}");
    expect(await rtl.findByRole("dialog", { name: "TX-1001" })).toBeInTheDocument();
  });

  // Issue #101 — flagged rows lead with an urgency accent by worst severity.
  it("accents flagged rows by their worst linked-alert severity", async () => {
    renderTransactions();
    const flaggedRow = (await rtl.findByText("TX-1001")).closest("tr")!; // alert a1 = high
    const cleanRow = rtl.getByText("TX-1002").closest("tr")!; // no alerts
    expect(flaggedRow).toHaveClass("row-urgent-high");
    expect(cleanRow).not.toHaveClass("row-urgent-high");
    expect(cleanRow).not.toHaveClass("row-urgent-critical");
  });

  it("groups transactions by customer with exposure totals and collapsible rows", async () => {
    const user = userEvent.setup();
    renderTransactions();
    await rtl.findByText("TX-1001");

    const groupControl = rtl.getByRole("group", { name: "Group by" });
    await user.click(within(groupControl).getByRole("button", { name: "Customer" }));

    expect(sessionStorage.getItem("aml.groupBy.transactions")).toBe("customer");
    const acme = rtl.getByRole("button", { name: /Customer · Acme Trading/ });
    expect(acme).toHaveAttribute("aria-expanded", "true");
    expect(acme).toHaveTextContent("2 rows");
    expect(acme).toHaveTextContent("18,000 USD");
    expect(acme).toHaveTextContent("1 flagged");
    expect(rtl.getByRole("button", { name: /Customer · Harbor Trading/ })).toHaveTextContent("2,000 USD");

    await user.click(acme);
    expect(acme).toHaveAttribute("aria-expanded", "false");
    expect(rtl.queryByText("TX-1001")).not.toBeInTheDocument();
    expect(rtl.queryByText("TX-1002")).not.toBeInTheDocument();
    expect(rtl.getByText("TX-2001")).toBeInTheDocument();
  });

  it("resolves the customer filter from a customer ref or name", async () => {
    renderTransactions();
    await rtl.findByText("TX-1001");

    const input = rtl.getByPlaceholderText("Customer ref, name, or ID");
    await userEvent.type(input, "CUST-000001");
    await userEvent.click(rtl.getByRole("button", { name: "Filter" }));
    await waitFor(() =>
      expect(api.listTransactions).toHaveBeenLastCalledWith(expect.objectContaining({ customerId: "cu1" })),
    );

    await userEvent.clear(input);
    await userEvent.type(input, "acme");
    await userEvent.click(rtl.getByRole("button", { name: "Filter" }));
    await waitFor(() =>
      expect(api.listTransactions).toHaveBeenLastCalledWith(expect.objectContaining({ customerId: "cu1" })),
    );
  });

  it("passes monitoring filters through to the gateway", async () => {
    renderTransactions();
    await rtl.findByText("TX-1001");

    await userEvent.type(rtl.getByLabelText("Customer ref, name, or ID"), "CUST-000001");
    await userEvent.click(rtl.getByRole("button", { name: "Debit" }));
    await userEvent.click(rtl.getByRole("button", { name: "More filters" }));
    await userEvent.type(rtl.getByLabelText("From"), "2023-11-14");
    await userEvent.type(rtl.getByLabelText("To"), "2023-11-16");
    await userEvent.click(rtl.getByRole("button", { name: "Wire" }));
    await userEvent.type(rtl.getByLabelText("Minimum amount"), "1000");
    await userEvent.type(rtl.getByLabelText("Counterparty country"), "IR");
    await userEvent.click(rtl.getByRole("button", { name: "Filter" }));

    await waitFor(() =>
      expect(api.listTransactions).toHaveBeenLastCalledWith(
        expect.objectContaining({
          customerId: "cu1",
          direction: "debit",
          channel: "wire",
          minAmount: 1000,
          country: "IR",
          dateFrom: expect.any(Number),
          dateTo: expect.any(Number),
        }),
      ),
    );
  });

  it("links flagged transaction rows to the alert inbox", async () => {
    renderTransactions();
    const flagged = await rtl.findByRole("button", { name: /Flagged ALRT-0001/ });
    await userEvent.click(flagged);

    expect(window.location.hash).toBe("#/alerts");
    expect(peekJump("alerts")?.id).toBe("a1");
  });

  it("surfaces every related alert when a transaction has multiple alerts", async () => {
    api.listTransactions.mockResolvedValue([{ ...TXN, alertIds: ["a1", "a2"] }]);
    api.listAlerts.mockResolvedValue([ALERT, ALERT_2]);

    renderTransactions();
    const flagged = await rtl.findByRole("button", { name: /Flagged \(2\)/ });
    await userEvent.click(flagged);

    expect(peekJump("alerts")).toBeNull();
    const drawer = await rtl.findByRole("dialog", { name: "TX-1001" });
    expect(within(drawer).getByRole("button", { name: "ALRT-0001" })).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "ALRT-0002" })).toBeInTheDocument();
  });

  it("surfaces the interdiction-alert state on a held payment (issue #295)", async () => {
    // A held counterparty-sanctions alert is reflected on its payment via the
    // derived interdictionStatus the gateway returns on GET /transactions.
    api.listTransactions.mockResolvedValue([{ ...TXN, interdictionStatus: "held" }]);
    renderTransactions();

    // The "Held" interdiction pill shows in the row ...
    const pill = await rtl.findByLabelText("Interdiction: Held");
    expect(pill).toBeInTheDocument();

    // ... and again in the row-detail drawer under an Interdiction field.
    await userEvent.click(await rtl.findByText("TX-1001"));
    const drawer = await rtl.findByRole("dialog", { name: "TX-1001" });
    expect(within(drawer).getByText("Interdiction")).toBeInTheDocument();
  });

  it("shows no interdiction pill for a payment without a counterparty-sanctions alert", async () => {
    renderTransactions(); // TXN.interdictionStatus is null
    await rtl.findByText("TX-1001");
    expect(rtl.queryByLabelText(/^Interdiction:/)).not.toBeInTheDocument();
  });

  it("opens a transaction detail drawer from the row", async () => {
    renderTransactions();
    await userEvent.click(await rtl.findByText("TX-1001"));

    const drawer = await rtl.findByRole("dialog", { name: "TX-1001" });
    expect(drawer).toHaveTextContent("Cash counter deposit");
    expect(drawer).toHaveTextContent("ALRT-0001");
    expect(drawer).toHaveTextContent("CASE");
  });

  it("shows active-filter chips for applied filters, mirrors them in the hash, and clears one", async () => {
    const user = userEvent.setup();
    renderTransactions();
    await rtl.findByText("TX-1001");

    await user.click(rtl.getByRole("button", { name: "More filters" }));
    await user.click(rtl.getByRole("button", { name: "Wire" }));
    await user.type(rtl.getByLabelText("Counterparty country"), "IR");
    await user.click(rtl.getByRole("button", { name: "Filter" }));

    // Chips summarise the applied filters; the hash carries them (shareable).
    expect(await rtl.findByText("Channel: Wire")).toBeInTheDocument();
    expect(rtl.getByText("Country: IR")).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toContain("channel=wire"));
    expect(window.location.hash).toContain("country=IR");

    // Clearing the country chip re-runs the query without that filter.
    api.listTransactions.mockClear();
    await user.click(rtl.getByRole("button", { name: "Clear Country: IR filter" }));
    await waitFor(() =>
      expect(api.listTransactions).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ country: expect.anything() }),
      ),
    );
    expect(rtl.queryByText("Country: IR")).not.toBeInTheDocument();
  });

  it("keeps SavedViews and FilterBar chips wired inside the redesigned toolbar", async () => {
    const user = userEvent.setup();
    renderTransactions();
    await rtl.findByText("TX-1001");

    expect(rtl.getByRole("toolbar", { name: "Filters" })).toBeInTheDocument();
    expect(rtl.getByRole("button", { name: /Saved views/ })).toBeInTheDocument();
    expect(rtl.queryByLabelText("Minimum amount")).not.toBeInTheDocument();

    await user.click(rtl.getByRole("button", { name: "More filters" }));
    await user.type(rtl.getByLabelText("Minimum amount"), "1000");
    await user.type(rtl.getByLabelText("Counterparty country"), "IR");
    await user.click(rtl.getByRole("button", { name: "Filter" }));

    expect(await rtl.findByText("Min amount: 1000")).toBeInTheDocument();
    expect(rtl.getByText("Country: IR")).toBeInTheDocument();
    expect(rtl.getByRole("button", { name: /Saved views/ })).toBeInTheDocument();
  });

  it("seeds transaction filters from the URL hash on mount", async () => {
    window.location.hash = "#/transactions?channel=wire&country=IR";
    renderTransactions();
    await rtl.findByText("TX-2001");

    expect(rtl.getByText("Channel: Wire")).toBeInTheDocument();
    expect(rtl.getByText("Country: IR")).toBeInTheDocument();
    await waitFor(() =>
      expect(api.listTransactions).toHaveBeenCalledWith(
        expect.objectContaining({ channel: "wire", country: "IR" }),
      ),
    );
  });

  it("links the drawer's related case to the cases page", async () => {
    renderTransactions();
    await userEvent.click(await rtl.findByText("TX-1001"));

    const drawer = await rtl.findByRole("dialog", { name: "TX-1001" });
    await userEvent.click(within(drawer).getByRole("button", { name: /CASE case1/ }));

    expect(window.location.hash).toBe("#/cases");
    expect(peekJump("cases")?.id).toBe("case1");
  });
});
