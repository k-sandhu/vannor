import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen as rtl, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Mock auth (no Keycloak) and the gateway API surface used by the app.
vi.mock("./auth", () => ({
  authEnabled: false,
  username: () => "analyst1",
  roles: () => ["analyst_l1"],
  logout: vi.fn(),
  freshToken: vi.fn(async () => undefined),
}));

const screenApi = vi.fn();
const createCase = vi.fn();
const emptyAnalytics = {
  screens: 0,
  totalCandidates: 0,
  openCases: 0,
  highRisk: 0,
  riskDistribution: { high: 0, medium: 0, low: 0 },
  casesByStatus: {},
  activity: [],
};
vi.mock("./api", () => ({
  screen: (...a: unknown[]) => screenApi(...a),
  listHistory: vi.fn(async () => []),
  listCases: vi.fn(async () => []),
  listAlerts: vi.fn(async () => []),
  listCustomers: vi.fn(async () => []),
  getAnalytics: vi.fn(async () => emptyAnalytics),
  createCase: (...a: unknown[]) => createCase(...a),
  setCaseStatusApi: vi.fn(),
  addCaseNoteApi: vi.fn(),
}));

import "./i18n";
import App from "./App";
import { clearTrail } from "./lib/trail";

const LOCAL_HIT = {
  id: "demo-bl-001",
  caption: "Demo Watchlist Person",
  schema: "Person",
  score: 1,
  match: true,
  datasets: ["demo_local_blacklist"],
  topics: ["sanction"],
};

async function gotoScreening(user: ReturnType<typeof userEvent.setup>) {
  const navButtons = rtl.getAllByRole("button", { name: "Ad-hoc screening" });
  await user.click(navButtons[0]);
  return rtl.findByPlaceholderText(/Vladimir Putin/);
}

describe("App shell", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear(); // screening persists its last run per session (#106)
    clearTrail(); // wayfinding trail is module-scoped — reset between tests (#199)
    window.location.hash = "";
    screenApi.mockReset();
    createCase.mockReset();
  });

  it("renders the brand + signed-in user and loads the dashboard", async () => {
    render(<App />);
    expect(rtl.getByText("Vannor")).toBeInTheDocument();
    expect(rtl.getByTestId("userbar")).toHaveTextContent("analyst1");
    expect(rtl.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
    // Dashboard KPIs appear once analytics has loaded from the gateway.
    expect(await rtl.findByText("Screens run")).toBeInTheDocument();
  });

  it("builds a wayfinding trail across an in-app drill and returns via the root crumb (#199)", async () => {
    const user = userEvent.setup();
    render(<App />);
    await rtl.findByText("Screens run");
    // A freshly-loaded top-level page carries no trail.
    expect(rtl.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();

    // Drill the Screens KPI into the filtered History list — a forward hop that
    // appends a page crumb centrally (no per-page wiring).
    await user.click(rtl.getByRole("button", { name: /Screens run/ }));

    const crumbs = await rtl.findByRole("navigation", { name: "Breadcrumb" });
    expect(within(crumbs).getByText("History")).toHaveAttribute("aria-current", "page");
    const root = within(crumbs).getByRole("button", { name: "Command Center" });

    // Clicking the root crumb returns to the dashboard; the trail collapses to one.
    await user.click(root);
    await rtl.findByText("Screens run");
    expect(rtl.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
  });

  it("navigates to screening and renders ranked hits incl. the local blacklist", async () => {
    const user = userEvent.setup();
    screenApi.mockResolvedValueOnce({ dataset: "all", total: 1, hits: [LOCAL_HIT] });
    render(<App />);

    const nameInput = await gotoScreening(user);
    await user.type(nameInput, "Demo Watchlist Person");
    await user.click(rtl.getByRole("button", { name: "Screen" }));

    // The name appears in the hit row and in the result-summary query echo.
    await waitFor(() =>
      expect(rtl.getAllByText("Demo Watchlist Person").length).toBeGreaterThanOrEqual(1),
    );
    // The dataset code renders as a context-bearing ListBadge (#308): humanized
    // title when no list metadata is loaded (the api mock omits the endpoint).
    expect(rtl.getByText("Demo Local Blacklist")).toBeInTheDocument();
    expect(screenApi).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Demo Watchlist Person",
        entity_schema: "Person",
        dataset: "all",
        limit: 10,
        source: "adhoc",
      }),
    );
  });

  it("opens a case from a hit via the gateway", async () => {
    const user = userEvent.setup();
    screenApi.mockResolvedValueOnce({ dataset: "all", total: 1, hits: [LOCAL_HIT] });
    createCase.mockResolvedValueOnce({
      id: "c1",
      ref: "CASE-0001",
      createdTs: 1,
      updatedTs: 1,
      subjectName: "Demo Watchlist Person",
      subjectQuery: { name: "Demo Watchlist Person" },
      entityId: "demo-bl-001",
      entityCaption: "Demo Watchlist Person",
      entitySchema: "Person",
      score: 1,
      risk: "high",
      datasets: ["demo_local_blacklist"],
      topics: ["sanction"],
      status: "open",
      assignee: "analyst1",
      openedBy: "analyst1",
      notes: [],
      events: [],
      allowedTargets: ["in_review", "escalated", "confirmed", "cleared"],
    });
    render(<App />);

    const nameInput = await gotoScreening(user);
    await user.type(nameInput, "Demo Watchlist Person");
    await user.click(rtl.getByRole("button", { name: "Screen" }));
    // The name appears in the hit row and in the result-summary query echo.
    await waitFor(() =>
      expect(rtl.getAllByText("Demo Watchlist Person").length).toBeGreaterThanOrEqual(1),
    );

    await user.click(rtl.getByRole("button", { name: /Open case/ }));

    expect(createCase).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: "demo-bl-001" }),
    );
    // The confirmation toast (and/or row) shows the new case ref.
    await waitFor(() => expect(rtl.getAllByText(/CASE-\d{4}/).length).toBeGreaterThan(0));
  });

  it("surfaces a gateway error on screening", async () => {
    const user = userEvent.setup();
    screenApi.mockRejectedValueOnce(new Error("Gateway 502: boom"));
    render(<App />);

    const nameInput = await gotoScreening(user);
    await user.type(nameInput, "X");
    await user.click(rtl.getByRole("button", { name: "Screen" }));
    await waitFor(() => expect(rtl.getByText(/Gateway 502/)).toBeInTheDocument());
  });

  it("passes bank identifiers through to the screen request", async () => {
    const user = userEvent.setup();
    screenApi.mockResolvedValueOnce({ dataset: "all", total: 0, hits: [] });
    render(<App />);

    const nameInput = await gotoScreening(user);
    await user.type(nameInput, "Jane Doe");
    // Identifier fields live behind the Advanced identifiers disclosure (#106).
    await user.click(rtl.getByRole("button", { name: /Advanced identifiers/ }));
    await user.type(rtl.getByPlaceholderText("e.g. 19800101123"), "19800101123");
    await user.type(rtl.getByPlaceholderText("e.g. A1234567"), "A1234567");
    await user.click(rtl.getByRole("button", { name: "Screen" }));

    await waitFor(() => expect(screenApi).toHaveBeenCalled());
    expect(screenApi.mock.calls[0][0]).toMatchObject({
      name: "Jane Doe",
      id_number: "19800101123",
      passport_number: "A1234567",
    });
  });
});
