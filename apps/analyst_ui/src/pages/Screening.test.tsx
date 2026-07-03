import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor, within } from "@testing-library/react";

vi.mock("../auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: () => ["analyst_l1"],
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const api = vi.hoisted(() => ({
  screen: vi.fn(),
  listHistory: vi.fn(async () => []),
  listCases: vi.fn(async () => []),
  listCustomers: vi.fn(async () => []),
  createCase: vi.fn(),
  setCaseStatusApi: vi.fn(),
  addCaseNoteApi: vi.fn(),
  getAnalytics: vi.fn(async () => ({
    screens: 0,
    totalCandidates: 0,
    openCases: 0,
    highRisk: 0,
    riskDistribution: { high: 0, medium: 0, low: 0 },
    casesByStatus: {},
    activity: [],
  })),
}));
vi.mock("../api", () => api);

import "../i18n";
import { ToastProvider } from "../components/Toast";
import { peekJump } from "../lib/jump";
import { setPrefill } from "../lib/prefill";
import { RouterProvider } from "../router";
import { StoreProvider } from "../store";
import { Screening } from "./Screening";

const HIT = {
  id: "demo-bl-001",
  caption: "Demo Watchlist Person",
  schema: "Person",
  score: 0.95,
  match: true,
  datasets: ["demo_local_blacklist"],
  topics: ["sanction"],
  properties: {},
};

const CASE = {
  id: "case1",
  ref: "CASE-0001",
  createdTs: 1700000000000,
  updatedTs: 1700000000000,
  subjectName: "Demo Watchlist Person",
  subjectQuery: { name: "Demo Watchlist Person" },
  screeningRunId: null,
  entityId: "demo-bl-001",
  entityCaption: "Demo Watchlist Person",
  entitySchema: "Person",
  score: 0.95,
  risk: "high",
  datasets: ["demo_local_blacklist"],
  topics: ["sanction"],
  status: "open",
  assignee: "analyst1",
  openedBy: "analyst1",
  notes: [],
  events: [],
  allowedTargets: ["in_review", "escalated", "confirmed", "cleared"],
};

const CUSTOMER = {
  id: "cust1",
  ref: "CUST-000001",
  createdTs: 1700000000000,
  updatedTs: 1700000000000,
  name: "Demo Watchlist Person",
  schema: "Person",
  nationality: "us",
  branch: "Capital Central",
  birthDate: "1975-04-12",
  idNumber: null,
  passportNumber: null,
  registrationNumber: null,
  address: null,
  risk: "high",
  riskScore: 0.95,
  status: "pending",
  screeningRunId: "h1",
  screenedTs: 1700000000000,
  createdBy: "analyst1",
  openAlerts: 1,
  events: [],
};

function renderScreening() {
  return render(
    <StoreProvider>
      <RouterProvider>
        <ToastProvider>
          <Screening />
        </ToastProvider>
      </RouterProvider>
    </StoreProvider>,
  );
}

async function screenFor(name: string) {
  fireEvent.change(rtl.getByPlaceholderText(/Vladimir Putin/), { target: { value: name } });
  fireEvent.click(rtl.getByRole("button", { name: "Screen" }));
  await waitFor(() => expect(api.screen).toHaveBeenCalled());
}

describe("Screening — advanced identifiers disclosure", () => {
  beforeEach(() => {
    window.location.hash = "";
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    api.listHistory.mockResolvedValue([]);
    api.listCases.mockResolvedValue([]);
    api.listCustomers.mockResolvedValue([]);
  });

  it("hides identifier fields until the disclosure is opened, then remembers for the session", async () => {
    const first = renderScreening();
    // Name-only basics show; identifiers are one click away.
    expect(rtl.getByPlaceholderText(/Vladimir Putin/)).toBeInTheDocument();
    expect(rtl.queryByPlaceholderText("e.g. 19800101123")).not.toBeInTheDocument();

    const toggle = rtl.getByRole("button", { name: /Advanced identifiers/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(rtl.getByPlaceholderText("e.g. 19800101123")).toBeInTheDocument();

    // The open state survives leaving and returning within the session.
    first.unmount();
    renderScreening();
    expect(rtl.getByPlaceholderText("e.g. 19800101123")).toBeInTheDocument();
  });

  it("auto-expands when a prefill carries identifier values", async () => {
    api.screen.mockResolvedValue({ dataset: "all", total: 0, hits: [] });
    setPrefill({ name: "Jane Doe", id_number: "19800101123" });
    renderScreening();

    await waitFor(() =>
      expect(api.screen).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Jane Doe", id_number: "19800101123" }),
      ),
    );
    expect(rtl.getByPlaceholderText("e.g. 19800101123")).toHaveValue("19800101123");
  });
});

describe("Screening — prior screens of this subject", () => {
  beforeEach(() => {
    window.location.hash = "";
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    api.listCases.mockResolvedValue([]);
    api.listCustomers.mockResolvedValue([]);
  });

  it("shows how often the subject was screened before, linking to filtered history", async () => {
    api.listHistory.mockResolvedValue([
      {
        id: "h1",
        ts: 1700000000000,
        source: "adhoc",
        query: { name: "Demo Watchlist Person" },
        total: 1,
        topScore: 0.95,
        topRisk: "high",
        hits: [HIT],
      },
      {
        id: "h2",
        ts: 1700000100000,
        source: "onboarding",
        query: { name: "demo watchlist person" }, // same subject, different casing
        total: 0,
        topScore: 0,
        topRisk: "low",
        hits: [],
      },
      {
        id: "h3",
        ts: 1700000200000,
        source: "adhoc",
        query: { name: "Someone Else" },
        total: 0,
        topScore: 0,
        topRisk: "low",
        hits: [],
      },
    ]);
    api.screen.mockResolvedValue({ dataset: "all", total: 1, hits: [HIT] });
    renderScreening();
    await screenFor("Demo Watchlist Person");

    const strip = await rtl.findByTestId("prior-screens");
    expect(strip.textContent).toContain("2");
    fireEvent.click(within(strip).getByRole("button", { name: /View in history/ }));
    expect(window.location.hash).toBe("#/history");
    expect(peekJump("historySubject")?.id).toBe("Demo Watchlist Person");
  });

  it("stays hidden for a first-time subject", async () => {
    api.listHistory.mockResolvedValue([]);
    api.screen.mockResolvedValue({ dataset: "all", total: 1, hits: [HIT] });
    renderScreening();
    await screenFor("Demo Watchlist Person");

    await rtl.findByText("Demo Local Blacklist");
    expect(rtl.queryByTestId("prior-screens")).not.toBeInTheDocument();
  });

  it("labels live result risk bands as client-threshold derived (#131)", async () => {
    api.listHistory.mockResolvedValue([]);
    api.screen.mockResolvedValue({ dataset: "all", total: 1, hits: [HIT] });
    renderScreening();
    await screenFor("Demo Watchlist Person");

    expect(await rtl.findByText(/Live risk bands use Settings thresholds/)).toBeInTheDocument();
    expect(rtl.getAllByText("Client thresholds").length).toBeGreaterThan(0);
  });
});

describe("Screening — case linking and session persistence", () => {
  beforeEach(() => {
    window.location.hash = "";
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    api.listHistory.mockResolvedValue([]);
    api.listCases.mockResolvedValue([]);
    api.listCustomers.mockResolvedValue([]);
  });

  it("swaps the row CTA to View case after the case is created", async () => {
    api.screen.mockResolvedValue({ dataset: "all", total: 1, hits: [HIT] });
    api.createCase.mockResolvedValue(CASE);
    renderScreening();
    await screenFor("Demo Watchlist Person");

    fireEvent.click(await rtl.findByRole("button", { name: /Open case/ }));
    const view = await rtl.findByRole("button", { name: /View case/ });
    fireEvent.click(view);
    expect(window.location.hash).toBe("#/cases");
    expect(peekJump("cases")?.id).toBe("case1");
  });

  it("offers View case from the entity drawer when a case exists", async () => {
    api.listCases.mockResolvedValue([CASE]);
    api.screen.mockResolvedValue({ dataset: "all", total: 1, hits: [HIT] });
    renderScreening();
    await screenFor("Demo Watchlist Person");

    // Open the drawer from the hit row (click the name cell within the results
    // table — a list chip click toggles its own popover and no longer bubbles to
    // the row, #308; the subject name also appears in the result-summary echo).
    const table = await rtl.findByRole("table");
    fireEvent.click(within(table).getByText("Demo Watchlist Person"));
    const drawer = await rtl.findByRole("dialog", { name: "Entity details" });
    fireEvent.click(within(drawer).getByRole("button", { name: /View case/ }));
    expect(window.location.hash).toBe("#/cases");
    expect(peekJump("cases")?.id).toBe("case1");
  });

  it("restores the last query and results from sessionStorage instead of blanking", async () => {
    sessionStorage.setItem(
      "aml.screening.last.v1",
      JSON.stringify({
        ts: 1700000300000,
        query: { name: "Demo Watchlist Person", id_number: "19800101123", dataset: "all", limit: 10 },
        result: { dataset: "all", total: 1, hits: [HIT] },
      }),
    );
    renderScreening();

    expect(await rtl.findByText("Demo Local Blacklist")).toBeInTheDocument();
    expect(rtl.getByPlaceholderText(/Vladimir Putin/)).toHaveValue("Demo Watchlist Person");
    // The saved query carried an identifier, so the disclosure auto-opens.
    expect(rtl.getByPlaceholderText("e.g. 19800101123")).toHaveValue("19800101123");
    expect(api.screen).not.toHaveBeenCalled();
  });

  it("links a customer-associated result subject to the customer profile", async () => {
    api.listCustomers.mockResolvedValue([CUSTOMER]);
    api.screen.mockResolvedValue({ dataset: "all", total: 1, hits: [HIT] });
    renderScreening();
    await screenFor("Demo Watchlist Person");

    const pivot = await rtl.findByRole("button", {
      name: /Demo Watchlist Person.*View customer/,
    });
    expect(pivot).toHaveAttribute("title", "View customer");

    fireEvent.click(pivot);
    expect(window.location.hash).toBe("#/customers");
    expect(peekJump("customers")?.id).toBe("cust1");
  });
});

describe("Screening — fixed coverage (BF-22 / #149)", () => {
  beforeEach(() => {
    window.location.hash = "";
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    api.listHistory.mockResolvedValue([]);
    api.listCases.mockResolvedValue([]);
    api.listCustomers.mockResolvedValue([]);
  });

  it("shows coverage as a fixed 'all lists' state, not a narrower-dataset chooser", () => {
    renderScreening();
    // The inert narrower options (and their Segmented group) are gone…
    expect(rtl.queryByText("Global only")).toBeNull();
    expect(rtl.queryByRole("group", { name: "Dataset" })).toBeNull();
    // …replaced by an honest, read-only coverage indicator.
    expect(rtl.getByText("All lists (global + local)")).toBeInTheDocument();
    expect(
      rtl.getByText(/Every screen runs against all sanctions, PEP and local watchlists/),
    ).toBeInTheDocument();
  });

  it("always screens the full 'all' dataset on submit", async () => {
    api.screen.mockResolvedValue({ dataset: "all", total: 0, hits: [] });
    renderScreening();
    await screenFor("Some Subject");
    expect(api.screen).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Some Subject", dataset: "all", source: "adhoc" }),
    );
  });

  it("re-runs a prefilled legacy narrower run at full coverage", async () => {
    // An old re-screen prefill carries a narrower dataset; coverage must widen to all.
    api.screen.mockResolvedValue({ dataset: "all", total: 0, hits: [] });
    setPrefill({ name: "Legacy Subject", dataset: "default" });
    renderScreening();
    await waitFor(() => expect(api.screen).toHaveBeenCalled());
    expect(api.screen).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Legacy Subject", dataset: "all" }),
    );
  });

  it("persists 'all' as the case subjectQuery dataset, not the legacy narrower one", async () => {
    // Provenance: a case opened from a legacy-narrowed prefill must record the
    // coverage actually screened ("all"), never the inert narrower dataset — an
    // AML evidence chain can't claim the screen used fewer lists than it did.
    api.screen.mockResolvedValue({ dataset: "all", total: 1, hits: [HIT] });
    api.createCase.mockResolvedValue(CASE);
    setPrefill({ name: "Legacy Subject", dataset: "default" });
    renderScreening();
    await waitFor(() => expect(api.screen).toHaveBeenCalled());

    fireEvent.click(await rtl.findByRole("button", { name: /Open case/ }));
    await waitFor(() => expect(api.createCase).toHaveBeenCalled());
    expect(api.createCase).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectQuery: expect.objectContaining({ name: "Legacy Subject", dataset: "all" }),
      }),
    );
  });
});
