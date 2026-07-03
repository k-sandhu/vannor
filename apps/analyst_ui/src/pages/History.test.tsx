import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen as rtl, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const HIT = {
  id: "Q7747",
  caption: "Vladimir Putin",
  schema: "Person",
  score: 0.95,
  match: true,
  datasets: ["default"],
  topics: ["sanction"],
};

const HIT_2 = {
  ...HIT,
  id: "Q131761",
  caption: "Example Associate",
  score: 0.9,
};

const HISTORY = [
  {
    id: "h1",
    ts: 1700000000000,
    source: "adhoc",
    query: { name: "Vladimir Putin" },
    total: 2,
    topScore: 1,
    topRisk: "high",
    hits: [HIT],
  },
  {
    id: "h2",
    ts: 1700000100000,
    source: "onboarding", // recorded by the gateway, not run from this UI
    query: { name: "Sample Logistics" },
    total: 0,
    topScore: 0,
    topRisk: "low",
    hits: [],
  },
];

const CASE = {
  id: "case1",
  ref: "CASE-0001",
  createdTs: 1700000000000,
  updatedTs: 1700000000000,
  subjectName: "Vladimir Putin",
  subjectQuery: { name: "Vladimir Putin" },
  screeningRunId: "h1",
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
  allowedTargets: ["in_review", "escalated", "confirmed", "cleared"],
};

const CASE_2 = {
  ...CASE,
  id: "case2",
  ref: "CASE-0002",
  entityId: "Q131761",
  entityCaption: "Example Associate",
};

const CUSTOMER = {
  id: "cust1",
  ref: "CUST-000001",
  createdTs: 1700000000000,
  updatedTs: 1700000100000,
  name: "Sample Logistics",
  schema: "Company",
  nationality: null,
  branch: "Capital Central",
  birthDate: null,
  idNumber: null,
  passportNumber: null,
  registrationNumber: "CR-100",
  address: null,
  risk: "low",
  riskScore: 0,
  status: "active",
  screeningRunId: "h2",
  screenedTs: 1700000100000,
  createdBy: "analyst1",
  openAlerts: 0,
  events: [],
};

const api = vi.hoisted(() => ({
  listHistory: vi.fn(),
  listCases: vi.fn(),
  listCustomers: vi.fn(),
  createCase: vi.fn(),
  setCaseStatusApi: vi.fn(),
  addCaseNoteApi: vi.fn(),
  getAnalytics: vi.fn(async () => ({
    screens: 2,
    totalCandidates: 2,
    openCases: 0,
    highRisk: 1,
    riskDistribution: { high: 1, medium: 0, low: 1 },
    casesByStatus: {},
    activity: [],
  })),
}));

vi.mock("../api", () => api);

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { peekJump, setJump } from "../lib/jump";
import { StoreProvider } from "../store";
import { RouterProvider } from "../router";
import { History } from "./History";

function renderHistory() {
  return render(
    <StoreProvider>
      <RouterProvider>
        <ToastProvider>
          <History />
        </ToastProvider>
      </RouterProvider>
    </StoreProvider>,
  );
}

describe("History filters & source labels", () => {
  beforeEach(() => {
    window.location.hash = "";
    localStorage.clear();
    vi.clearAllMocks();
    api.listHistory.mockResolvedValue(HISTORY);
    api.listCases.mockResolvedValue([]);
    api.listCustomers.mockResolvedValue([]);
    api.createCase.mockResolvedValue(CASE);
  });

  it("translates gateway-recorded sources instead of leaking raw keys", async () => {
    renderHistory();
    expect((await rtl.findAllByText("Onboarding")).length).toBeGreaterThan(0);
    expect(rtl.queryByText("source_onboarding")).not.toBeInTheDocument();
  });

  it("labels persisted run risk as server-threshold derived (#131)", async () => {
    renderHistory();
    expect(await rtl.findByText(/Run risk uses gateway server thresholds/)).toBeInTheDocument();
    expect(rtl.getAllByText("Server thresholds").length).toBeGreaterThan(0);
  });

  it("filters runs down to those with hits", async () => {
    renderHistory();
    await rtl.findByText("Vladimir Putin");
    await userEvent.click(rtl.getByRole("button", { name: "With hits" }));
    expect(rtl.queryByText("Sample Logistics")).not.toBeInTheDocument();
    expect(rtl.getByText("Vladimir Putin")).toBeInTheDocument();
  });

  it("filters runs by subject text", async () => {
    renderHistory();
    await rtl.findByText("Vladimir Putin");
    await userEvent.type(rtl.getByPlaceholderText(/Filter by subject or ref/), "logistics");
    expect(rtl.queryByText("Vladimir Putin")).not.toBeInTheDocument();
    expect(rtl.getByText("Sample Logistics")).toBeInTheDocument();
  });

  it("reloads subject text searches through the history API", async () => {
    renderHistory();
    await rtl.findByText("Vladimir Putin");

    await userEvent.type(rtl.getByPlaceholderText(/Filter by subject or ref/), "logistics");

    await waitFor(() => {
      expect(api.listHistory).toHaveBeenCalledWith({ q: "logistics" });
    });
  });

  it("prefills the subject filter from a historySubject jump (#106)", async () => {
    setJump("historySubject", "Vladimir Putin");
    renderHistory();
    await rtl.findByText("Vladimir Putin");
    expect(rtl.getByPlaceholderText(/Filter by subject or ref/)).toHaveValue("Vladimir Putin");
    expect(rtl.queryByText("Sample Logistics")).not.toBeInTheDocument();
  });

  it("links a history run to an existing case for one of its hits", async () => {
    api.listCases.mockResolvedValue([CASE]);
    renderHistory();

    await userEvent.click(await rtl.findByRole("button", { name: /View case/ }));

    expect(window.location.hash).toBe("#/cases");
    expect(peekJump("cases")?.id).toBe("case1");
  });

  it("surfaces every linked case for a multi-case history run", async () => {
    api.listHistory.mockResolvedValue([
      {
        ...HISTORY[0],
        hits: [HIT, HIT_2],
      },
    ]);
    api.listCases.mockResolvedValue([CASE, CASE_2]);
    renderHistory();

    expect(await rtl.findByRole("button", { name: /CASE-0001/ })).toBeInTheDocument();
    const secondCase = rtl.getByRole("button", { name: /CASE-0002/ });
    await userEvent.click(secondCase);

    expect(window.location.hash).toBe("#/cases");
    expect(peekJump("cases")?.id).toBe("case2");
  });

  it("links an expanded stored hit to its existing case (#133)", async () => {
    api.listCases.mockResolvedValue([CASE]);
    renderHistory();

    await userEvent.click(await rtl.findByRole("button", { name: "View all" }));
    const viewCaseButtons = await rtl.findAllByRole("button", { name: /View case/ });

    expect(viewCaseButtons).toHaveLength(2);
    await userEvent.click(viewCaseButtons[1]);

    expect(window.location.hash).toBe("#/cases");
    expect(peekJump("cases")?.id).toBe("case1");
  });

  it("links the history entity drawer to an existing case (#133)", async () => {
    api.listCases.mockResolvedValue([CASE]);
    renderHistory();

    await userEvent.click(await rtl.findByRole("button", { name: "View all" }));
    const captions = await rtl.findAllByText("Vladimir Putin");
    await userEvent.click(captions[captions.length - 1]);
    await userEvent.click(await rtl.findByRole("button", { name: /View case CASE-0001/ }));

    expect(window.location.hash).toBe("#/cases");
    expect(peekJump("cases")?.id).toBe("case1");
  });

  it("opens a case from a stored hit with the producing run id", async () => {
    renderHistory();
    await userEvent.click(await rtl.findByRole("button", { name: "View all" }));
    await userEvent.click(await rtl.findByRole("button", { name: /Open case/ }));

    expect(api.createCase).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: "Q7747",
        screeningRunId: "h1",
      }),
    );
  });

  it("links a customer-associated history run subject to the customer profile", async () => {
    api.listCustomers.mockResolvedValue([CUSTOMER]);
    renderHistory();

    const pivot = await rtl.findByRole("button", {
      name: /Sample Logistics.*View customer/,
    });
    expect(pivot).toHaveAttribute("title", "View customer");

    await userEvent.click(pivot);
    expect(window.location.hash).toBe("#/customers");
    expect(peekJump("customers")?.id).toBe("cust1");
  });

  // Issue #110 — a run with hits is a keyboard-operable row (Enter expands it).
  // Issue #101 — a high-risk run leads with the urgency accent; a clear run is
  // neither focusable nor accented.
  it("expands a hit run from the keyboard and accents high-risk runs", async () => {
    const user = userEvent.setup();
    renderHistory();
    const hitRow = (await rtl.findByText("Vladimir Putin")).closest("tr")!;
    const clearRow = rtl.getByText("Sample Logistics").closest("tr")!;

    expect(hitRow).toHaveClass("row-urgent-critical"); // topRisk high
    expect(hitRow).toHaveAttribute("tabindex", "0");
    // A clear run (no hits) is a static row — not focusable, not accented.
    expect(clearRow).not.toHaveAttribute("tabindex");
    expect(clearRow).not.toHaveClass("row-urgent-critical");

    hitRow.focus();
    await user.keyboard("{Enter}");
    expect(hitRow).toHaveAttribute("aria-expanded", "true");
    // The stored hits table is now revealed (its caption appears a 2nd time).
    expect((await rtl.findAllByText("Vladimir Putin")).length).toBeGreaterThan(1);
  });
});

// --- grouped investigation timeline (#107) ----------------------------------

// Three batch runs (one bulk action) on the SAME day + one ad-hoc high-risk run
// on a different day. Used to prove batch folding (3 → 1 group) and grouping
// safety (a collapsed high-risk group must still surface its worst risk).
const DAY_A = Date.parse("2026-05-10T09:00:00Z");
const DAY_B = Date.parse("2026-05-11T09:00:00Z");

const TIMELINE = [
  {
    id: "r-adhoc",
    ts: DAY_B,
    source: "adhoc",
    query: { name: "Vladimir Putin" },
    total: 2,
    topScore: 1,
    topRisk: "high",
    hits: [HIT],
  },
  {
    id: "r-batch-1",
    ts: DAY_A,
    source: "batch",
    query: { name: "Acme One" },
    total: 0,
    topScore: 0,
    topRisk: "low",
    hits: [],
  },
  {
    id: "r-batch-2",
    ts: DAY_A + 1000,
    source: "batch",
    query: { name: "Acme Two" },
    total: 1,
    topScore: 0.7,
    topRisk: "medium",
    hits: [],
  },
  {
    id: "r-batch-3",
    ts: DAY_A + 2000,
    source: "batch",
    query: { name: "Acme Three" },
    total: 0,
    topScore: 0,
    topRisk: "low",
    hits: [],
  },
];

describe("History grouped timeline (#107)", () => {
  beforeEach(() => {
    window.location.hash = "";
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    api.listHistory.mockResolvedValue(TIMELINE);
    api.listCases.mockResolvedValue([]);
    api.createCase.mockResolvedValue(CASE);
  });

  it("defaults to the flat (none) view — no group headers, rows as before", async () => {
    renderHistory();
    await rtl.findByText("Vladimir Putin");
    // Every subject still rendered as its own row in the flat default.
    expect(rtl.getByText("Acme One")).toBeInTheDocument();
    expect(rtl.getByText("Acme Two")).toBeInTheDocument();
    expect(rtl.getByText("Acme Three")).toBeInTheDocument();
    // No group-header controls present until a dimension is chosen.
    expect(rtl.queryByRole("button", { expanded: true })).not.toBeInTheDocument();
  });

  it("switches to a grouped view via the Group-by control", async () => {
    renderHistory();
    await rtl.findByText("Vladimir Putin");
    await userEvent.click(rtl.getByRole("button", { name: "By day" }));
    // Group headers are expandable buttons (aria-expanded).
    const headers = rtl.getAllByRole("button", { expanded: true });
    expect(headers.length).toBeGreaterThan(0);
  });

  it("group header shows the row count and worst risk for the group", async () => {
    renderHistory();
    await rtl.findByText("Vladimir Putin");
    await userEvent.click(rtl.getByRole("button", { name: "By day" }));
    // The ad-hoc high-risk run sits alone on its day → header shows 1 row + High.
    const highHeader = rtl
      .getAllByRole("button", { expanded: true })
      .find((b) => b.textContent?.includes("High"));
    expect(highHeader).toBeTruthy();
    expect(highHeader!.textContent).toMatch(/1 row/);
    expect(highHeader!.textContent).toMatch(/High/);
  });

  it("folds one batch into a single collapsible group (batch folding)", async () => {
    renderHistory();
    await rtl.findByText("Vladimir Putin");
    await userEvent.click(rtl.getByRole("button", { name: "By day" }));
    // The three batch runs share a day → exactly one header carries "3 rows".
    const batchHeaders = rtl
      .getAllByRole("button", { expanded: true })
      .filter((b) => b.textContent?.includes("3 rows"));
    expect(batchHeaders).toHaveLength(1);
  });

  it("a collapsed group still surfaces its worst risk (grouping safety)", async () => {
    renderHistory();
    await rtl.findByText("Vladimir Putin");
    await userEvent.click(rtl.getByRole("button", { name: "By day" }));

    const highHeader = rtl
      .getAllByRole("button", { expanded: true })
      .find((b) => b.textContent?.includes("High"))!;
    // Collapse the high-risk group.
    await userEvent.click(highHeader);

    // The detail row is hidden, but urgency stays visible on the header.
    expect(rtl.queryByText("Vladimir Putin")).not.toBeInTheDocument();
    const collapsed = rtl
      .getAllByRole("button", { expanded: false })
      .find((b) => b.textContent?.includes("High"))!;
    expect(collapsed).toBeTruthy();
    expect(collapsed.textContent).toMatch(/High/);
    expect(collapsed.textContent).toMatch(/1 row/);
  });

  it("groups by object (subject) and folds a batch into one cluster", async () => {
    renderHistory();
    await rtl.findByText("Vladimir Putin");
    await userEvent.click(rtl.getByRole("button", { name: "By object" }));
    // Ad-hoc subject is its own object group; the whole batch folds into one.
    const headers = rtl.getAllByRole("button", { expanded: true });
    const batchHeaders = headers.filter((b) => b.textContent?.includes("3 rows"));
    expect(batchHeaders).toHaveLength(1);
    // The ad-hoc subject keeps its own one-row group surfacing High.
    expect(headers.some((b) => b.textContent?.includes("High") && /1 row/.test(b.textContent ?? "")))
      .toBe(true);
  });
});
