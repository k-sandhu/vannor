import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor } from "@testing-library/react";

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
const screenApi = api.screen;

import i18n from "../i18n";
import { ToastProvider } from "../components/Toast";
import { peekJump } from "../lib/jump";
import { RouterProvider } from "../router";
import { StoreProvider } from "../store";
import { Batch } from "./Batch";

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
  subjectName: "Demo Watchlist",
  subjectQuery: { name: "Demo Watchlist" },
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

function renderBatch() {
  return render(
    <StoreProvider>
      <RouterProvider>
        <ToastProvider>
          <Batch />
        </ToastProvider>
      </RouterProvider>
    </StoreProvider>,
  );
}

function setSubjects(value: string) {
  fireEvent.change(rtl.getByPlaceholderText(/One subject per line/), { target: { value } });
}

describe("Batch screening", () => {
  beforeEach(async () => {
    window.location.hash = "";
    localStorage.clear();
    sessionStorage.clear();
    await i18n.changeLanguage("en");
    vi.clearAllMocks();
    api.listHistory.mockResolvedValue([]);
    api.listCases.mockResolvedValue([]);
  });

  it("reports how many parsed rows are runnable", async () => {
    renderBatch();
    setSubjects("Demo Watchlist\nJane Doe");
    expect(await rtl.findByText(/2 of 2 rows runnable/)).toBeInTheDocument();
  });

  it("screens with the entity type picked via segmented buttons", async () => {
    screenApi.mockResolvedValue({ dataset: "all", total: 0, hits: [] });
    renderBatch();
    setSubjects("Acme Trading");
    fireEvent.click(rtl.getByRole("button", { name: "Company" }));
    fireEvent.click(rtl.getByRole("button", { name: "Run batch" }));
    await waitFor(() =>
      expect(screenApi).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Acme Trading", entity_schema: "Company" }),
      ),
    );
  });

  it("screens the full 'all' dataset with no narrower-dataset chooser (BF-22 / #149)", async () => {
    screenApi.mockResolvedValue({ dataset: "all", total: 0, hits: [] });
    renderBatch();
    // The inert dataset Segmented is replaced by a fixed coverage indicator.
    expect(rtl.queryByRole("group", { name: "Dataset" })).toBeNull();
    expect(rtl.getByText("All lists (global + local)")).toBeInTheDocument();

    setSubjects("Jane Doe");
    fireEvent.click(rtl.getByRole("button", { name: "Run batch" }));
    await waitFor(() =>
      expect(screenApi).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Jane Doe", dataset: "all", source: "batch" }),
      ),
    );
  });

  it("previews parsed rows, flags problems, and runs only clean rows", async () => {
    screenApi.mockResolvedValue({ dataset: "all", total: 0, hits: [] });
    renderBatch();
    setSubjects("Jane Doe, 1980-01-01, us\n, 1990\nBob Smith, 13-05-1990");

    expect(await rtl.findByText(/1 of 3 rows runnable/)).toBeInTheDocument();
    expect(rtl.getByText("Missing name")).toBeInTheDocument();
    expect(rtl.getByText(/Bad date/)).toBeInTheDocument();

    fireEvent.click(rtl.getByRole("button", { name: "Run batch" }));
    await waitFor(() => expect(screenApi).toHaveBeenCalledTimes(1));
    expect(screenApi).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Jane Doe", birth_date: "1980-01-01", nationality: "us" }),
    );
  });

  it("hides the preview after a run until the list changes again", async () => {
    screenApi.mockResolvedValue({ dataset: "all", total: 0, hits: [] });
    renderBatch();
    setSubjects("Jane Doe");
    expect(await rtl.findByTestId("batch-preview")).toBeInTheDocument();

    fireEvent.click(rtl.getByRole("button", { name: "Run batch" }));
    await waitFor(() => expect(screenApi).toHaveBeenCalledTimes(1));
    expect(rtl.queryByTestId("batch-preview")).not.toBeInTheDocument();

    setSubjects("Jane Doe\nBob Smith");
    expect(await rtl.findByTestId("batch-preview")).toBeInTheDocument();
  });

  it("loads subjects from an uploaded file into the textarea", async () => {
    renderBatch();
    const file = new File(["name\nJane Doe, 1980-01-01, us\nBob Smith"], "subjects.csv", {
      type: "text/csv",
    });
    fireEvent.change(rtl.getByLabelText(/Upload/), { target: { files: [file] } });

    await waitFor(() =>
      expect(rtl.getByPlaceholderText(/One subject per line/)).toHaveValue(
        "name\nJane Doe, 1980-01-01, us\nBob Smith",
      ),
    );
    expect(await rtl.findByText(/2 of 2 rows runnable/)).toBeInTheDocument();
  });

  it("filters results by outcome and opens the drawer from a row", async () => {
    screenApi
      .mockResolvedValueOnce({ dataset: "all", total: 1, hits: [HIT] }) // flagged
      .mockResolvedValueOnce({ dataset: "all", total: 0, hits: [] }); // clear
    renderBatch();
    setSubjects("Demo Watchlist\nJane Doe");
    fireEvent.click(rtl.getByRole("button", { name: "Run batch" }));
    await rtl.findByText("Jane Doe");

    // Outcome filter: only the flagged row stays.
    fireEvent.click(rtl.getByRole("button", { name: /Flagged \(1\)/ }));
    expect(rtl.queryByText("Jane Doe")).toBeNull();
    expect(rtl.getByText("Demo Watchlist")).toBeInTheDocument();

    // Clicking the row (not just the match link) opens the entity drawer.
    fireEvent.click(rtl.getByText("Demo Watchlist"));
    expect(await rtl.findByRole("dialog", { name: "Entity details" })).toBeInTheDocument();
  });

  it("opens the entity drawer from the top-match link", async () => {
    screenApi.mockResolvedValueOnce({ dataset: "all", total: 1, hits: [HIT] });
    renderBatch();
    setSubjects("Demo Watchlist");
    fireEvent.click(rtl.getByRole("button", { name: "Run batch" }));

    fireEvent.click(await rtl.findByRole("button", { name: "Demo Watchlist Person" }));
    expect(await rtl.findByRole("dialog", { name: "Entity details" })).toBeInTheDocument();
  });

  it("retries only errored rows, keeping completed results", async () => {
    screenApi
      .mockResolvedValueOnce({ dataset: "all", total: 1, hits: [HIT] }) // row 1 flagged
      .mockRejectedValueOnce(new Error("Gateway 502: boom")) // row 2 errors
      .mockResolvedValueOnce({ dataset: "all", total: 0, hits: [] }); // retry of row 2
    renderBatch();
    setSubjects("Demo Watchlist\nJane Doe");
    fireEvent.click(rtl.getByRole("button", { name: "Run batch" }));

    fireEvent.click(await rtl.findByRole("button", { name: /Retry errored \(1\)/ }));
    await waitFor(() => expect(screenApi).toHaveBeenCalledTimes(3));
    expect(screenApi.mock.calls[2][0]).toMatchObject({ name: "Jane Doe" });

    // The errored row resolved to clear; the flagged row was not re-screened.
    expect(await rtl.findByRole("button", { name: /Clear \(1\)/ })).toBeInTheDocument();
    expect(rtl.getByRole("button", { name: /Flagged \(1\)/ })).toBeInTheDocument();
    expect(rtl.queryByRole("button", { name: /Retry errored/ })).not.toBeInTheDocument();
  });

  it("links a flagged row to its existing case", async () => {
    api.listCases.mockResolvedValue([CASE]);
    screenApi.mockResolvedValueOnce({ dataset: "all", total: 1, hits: [HIT] });
    renderBatch();
    setSubjects("Demo Watchlist");
    fireEvent.click(rtl.getByRole("button", { name: "Run batch" }));

    fireEvent.click(await rtl.findByRole("button", { name: /View case/ }));
    expect(window.location.hash).toBe("#/cases");
    expect(peekJump("cases")?.id).toBe("case1");
  });

  it("labels batch result risk bands as client-threshold derived (#131)", async () => {
    screenApi.mockResolvedValueOnce({ dataset: "all", total: 1, hits: [HIT] });
    renderBatch();
    setSubjects("Demo Watchlist");
    fireEvent.click(rtl.getByRole("button", { name: "Run batch" }));

    expect(await rtl.findByText(/Live risk bands use Settings thresholds/)).toBeInTheDocument();
    expect(rtl.getAllByText("Client thresholds").length).toBeGreaterThan(0);
  });
});
