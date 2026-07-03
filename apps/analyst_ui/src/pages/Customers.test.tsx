import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Customer profile hub (issue #104): one destination aggregating the
// customer's transactions, alerts, cases, screening timeline and audit.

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
const overrideCustomerRiskRating = vi.fn();
const listAlerts = vi.fn();
const listCases = vi.fn();
const listTransactions = vi.fn();
const listDocuments = vi.fn();
const listCustomerCtr = vi.fn();
vi.mock("../api", () => ({
  listCustomers: (...a: unknown[]) => listCustomers(...a),
  getCustomer: (...a: unknown[]) => getCustomer(...a),
  onboardCustomer: (...a: unknown[]) => onboardCustomer(...a),
  decideCustomer: (...a: unknown[]) => decideCustomer(...a),
  overrideCustomerRiskRating: (...a: unknown[]) => overrideCustomerRiskRating(...a),
  listAlerts: (...a: unknown[]) => listAlerts(...a),
  listCases: (...a: unknown[]) => listCases(...a),
  listTransactions: (...a: unknown[]) => listTransactions(...a),
  listDocuments: (...a: unknown[]) => listDocuments(...a),
  listCustomerCtr: (...a: unknown[]) => listCustomerCtr(...a),
}));

import i18n from "../i18n";
import { ToastProvider } from "../components/Toast";
import { peekJump } from "../lib/jump";
import { RouterProvider } from "../router";
import { Customers } from "./Customers";

const CUSTOMER = {
  id: "c1",
  ref: "CUST-000001",
  createdTs: Date.now(),
  updatedTs: Date.now(),
  name: "Maria Garcia",
  schema: "Person",
  nationality: "es",
  branch: "Capital Central",
  birthDate: "1980",
  idNumber: "ID-12345",
  passportNumber: null,
  registrationNumber: null,
  address: null,
  risk: "medium" as const,
  riskScore: 55,
  riskFactors: [
    {
      key: "geography",
      label: "High-risk geography",
      weight: 35,
      contribution: 35,
      detail: "Nationality/country 'ES' is on the high-risk jurisdiction list",
    },
    {
      key: "occupation",
      label: "High-risk occupation/activity",
      weight: 20,
      contribution: 20,
      detail: "'Currency exchange' matches high-risk activity 'exchange'",
    },
    {
      key: "screening_match",
      label: "Screening match",
      weight: 15,
      contribution: 0,
      detail: "below the confidence floor",
    },
  ],
  riskOverrideBand: null,
  riskOverrideBy: null,
  riskOverrideTs: null,
  riskOverrideRationale: null,
  status: "pending" as const,
  screeningRunId: "r1",
  screenedTs: Date.now(),
  createdBy: "analyst1",
  openAlerts: 1,
  events: [
    { ts: Date.now() - 2000, actor: "analyst1", type: "created", toStatus: "pending" },
    { ts: Date.now() - 1000, actor: "system", type: "screened", text: "1 hit at 70%" },
  ],
};

const TXN = {
  id: "t1",
  ref: "TX-1001",
  customerId: "c1",
  ts: Date.now(),
  amount: 9000,
  currency: "USD",
  direction: "credit",
  channel: "cash",
  counterpartyName: "Acme Exchange",
  counterpartyCountry: "ae",
  description: null,
  ingestBatchId: null,
  ingestedTs: Date.now(),
};

const ALERT = {
  id: "a1",
  ref: "ALRT-0001",
  createdTs: Date.now(),
  updatedTs: Date.now(),
  source: "monitoring" as const,
  typology: "structuring",
  severity: "high" as const,
  score: 0.8,
  customerId: "c1",
  subjectName: "Maria Garcia",
  entityId: null,
  detail: { txnRefs: ["TX-1001"] },
  status: "new" as const,
  caseId: null,
  assignee: "",
  resolvedBy: null,
  resolvedTs: null,
  resolution: null,
};

const CASE = {
  id: "case1",
  ref: "CASE-0007",
  createdTs: Date.now(),
  updatedTs: Date.now(),
  subjectName: "Maria Garcia",
  subjectQuery: { name: "Maria Garcia" },
  screeningRunId: "r1",
  entityId: "Q1",
  entityCaption: "Maria Garcia",
  entitySchema: "Person",
  score: 0.7,
  risk: "medium",
  datasets: ["default"],
  topics: [],
  status: "open",
  assignee: "analyst1",
  openedBy: "analyst1",
  notes: [],
  events: [],
  allowedTargets: ["in_review"],
};

// A KYC document of a given type, attached to the customer (ADR 0014 shape).
function doc(docType: string, id = docType) {
  return {
    id,
    ownerType: "customer",
    ownerId: "c1",
    docType,
    filename: `${docType}.pdf`,
    contentType: "application/pdf",
    sizeBytes: 1234,
    uploadedBy: "analyst1",
    uploadedTs: Date.now(),
  };
}

// All three required KYC docs present → activation-ready.
const ALL_DOCS = [doc("passport"), doc("id"), doc("proof_of_address")];

function renderPage() {
  return render(
    <ToastProvider>
      <RouterProvider>
        <Customers />
      </RouterProvider>
    </ToastProvider>,
  );
}

async function openProfile() {
  renderPage();
  await userEvent.click(await screen.findByText("Maria Garcia"));
  await waitFor(() => expect(getCustomer).toHaveBeenCalledWith("c1"));
}

beforeEach(async () => {
  window.location.hash = "";
  sessionStorage.clear();
  currentRoles = ["analyst_l1"];
  vi.clearAllMocks();
  await i18n.changeLanguage("en");
  listCustomers.mockResolvedValue([CUSTOMER]);
  getCustomer.mockResolvedValue(CUSTOMER);
  listTransactions.mockResolvedValue([TXN]);
  listAlerts.mockResolvedValue([ALERT]);
  listCases.mockResolvedValue([CASE]);
  listDocuments.mockResolvedValue(ALL_DOCS);
  listCustomerCtr.mockResolvedValue([]);
});

describe("Customer profile hub", () => {
  it("opens a full-width profile with summary header and copyable identifiers", async () => {
    await openProfile();
    // Identifier chips (ref + national id) are copy buttons.
    expect(await screen.findByRole("button", { name: /CUST-000001/ })).toHaveAttribute(
      "title",
      "Click to copy",
    );
    expect(screen.getByRole("button", { name: /ID-12345/ })).toBeInTheDocument();
    // Screening linkage survives the redesign.
    expect(screen.getByRole("button", { name: /View screening results/ })).toBeInTheDocument();
    // The list is replaced, not duplicated — back returns to it.
    await userEvent.click(screen.getByRole("button", { name: "All customers" }));
    expect(await screen.findByText("CUST-000001")).toBeInTheDocument();
  });

  it("loads the transactions section with a totals row and deep link", async () => {
    await openProfile();
    expect(listTransactions).toHaveBeenCalledWith("c1");
    expect(await screen.findByText("TX-1001")).toBeInTheDocument();
    expect(screen.getByText(/1 transactions/)).toBeInTheDocument();
    expect(screen.getByText(/USD Credit 9,000/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Open in Transactions/ }));
    expect(window.location.hash).toBe("#/transactions");
    expect(peekJump("transactionsCustomer")?.id).toBe("c1");
  });

  it("opens a profile transaction row through the transaction jump", async () => {
    await openProfile();
    await userEvent.click(await screen.findByText("TX-1001"));
    expect(window.location.hash).toBe("#/transactions");
    const jump = peekJump("transactions");
    expect(jump?.id).toBe("t1");
    expect(jump?.label).toBe("TX-1001");
  });

  it("links the profile open-alert count to the customer alert inbox", async () => {
    await openProfile();
    await userEvent.click(await screen.findByRole("button", { name: "1 Open alerts" }));
    expect(window.location.hash).toBe("#/alerts");
    const jump = peekJump("alertsCustomer");
    expect(jump?.id).toBe("c1");
    expect(jump?.label).toBe("Maria Garcia");
  });

  it("loads the alerts section severity-sorted with a deep link to the inbox", async () => {
    listAlerts.mockResolvedValue([
      { ...ALERT, id: "a2", ref: "ALRT-0002", severity: "low" as const },
      ALERT, // high
    ]);
    await openProfile();
    expect(listAlerts).toHaveBeenCalledWith({ customerId: "c1", status: "all" });
    await userEvent.click(await screen.findByRole("tab", { name: /Alerts \(2\)/ }));
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("ALRT-0001"); // high first
    expect(rows[1]).toHaveTextContent("ALRT-0002");
    await userEvent.click(screen.getByRole("button", { name: /Open in Alerts/ }));
    expect(window.location.hash).toBe("#/alerts");
    expect(peekJump("alertsCustomer")?.id).toBe("c1");
  });

  it("loads the cases section from the customer-filtered endpoint", async () => {
    await openProfile();
    expect(listCases).toHaveBeenCalledWith({ customerId: "c1" });
    await userEvent.click(await screen.findByRole("tab", { name: /Cases \(1\)/ }));
    expect(await screen.findByText("CASE-0007")).toBeInTheDocument();
  });

  it("shows the screening timeline with the onboarding gate run", async () => {
    await openProfile();
    await userEvent.click(await screen.findByRole("tab", { name: /Screening \(1\)/ }));
    expect(await screen.findByText("Onboarding gate screen")).toBeInTheDocument();
    expect(screen.getByText("1 hit at 70%")).toBeInTheDocument();
  });

  it("keeps the audit trail section", async () => {
    await openProfile();
    await userEvent.click(await screen.findByRole("tab", { name: /Audit \(2\)/ }));
    expect(await screen.findByText("created")).toBeInTheDocument();
  });

  it("uses intentional empty copy, never a blank pane", async () => {
    listCases.mockResolvedValue([]);
    await openProfile();
    await userEvent.click(await screen.findByRole("tab", { name: /Cases \(0\)/ }));
    expect(await screen.findByText("No cases linked to this customer.")).toBeInTheDocument();
  });

  it("lets a manager reject a pending customer from the profile header", async () => {
    currentRoles = ["manager_l2", "analyst_l1"];
    decideCustomer.mockResolvedValue({ ...CUSTOMER, status: "rejected" });
    await openProfile();
    await userEvent.click(await screen.findByRole("button", { name: "Reject" }));
    await waitFor(() => expect(decideCustomer).toHaveBeenCalledWith("c1", "reject"));
  });

  // Issue #290 (R1) — the factor-based risk rating + its transparent rationale
  // surface on the profile header (band + factor score + "why" factors).
  it("renders the factor-based risk rating with its band, score and factors", async () => {
    await openProfile();
    // The rating block names itself and shows the computed band + factor score.
    expect(await screen.findByText("Risk rating")).toBeInTheDocument();
    expect(screen.getByText("Computed")).toBeInTheDocument();
    expect(screen.getByText(/Factor score 55\/100/)).toBeInTheDocument();
    // The "why" disclosure reveals the contributing factors (not the 0-contrib one).
    await userEvent.click(screen.getByRole("button", { name: /Why this rating/ }));
    expect(await screen.findByText("High-risk geography")).toBeInTheDocument();
    expect(screen.getByText("High-risk occupation/activity")).toBeInTheDocument();
    // The screening-match factor contributed 0 → it is not listed.
    expect(screen.queryByText("Screening match")).not.toBeInTheDocument();
  });

  it("hides the risk-rating override control from non-managers", async () => {
    currentRoles = ["analyst_l1"];
    await openProfile();
    expect(await screen.findByText("Risk rating")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Override rating" })).not.toBeInTheDocument();
  });

  it("lets a manager override the risk band with a rationale (maker-checker)", async () => {
    currentRoles = ["manager_l2", "analyst_l1"];
    overrideCustomerRiskRating.mockResolvedValue({
      ...CUSTOMER,
      risk: "high",
      riskOverrideBand: "high",
      riskOverrideBy: "manager1",
      riskOverrideRationale: "EDD findings warrant high",
    });
    await openProfile();
    await userEvent.click(await screen.findByRole("button", { name: "Override rating" }));
    // The override form requires a rationale.
    await userEvent.type(
      await screen.findByPlaceholderText(/Why is this override warranted/),
      "EDD findings warrant high",
    );
    // Pick the High band, then apply.
    await userEvent.click(within(screen.getByRole("group")).getByRole("button", { name: "High" }));
    await userEvent.click(screen.getByRole("button", { name: "Apply override" }));
    await waitFor(() =>
      expect(overrideCustomerRiskRating).toHaveBeenCalledWith("c1", "high", "EDD findings warrant high"),
    );
    // The override metadata now shows on the header.
    expect(await screen.findByText(/Overridden by manager1/)).toBeInTheDocument();
  });

  // Issue #268 — suitability/readiness header. With all KYC docs present,
  // current screening and no open critical alert, the customer reads Ready and
  // the checklist shows every required item as satisfied.
  it("renders a Ready suitability header when KYC is complete and screening is current", async () => {
    await openProfile();
    await waitFor(() => expect(listDocuments).toHaveBeenCalledWith("customers", "c1"));
    // The verdict badge resolves to Ready (green pill from the W0 primitive).
    expect(await screen.findByText("Ready")).toBeInTheDocument();
    // The checklist surfaces each required KYC row plus screening currency.
    expect(screen.getByText("Proof of address")).toBeInTheDocument();
    expect(screen.getByText("Screening current")).toBeInTheDocument();
    // Nothing blocks: no decision-blocker note above Activate/Reject.
    expect(screen.queryByText(/^Blocked:/)).not.toBeInTheDocument();
  });

  // Issue #268 — a missing required document blocks the suitability verdict and
  // surfaces a decision-blocker line naming exactly what's missing.
  it("blocks suitability and names the missing document when proof of address is absent", async () => {
    currentRoles = ["manager_l2", "analyst_l1"];
    listDocuments.mockResolvedValue([doc("passport"), doc("id")]); // no proof_of_address
    await openProfile();
    await waitFor(() => expect(listDocuments).toHaveBeenCalledWith("customers", "c1"));
    // Verdict flips to Blocked.
    expect(await screen.findByText("Blocked")).toBeInTheDocument();
    // The decision-blocker line above the (manager) controls names the gap.
    const blocker = await screen.findByText(/^Blocked:/);
    expect(blocker).toHaveTextContent("Proof of address");
    // Guidance only — the manager Activate control is still present and usable.
    expect(screen.getByRole("button", { name: "Activate" })).toBeInTheDocument();
  });

  // Issue #110 — the customer row is keyboard-operable (opens the profile).
  it("opens the profile from the keyboard (focusable row, Enter activates)", async () => {
    const user = userEvent.setup();
    renderPage();
    const row = (await screen.findByText("Maria Garcia")).closest("tr")!;
    expect(row).toHaveAttribute("tabindex", "0");
    row.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(getCustomer).toHaveBeenCalledWith("c1"));
  });

  // Issue #101 — high-risk customers carry the urgency accent; the ref is a
  // quiet secondary chip.
  it("accents high-risk customer rows and keeps the ref a quiet secondary chip", async () => {
    listCustomers.mockResolvedValue([
      { ...CUSTOMER, risk: "high" as const },
      { ...CUSTOMER, id: "c2", ref: "CUST-000002", name: "Low Risk Co", risk: "low" as const },
    ]);
    renderPage();
    const high = (await screen.findByText("Maria Garcia")).closest("tr")!;
    const low = screen.getByText("Low Risk Co").closest("tr")!;
    expect(high).toHaveClass("row-urgent-high");
    expect(low).not.toHaveClass("row-urgent-high");
    expect(screen.getByText("CUST-000001")).toHaveClass("miniid");
  });

  // Issue #101 — the open-alerts count is a NAVIGATION affordance, not a state
  // pill masquerading as a button. It carries the `.chip-nav` class, an explicit
  // aria-label, and still jumps to the customer's pre-filtered alert inbox.
  it("renders the open-alerts count as a navigation chip that jumps to the inbox", async () => {
    listCustomers.mockResolvedValue([{ ...CUSTOMER, openAlerts: 3 }]);
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Maria Garcia");

    const chip = screen.getByRole("button", { name: /View .*open alerts|open alerts/i });
    expect(chip).toHaveClass("chip-nav");
    // Still a count, and still on the red severity tint.
    expect(chip).toHaveTextContent("3");
    expect(chip).toHaveClass("red");

    await user.click(chip);
    expect(window.location.hash).toBe("#/alerts");
    expect(peekJump("alertsCustomer")?.id).toBe("c1");
  });

  it("shows a plain non-interactive zero when a customer has no open alerts", async () => {
    listCustomers.mockResolvedValue([{ ...CUSTOMER, openAlerts: 0 }]);
    renderPage();
    await screen.findByText("Maria Garcia");
    // Zero is quiet text, never a button.
    const zero = screen.getByText("0");
    expect(zero.tagName).not.toBe("BUTTON");
  });

  it("groups customers by branch with worst risk and open-alert rollups (#100)", async () => {
    listCustomers.mockResolvedValue([
      { ...CUSTOMER, openAlerts: 2 },
      {
        ...CUSTOMER,
        id: "c2",
        ref: "CUST-000002",
        name: "Harbor Trading",
        branch: "Harbor South",
        risk: "high" as const,
        openAlerts: 0,
      },
    ]);
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Maria Garcia");

    const groupControl = screen.getByRole("group", { name: "Group by" });
    await user.click(within(groupControl).getByRole("button", { name: "Branch" }));

    const capital = screen.getByRole("button", { name: /Branch · Capital Central/ });
    expect(capital).toHaveTextContent("1 row");
    expect(capital).toHaveTextContent("Medium");
    expect(capital).toHaveTextContent("2 open alerts");

    await user.click(capital);
    expect(capital).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Maria Garcia")).not.toBeInTheDocument();
    expect(screen.getByText("Harbor Trading")).toBeInTheDocument();
  });
});

describe("Customers bulk selection (issue #102)", () => {
  it("exports the selected customers to CSV via lib/csv", async () => {
    listCustomers.mockResolvedValue([
      CUSTOMER,
      { ...CUSTOMER, id: "c2", ref: "CUST-000002", name: "Harbor Trading" },
    ]);
    // Capture the generated blob so we can assert the CSV content.
    const blobs: Blob[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((b: Blob) => {
      blobs.push(b);
      return "blob:mock";
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    try {
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("Maria Garcia");

      // Select both rows and export.
      await user.click(screen.getByRole("checkbox", { name: "Select all rows" }));
      const bar = screen.getByRole("region", { name: /Bulk actions/ });
      await user.click(within(bar).getByRole("button", { name: "Export CSV" }));

      // A CSV download fired with both selected refs + a header row.
      expect(clickSpy).toHaveBeenCalled();
      expect(blobs).toHaveLength(1);
      // jsdom's Blob has no .text(); read it via FileReader (which it supports).
      const text = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result));
        fr.onerror = () => reject(fr.error);
        fr.readAsText(blobs[0]);
      });
      expect(text).toContain("CUST-000001");
      expect(text).toContain("CUST-000002");
      // Header row carries the localised column labels (Ref, Customer, …).
      expect(text.split("\n")[0]).toContain("Ref");
      expect(text.split("\n")[0]).toContain("Customer");
      // Selection clears after the export.
      expect(screen.queryByText("2 selected")).not.toBeInTheDocument();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      clickSpy.mockRestore();
    }
  });
});
