import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Role is varied per test; the page reads it through the mocked auth module.
let currentRoles: string[] = ["analyst_l1"];
vi.mock("../auth", () => ({
  roles: () => currentRoles,
  authEnabled: false,
  username: () => "analyst1",
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const listCustomers = vi.fn();
const getCustomer = vi.fn();
const onboardCustomer = vi.fn();
const decideCustomer = vi.fn();
const listAlerts = vi.fn();
const escalateAlert = vi.fn();
const dismissAlert = vi.fn();
const listCases = vi.fn();
const listTransactions = vi.fn();
const listDocuments = vi.fn();
const listCustomerCtr = vi.fn();
vi.mock("../api", () => ({
  listCustomers: (...a: unknown[]) => listCustomers(...a),
  getCustomer: (...a: unknown[]) => getCustomer(...a),
  onboardCustomer: (...a: unknown[]) => onboardCustomer(...a),
  decideCustomer: (...a: unknown[]) => decideCustomer(...a),
  listAlerts: (...a: unknown[]) => listAlerts(...a),
  escalateAlert: (...a: unknown[]) => escalateAlert(...a),
  dismissAlert: (...a: unknown[]) => dismissAlert(...a),
  listCases: (...a: unknown[]) => listCases(...a),
  listTransactions: (...a: unknown[]) => listTransactions(...a),
  listDocuments: (...a: unknown[]) => listDocuments(...a),
  listCustomerCtr: (...a: unknown[]) => listCustomerCtr(...a),
}));

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { peekJump } from "../lib/jump";
import { RouterProvider } from "../router";
import { Alerts } from "./Alerts";
import { Customers } from "./Customers";

const PENDING_CUSTOMER = {
  id: "c1",
  ref: "CUST-000001",
  createdTs: Date.now(),
  updatedTs: Date.now(),
  name: "Vladimir Putin",
  schema: "Person",
  nationality: "us",
  branch: "Capital Central",
  birthDate: "1952",
  risk: "high" as const,
  riskScore: 0.95,
  status: "pending" as const,
  screeningRunId: "r1",
  screenedTs: Date.now(),
  createdBy: "analyst1",
  openAlerts: 1,
  events: [{ ts: Date.now(), actor: "analyst1", type: "created", toStatus: "pending" }],
};

const ALERT = {
  id: "a1",
  ref: "ALRT-0001",
  createdTs: Date.now(),
  updatedTs: Date.now(),
  source: "onboarding" as const,
  typology: "sanctions",
  severity: "critical" as const,
  score: 0.95,
  customerId: "c1",
  subjectName: "Vladimir Putin",
  entityId: "Q7747",
  detail: { rule: "Onboarding screening hit" },
  status: "new" as const,
  caseId: null,
  assignee: "",
  resolvedBy: null,
  resolvedTs: null,
  resolution: null,
};

function renderPage(node: React.ReactElement) {
  return render(
    <ToastProvider>
      <RouterProvider>{node}</RouterProvider>
    </ToastProvider>,
  );
}

beforeEach(() => {
  window.location.hash = "";
  currentRoles = ["analyst_l1"];
  vi.clearAllMocks();
  listCustomers.mockResolvedValue([PENDING_CUSTOMER]);
  getCustomer.mockResolvedValue(PENDING_CUSTOMER);
  listAlerts.mockResolvedValue([ALERT]);
  listCases.mockResolvedValue([
    {
      id: "case1",
      ref: "CASE-0001",
      createdTs: Date.now(),
      updatedTs: Date.now(),
      subjectName: "Vladimir Putin",
      subjectQuery: { name: "Vladimir Putin" },
      screeningRunId: "r1",
      entityId: "Q7747",
      entityCaption: "Vladimir Putin",
      entitySchema: "Person",
      score: 0.95,
      risk: "high",
      datasets: ["default"],
      topics: ["sanction"],
      status: "open",
      assignee: "analyst1",
      openedBy: "analyst1",
      notes: [],
      events: [],
      allowedTargets: ["in_review"],
    },
  ]);
  listTransactions.mockResolvedValue([]);
  listDocuments.mockResolvedValue([]);
  listCustomerCtr.mockResolvedValue([]);
});

describe("Customers screen", () => {
  it("lists customers with ref and pending status", async () => {
    renderPage(<Customers />);
    expect(await screen.findByText("Vladimir Putin")).toBeInTheDocument();
    expect(screen.getByText("CUST-000001")).toBeInTheDocument();
    expect(screen.getAllByText("Pending review").length).toBeGreaterThan(0);
  });

  it("hides activate/reject from a non-manager and shows the gate note", async () => {
    renderPage(<Customers />);
    await userEvent.click(await screen.findByText("Vladimir Putin"));
    await waitFor(() => expect(getCustomer).toHaveBeenCalledWith("c1"));
    expect(screen.queryByRole("button", { name: "Activate" })).not.toBeInTheDocument();
    expect(screen.getByText(/requires a manager/i)).toBeInTheDocument();
  });

  it("lets a manager activate a pending customer", async () => {
    currentRoles = ["manager_l2", "analyst_l1"];
    decideCustomer.mockResolvedValue({ ...PENDING_CUSTOMER, status: "active" });
    renderPage(<Customers />);
    await userEvent.click(await screen.findByText("Vladimir Putin"));
    const activate = await screen.findByRole("button", { name: "Activate" });
    await userEvent.click(activate);
    await waitFor(() => expect(decideCustomer).toHaveBeenCalledWith("c1", "activate"));
  });

  it("links the screening run behind the gate decision", async () => {
    renderPage(<Customers />);
    await userEvent.click(await screen.findByText("Vladimir Putin"));
    // screeningRunId "r1" → jump-link into History, expanded on that run.
    expect(await screen.findByRole("button", { name: /View screening results/ })).toBeInTheDocument();
  });

  it("makes the open-alerts count a shortcut to the filtered inbox", async () => {
    renderPage(<Customers />);
    await screen.findByText("Vladimir Putin");
    // openAlerts: 1 → a navigation chip (not a state pill) in the list row,
    // labelled with its destination (issue #101).
    const chip = screen.getByRole("button", { name: "View 1 open alerts" });
    expect(chip).toHaveClass("chip-nav");
    expect(chip).toHaveTextContent("1");
  });

  it("makes the profile Cases section a shortcut to customer-filtered cases", async () => {
    renderPage(<Customers />);
    await userEvent.click(await screen.findByText("Vladimir Putin"));
    // The profile hub loads the customer's cases…
    await userEvent.click(await screen.findByRole("tab", { name: /Cases \(1\)/ }));
    expect(await screen.findByText("CASE-0001")).toBeInTheDocument();
    // …and deep-links to the Cases page pre-filtered to this customer.
    await userEvent.click(screen.getByRole("button", { name: /Open in Cases/ }));

    expect(window.location.hash).toBe("#/cases");
    expect(peekJump("casesCustomer")?.id).toBe("c1");
    expect(listCases).toHaveBeenCalledWith({ customerId: "c1" });
  });

  it("captures bank identifiers on the onboarding form (person vs company)", async () => {
    renderPage(<Customers />);
    await userEvent.click(await screen.findByRole("button", { name: /Onboard customer/ }));
    // Person defaults: national id + passport.
    expect(await screen.findByText(/National ID number/)).toBeInTheDocument();
    expect(screen.getByText(/Passport number/)).toBeInTheDocument();
    // Switch to Company → registration number replaces them.
    const drawer = screen.getByRole("dialog");
    await userEvent.click(within(drawer).getByRole("button", { name: "Company" }));
    expect(screen.getByText(/Registration number/)).toBeInTheDocument();
    expect(screen.queryByText(/National ID number/)).not.toBeInTheDocument();
  });
});

describe("Alert inbox", () => {
  it("lists alerts and gates dismiss behind a manager role", async () => {
    renderPage(<Alerts />);
    // #109 auto-selects the first alert (its ref now also shows in the detail
    // header), so click the row ref specifically.
    await userEvent.click(within(await screen.findByRole("table")).getByText("ALRT-0001"));
    // Analyst: can escalate, but dismiss is gated.
    expect(screen.getByRole("button", { name: /Escalate to case/ })).toBeInTheDocument();
    expect(screen.getByText(/Dismissing an alert requires a manager/i)).toBeInTheDocument();
  });

  it("links the alert subject to its customer record", async () => {
    renderPage(<Alerts />);
    await userEvent.click(within(await screen.findByRole("table")).getByText("ALRT-0001"));
    // customerId "c1" → the detail subject is a click-through, not plain text.
    // Scope by title: the breadcrumb lineage (#215) also renders a customer crumb
    // with the same name, so an unscoped button-name query would be ambiguous.
    const subjectLink = screen.getByTitle("View customer");
    expect(subjectLink).toHaveTextContent("Vladimir Putin");
  });

  it("escalates an alert to a case", async () => {
    escalateAlert.mockResolvedValue({ id: "case1", ref: "CASE-0001" });
    renderPage(<Alerts />);
    await userEvent.click(within(await screen.findByRole("table")).getByText("ALRT-0001"));
    await userEvent.click(screen.getByRole("button", { name: /Escalate to case/ }));
    await waitFor(() => expect(escalateAlert).toHaveBeenCalledWith("a1"));
  });

  it("narrows the queue with the subject quick-filter", async () => {
    listAlerts.mockResolvedValue([
      ALERT,
      { ...ALERT, id: "a2", ref: "ALRT-0002", subjectName: "Maria Garcia" },
    ]);
    renderPage(<Alerts />);
    expect(await screen.findByText("Maria Garcia")).toBeInTheDocument();
    await userEvent.type(screen.getByPlaceholderText("Filter by subject or ref…"), "putin");
    expect(screen.queryByText("Maria Garcia")).not.toBeInTheDocument();
    // Putin survives the filter — scope to the worklist (the auto-selected detail
    // header also names the subject, #109).
    expect(within(screen.getByRole("table")).getByText("Vladimir Putin")).toBeInTheDocument();
  });

  it("renders array rule context as pills, not a JSON blob", async () => {
    listAlerts.mockResolvedValue([
      { ...ALERT, detail: { datasets: ["us_ofac", "eu_fsf"], rule: "Screening hit" } },
    ]);
    renderPage(<Alerts />);
    await userEvent.click(within(await screen.findByRole("table")).getByText("Vladimir Putin"));
    // The `datasets` array renders as context-bearing ListBadges (#308): the
    // humanized list title, not the raw code or a JSON blob.
    expect(await screen.findByText("Us Ofac")).toBeInTheDocument();
    expect(screen.getByText("Eu Fsf")).toBeInTheDocument();
    expect(screen.queryByText(/\["us_ofac"/)).not.toBeInTheDocument();
  });

  it("sorts the queue by severity rank on header click", async () => {
    listAlerts.mockResolvedValue([
      { ...ALERT, id: "a3", ref: "ALRT-0003", severity: "low" as const },
      ALERT, // critical
    ]);
    renderPage(<Alerts />);
    // Wait on the row ref (the auto-selected detail header echoes a ref too).
    await within(await screen.findByRole("table")).findByText("ALRT-0003");
    const severityHeader = screen.getByRole("columnheader", { name: /Severity/ });
    await userEvent.click(within(severityHeader).getByRole("button", { name: /Severity/ }));
    const rows = screen.getAllByRole("row").slice(1); // drop the header row
    expect(rows[0]).toHaveTextContent("ALRT-0001"); // critical first
    expect(rows[1]).toHaveTextContent("ALRT-0003");
  });
});
