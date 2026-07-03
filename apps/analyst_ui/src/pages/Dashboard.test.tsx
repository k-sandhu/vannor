import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const navigate = vi.fn();
vi.mock("../router", () => ({
  useRouter: () => ({ route: "dashboard", navigate }),
  useRouterOptional: () => ({ route: "dashboard", navigate }),
}));

const auth = vi.hoisted(() => ({ roles: ["analyst_l1", "manager_l2"] as string[] }));
vi.mock("../auth", () => ({ roles: () => auth.roles }));

const now = new Date("2026-06-11T12:00:00Z").getTime();
const analytics = {
  screens: 12,
  totalCandidates: 7,
  openCases: 1,
  highRisk: 4,
  riskDistribution: { high: 4, medium: 3, low: 5 },
  casesByStatus: { open: 1, in_review: 1, escalated: 1, confirmed: 2 },
  activity: [{ date: "2026-06-10", count: 4 }],
  openAlerts: 3,
  alertsByTypology: { sanctions: 2, structuring: 1 },
  customersTotal: 9,
  customerRisk: { high: 2, medium: 3, low: 4, unscored: 0 },
};

const cases = [
  {
    id: "case-old",
    ref: "CASE-0007",
    createdTs: now - 100 * 3_600_000,
    updatedTs: now - 100 * 3_600_000,
    subjectName: "Old Escalated",
    subjectQuery: { name: "Old Escalated" },
    entityId: "e1",
    entityCaption: "Old Escalated",
    entitySchema: "Person",
    score: 0.91,
    risk: "high",
    datasets: ["all"],
    topics: ["sanction"],
    status: "escalated",
    assignee: "analyst1",
    openedBy: "analyst1",
    notes: [],
    events: [],
  },
  {
    id: "case-fresh",
    ref: "CASE-0008",
    createdTs: now,
    updatedTs: now,
    subjectName: "Fresh Open",
    subjectQuery: { name: "Fresh Open" },
    entityId: "e2",
    entityCaption: "Fresh Open",
    entitySchema: "Person",
    score: 0.71,
    risk: "medium",
    datasets: ["all"],
    topics: [],
    status: "open",
    assignee: "analyst1",
    openedBy: "analyst1",
    notes: [],
    events: [],
  },
];

const store = vi.hoisted(() => ({ refresh: vi.fn(), lastLoaded: null as number | null }));
vi.mock("../store", () => ({
  useStore: () => ({
    analytics,
    history: [
      {
        id: "h1",
        ts: now,
        source: "adhoc",
        query: { name: "Recent Screen" },
        total: 1,
        topScore: 0.92,
        topRisk: "high",
        hits: [],
      },
    ],
    cases,
    loading: false,
    error: null,
    lastLoaded: store.lastLoaded,
    refresh: store.refresh,
  }),
}));

const listAlerts = vi.fn();
const listCustomers = vi.fn();
vi.mock("../api", () => ({
  listAlerts: (...a: unknown[]) => listAlerts(...a),
  listCustomers: (...a: unknown[]) => listCustomers(...a),
}));

import "../i18n";
import { peekJump } from "../lib/jump";
import { Dashboard } from "./Dashboard";

describe("Dashboard wayfinding", () => {
  beforeEach(() => {
    auth.roles = ["analyst_l1", "manager_l2"];
    navigate.mockReset();
    store.refresh.mockReset();
    store.lastLoaded = now - 2 * 60_000; // loaded 2 minutes ago
    listAlerts.mockReset();
    listCustomers.mockReset();
    listAlerts.mockResolvedValue([
      {
        id: "alert-critical",
        ref: "ALRT-0001",
        createdTs: now,
        updatedTs: now,
        source: "monitoring",
        typology: "structuring",
        severity: "critical",
        score: 0.99,
        customerId: null,
        subjectName: "Critical Alert",
        entityId: null,
        detail: {},
        status: "new",
        caseId: null,
        assignee: "",
        resolvedBy: null,
        resolvedTs: null,
        resolution: null,
      },
    ]);
    listCustomers.mockResolvedValue([
      {
        id: "cust-pending",
        ref: "CUST-0001",
        createdTs: now,
        updatedTs: now,
        name: "Pending Customer",
        schema: "Person",
        nationality: null,
        branch: "Main",
        birthDate: null,
        idNumber: null,
        passportNumber: null,
        registrationNumber: null,
        address: null,
        risk: "high",
        riskScore: 0.9,
        status: "pending",
        screeningRunId: null,
        screenedTs: null,
        createdBy: "analyst1",
        openAlerts: 1,
        events: [],
      },
    ]);
    vi.setSystemTime(now);
  });

  it("drills KPI and roll-up counts into filtered backing lists", async () => {
    const user = userEvent.setup();
    const { container } = render(<Dashboard />);

    // Scope to the top KPI strip: "Open cases" / "High-risk hits" now also
    // appear in the live bottom recap (#158), so an unscoped role query would
    // match more than one button.
    const kpis = container.querySelector(".kpis") as HTMLElement;

    await user.click(within(kpis).getByRole("button", { name: /Total candidates/i }));
    expect(navigate).toHaveBeenCalledWith("history", { outcome: "hits" });

    const openCasesKpi = within(kpis).getByRole("button", { name: /Open cases/i });
    expect(within(openCasesKpi).getByText("3")).toBeInTheDocument();
    await user.click(openCasesKpi);
    expect(navigate).toHaveBeenCalledWith("cases", { status: "active" });

    const customerRiskCard = screen.getByText("Customer risk mix").closest(".card") as HTMLElement;
    await user.click(within(customerRiskCard).getByRole("button", { name: /^High\b/i }));
    expect(navigate).toHaveBeenCalledWith("customers", { risk: "high" });

    const typologyCard = screen.getByText("Open alerts by typology").closest(".card") as HTMLElement;
    await user.click(within(typologyCard).getByRole("button", { name: /Sanctions hit\s+2/i }));
    expect(navigate).toHaveBeenCalledWith("alerts", { status: "open", typology: "sanctions" });
  });

  it("drills the risk-distribution donut into filtered history (BF-11 / #138)", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);

    // The donut segments were previously inert; each now drills like the
    // Analytics donut. Click the High legend entry → high-risk hits in History.
    const riskCard = screen.getByText("Risk distribution").closest(".card") as HTMLElement;
    await user.click(within(riskCard).getByRole("button", { name: /^High/ }));
    expect(navigate).toHaveBeenCalledWith("history", { outcome: "hits", risk: "high" });
  });

  it("makes the bottom summary figures navigate like their KPI cards (#158)", async () => {
    const user = userEvent.setup();
    const { container } = render(<Dashboard />);

    // The summary recap is a blue callout that restates Screens / Open cases /
    // High-risk. Pre-#158 these were dead bold text; they must now drill into
    // the SAME filtered lists their top KPI cards open.
    const summary = container.querySelector(".note.blue") as HTMLElement;
    expect(summary).toBeTruthy();

    const buttons = within(summary).getAllByRole("button");
    expect(buttons).toHaveLength(3);

    // Screens (12) -> all screening history
    const screensBtn = within(summary).getByRole("button", { name: /Screens run\b.*\b12\b/i });
    await user.click(screensBtn);
    expect(navigate).toHaveBeenLastCalledWith("history", { source: "all" });

    // Open cases (active count = 3) -> active cases list
    const openCasesBtn = within(summary).getByRole("button", { name: /Open cases\b.*\b3\b/i });
    await user.click(openCasesBtn);
    expect(navigate).toHaveBeenLastCalledWith("cases", { status: "active" });

    // High-risk hits (4) -> history filtered to high-risk hits
    const highRiskBtn = within(summary).getByRole("button", { name: /High-risk hits\b.*\b4\b/i });
    await user.click(highRiskBtn);
    expect(navigate).toHaveBeenLastCalledWith("history", { outcome: "hits", risk: "high" });
  });

  it("shows a data-freshness stamp and refreshes the store on demand", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);

    // Subtle "Updated …" freshness signal from the store's lastLoaded.
    expect(screen.getByText(/Updated 2m ago/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(store.refresh).toHaveBeenCalled();
  });

  it("shows operational queues and deep-links each row", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);

    expect(await screen.findByText("Critical alerts")).toBeInTheDocument();
    expect(screen.getByText("Overdue cases")).toBeInTheDocument();
    expect(screen.getByText("Pending approvals")).toBeInTheDocument();

    const criticalCard = screen.getByText("Critical alerts").closest(".card") as HTMLElement;
    const overdueCard = screen.getByText("Overdue cases").closest(".card") as HTMLElement;
    const approvalsCard = screen.getByText("Pending approvals").closest(".card") as HTMLElement;

    await user.click(within(criticalCard).getByRole("button", { name: /ALRT-0001/i }));
    expect(peekJump("alerts")?.id).toBe("alert-critical");
    expect(navigate).toHaveBeenCalledWith("alerts");

    await user.click(within(overdueCard).getByRole("button", { name: /CASE-0007/i }));
    expect(peekJump("cases")?.id).toBe("case-old");
    expect(navigate).toHaveBeenCalledWith("cases");

    await user.click(within(approvalsCard).getByRole("button", { name: /CUST-0001/i }));
    expect(peekJump("customers")?.id).toBe("cust-pending");
    expect(navigate).toHaveBeenCalledWith("customers");

    await waitFor(() => expect(listAlerts).toHaveBeenCalledWith({ status: "open", severity: "critical" }));
    expect(listCustomers).toHaveBeenCalledWith({ status: "pending" });
  });

  it("hides the pending-approvals queue (and skips its fetch) for non-managers", async () => {
    auth.roles = ["analyst_l1"];
    render(<Dashboard />);

    // The other queues stay — only the maker-checker approvals queue is gated.
    expect(await screen.findByText("Critical alerts")).toBeInTheDocument();
    expect(screen.getByText("Overdue cases")).toBeInTheDocument();
    expect(screen.queryByText("Pending approvals")).not.toBeInTheDocument();

    await waitFor(() => expect(listAlerts).toHaveBeenCalled());
    expect(listCustomers).not.toHaveBeenCalled();
  });
});
