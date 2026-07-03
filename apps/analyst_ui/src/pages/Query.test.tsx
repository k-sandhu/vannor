import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen as rtl, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: () => ["analyst_l1"],
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const api = vi.hoisted(() => ({
  runQuery: vi.fn(),
}));
vi.mock("../api", () => api);

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { RouterProvider } from "../router";
import { Query } from "./Query";

const ROW = {
  id: "t1",
  ref: "TX-9001",
  ts: 1_700_000_000_000,
  amount: 25000,
  currency: "USD",
  direction: "credit",
  channel: "cash",
  counterpartyName: "Shady Holdings",
  counterpartyCountry: "ir",
  description: "Wire",
  customerId: "cu1",
  customerRef: "CUST-000001",
  customerName: "Vlad Sanctioned",
  customerRisk: "high",
  customerNationality: "ru",
  customerStatus: "active",
};

function renderQuery() {
  return render(
    <RouterProvider>
      <ToastProvider>
        <Query />
      </ToastProvider>
    </RouterProvider>,
  );
}

describe("Query builder", () => {
  beforeEach(() => {
    window.location.hash = "";
    api.runQuery.mockReset();
    api.runQuery.mockResolvedValue({ rows: [ROW], total: 1, limit: 50, offset: 0 });
  });

  it("renders the predicate builder with both txn and customer sections", () => {
    renderQuery();
    expect(rtl.getByText("Query builder")).toBeInTheDocument();
    expect(rtl.getByText("Transaction")).toBeInTheDocument();
    expect(rtl.getByText("Customer")).toBeInTheDocument();
    // Not run yet — no results table.
    expect(rtl.queryByText("TX-9001")).not.toBeInTheDocument();
  });

  it("runs a cross-entity query and shows results with the joined customer summary", async () => {
    const user = userEvent.setup();
    renderQuery();

    // Pick a customer-risk predicate (the join's whole point) then run.
    await user.click(rtl.getByRole("button", { name: "High" }));
    await user.click(rtl.getByRole("button", { name: "Run query" }));

    await waitFor(() => expect(api.runQuery).toHaveBeenCalled());
    // The request carried the customer predicate.
    expect(api.runQuery).toHaveBeenCalledWith(
      expect.objectContaining({ customerRisk: ["high"], limit: 50, offset: 0 }),
    );

    // The result row shows the transaction + the JOINED customer fields.
    expect(await rtl.findByText("TX-9001")).toBeInTheDocument();
    expect(rtl.getByText("Vlad Sanctioned")).toBeInTheDocument();
    // The customer risk band (only available via the join) is rendered.
    const riskPills = rtl.getAllByText("High");
    expect(riskPills.length).toBeGreaterThan(0);
    // The true total ("1 of 1") is surfaced.
    expect(rtl.getByText(/1 of 1/)).toBeInTheDocument();
  });

  it("builds an amount predicate from the operator + value", async () => {
    const user = userEvent.setup();
    renderQuery();

    await user.click(rtl.getByRole("button", { name: "At least" }));
    const amountInput = rtl.getByLabelText("Amount");
    await user.type(amountInput, "10000");
    await user.click(rtl.getByRole("button", { name: "Run query" }));

    await waitFor(() =>
      expect(api.runQuery).toHaveBeenCalledWith(
        expect.objectContaining({ amountOp: "gte", amount: 10000 }),
      ),
    );
  });

  it("sends the PEP flag as its own predicate, distinct from the risk band", async () => {
    const user = userEvent.setup();
    renderQuery();

    // The PEP toggle is a customer-side screening flag, separate from risk band.
    await user.click(rtl.getByRole("button", { name: "PEP", pressed: false }));
    await user.click(rtl.getByRole("button", { name: "Run query" }));

    await waitFor(() => expect(api.runQuery).toHaveBeenCalled());
    const req = api.runQuery.mock.calls[0][0];
    expect(req).toMatchObject({ customerPep: true });
    // It must NOT collapse into the risk band — that is the bug the flag fixes.
    expect(req.customerRisk).toBeUndefined();
    // An active PEP filter chip appears.
    expect(rtl.getAllByText("PEP").length).toBeGreaterThan(0);
  });

  it("encodes the sanctions flag into the shareable URL hash", async () => {
    const user = userEvent.setup();
    renderQuery();

    await user.click(rtl.getByRole("button", { name: "Sanctions", pressed: false }));
    await user.click(rtl.getByRole("button", { name: "Run query" }));

    await waitFor(() =>
      expect(api.runQuery).toHaveBeenCalledWith(
        expect.objectContaining({ customerSanctions: true }),
      ),
    );
    expect(window.location.hash).toContain("sanctions=1");
  });

  it("auto-runs a shared PEP-flag link from the URL hash", async () => {
    window.location.hash = "#/query?pep=1";
    renderQuery();
    await waitFor(() =>
      expect(api.runQuery).toHaveBeenCalledWith(
        expect.objectContaining({ customerPep: true }),
      ),
    );
  });

  it("shows an empty state when the cut matches nothing", async () => {
    const user = userEvent.setup();
    api.runQuery.mockResolvedValue({ rows: [], total: 0, limit: 50, offset: 0 });
    renderQuery();

    await user.click(rtl.getByRole("button", { name: "Run query" }));
    expect(await rtl.findByText("No payments match this cut.")).toBeInTheDocument();
  });

  it("auto-runs when the URL hash already carries a predicate (shared link)", async () => {
    window.location.hash = "#/query?customerRisk=high&risk=high";
    renderQuery();
    await waitFor(() => expect(api.runQuery).toHaveBeenCalled());
    expect(await rtl.findByText("TX-9001")).toBeInTheDocument();
  });
});
