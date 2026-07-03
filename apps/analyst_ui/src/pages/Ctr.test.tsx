import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor, within } from "@testing-library/react";

// Mutable role set so a test can act as analyst or manager.
const h = vi.hoisted(() => ({ roles: ["manager_l2", "analyst_l1"] as string[] }));
vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "manager1",
  roles: () => h.roles,
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const api = vi.hoisted(() => ({
  listCtr: vi.fn(),
  listCustomers: vi.fn(),
  decideCtr: vi.fn(),
}));
vi.mock("../api", () => api);

const nav = vi.hoisted(() => ({ navigate: vi.fn(), route: "ctr" }));
vi.mock("../router", () => ({
  useRouter: () => nav,
  useRouterOptional: () => null,
}));

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { Ctr } from "./Ctr";
import type { CtrReport, CtrStatus } from "../types";

const DAY = 24 * 3600 * 1000;

function ctr(over: Partial<CtrReport> = {}): CtrReport {
  return {
    id: "ctr1",
    customerId: "cust1",
    businessDay: "2026-06-19",
    status: "draft",
    createdTs: Date.now(),
    updatedTs: Date.now(),
    amount: 11000,
    currency: "USD",
    txnRefs: ["C1", "C2"],
    filingDueTs: Date.now() + 5 * DAY,
    decision: null,
    decidedTs: null,
    filedRef: null,
    rationale: null,
    actor: null,
    ...over,
  };
}

function renderPage() {
  return render(
    <ToastProvider>
      <Ctr />
    </ToastProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  h.roles = ["manager_l2", "analyst_l1"];
  api.listCustomers.mockResolvedValue([
    { id: "cust1", ref: "CUST-000001", name: "Acme Trading Co" },
  ]);
});

describe("Ctr queue", () => {
  it("renders the CTR obligations queue with the deadline clock", async () => {
    api.listCtr.mockResolvedValue([ctr({ filingDueTs: Date.now() - 2 * DAY })]); // overdue
    renderPage();

    expect(await rtl.findByText("Acme Trading Co")).toBeInTheDocument();
    expect(rtl.getByText("2026-06-19")).toBeInTheDocument();
    // Aggregate amount + currency.
    expect(rtl.getByText(/11,000 USD/)).toBeInTheDocument();
    // Deadline clock shows the overdue SLA pill.
    expect(rtl.getByText(/Overdue by/)).toBeInTheDocument();
  });

  it("shows an empty state when there are no obligations", async () => {
    api.listCtr.mockResolvedValue([]);
    renderPage();
    expect(await rtl.findByText(/No CTR obligations in this view/)).toBeInTheDocument();
  });

  it("files a CTR with a regulator reference (manager decision flow)", async () => {
    api.listCtr.mockResolvedValue([ctr()]);
    api.decideCtr.mockResolvedValue(ctr({ status: "filed", decision: "file", filedRef: "FIU-CTR-1", actor: "manager1" }));
    renderPage();

    // Open the decision drawer.
    fireEvent.click(await rtl.findByText("Review"));
    const drawer = await rtl.findByRole("dialog");

    // Choose "File CTR", enter a reference, and submit.
    fireEvent.click(within(drawer).getByText("File CTR"));
    fireEvent.change(within(drawer).getByLabelText("Regulator reference"), {
      target: { value: "FIU-CTR-1" },
    });
    // The submit button (second "File CTR" — the action). Use the form action.
    const fileButtons = within(drawer).getAllByText("File CTR");
    fireEvent.click(fileButtons[fileButtons.length - 1]);

    await waitFor(() =>
      expect(api.decideCtr).toHaveBeenCalledWith("ctr1", {
        decision: "file",
        filedRef: "FIU-CTR-1",
      }),
    );
  });

  it("requires a rationale to exempt", async () => {
    api.listCtr.mockResolvedValue([ctr()]);
    renderPage();

    fireEvent.click(await rtl.findByText("Review"));
    const drawer = await rtl.findByRole("dialog");
    fireEvent.click(within(drawer).getByText("Exempt"));
    // Submit with no rationale → blocked client-side (decideCtr not called).
    const exemptButtons = within(drawer).getAllByText("Exempt");
    fireEvent.click(exemptButtons[exemptButtons.length - 1]);
    await waitFor(() => expect(rtl.getByText(/rationale is required/i)).toBeInTheDocument());
    expect(api.decideCtr).not.toHaveBeenCalled();
  });

  it("hides the decision controls from a non-manager", async () => {
    h.roles = ["analyst_l1"];
    api.listCtr.mockResolvedValue([ctr()]);
    renderPage();

    fireEvent.click(await rtl.findByText("Review"));
    const drawer = await rtl.findByRole("dialog");
    // The manager-only notice is shown; the file/exempt segmented control is not.
    expect(within(drawer).getByText(/requires a manager/i)).toBeInTheDocument();
    expect(within(drawer).queryByText("File CTR")).not.toBeInTheDocument();
  });

  it("filters by status", async () => {
    api.listCtr.mockResolvedValue([ctr()]);
    renderPage();
    await rtl.findByText("Acme Trading Co");

    // Switch to the "Filed" filter → the page re-queries with status=filed.
    fireEvent.click(rtl.getByText("Filed"));
    await waitFor(() =>
      expect(api.listCtr).toHaveBeenCalledWith({ status: "filed" }),
    );
  });
});
