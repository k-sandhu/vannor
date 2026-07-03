import { describe, expect, it, vi } from "vitest";
import { render, screen as rtl } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const getAnalytics = vi.fn(async (days: number) => ({
  screens: days === 7 ? 3 : 12,
  totalCandidates: 20,
  openCases: 2,
  highRisk: 4,
  riskDistribution: { high: 4, medium: 3, low: 5 },
  casesByStatus: { open: 2, in_review: 1, escalated: 1, confirmed: 1, cleared: 0 },
  activity: [{ date: "2026-06-01", count: 2 }],
}));

vi.mock("../api", () => ({ getAnalytics: (d: number) => getAnalytics(d) }));

import "../i18n";
import { RouterProvider } from "../router";
import { Analytics } from "./Analytics";

describe("Analytics", () => {
  it("loads the 30-day summary and re-fetches on window change", async () => {
    render(
      <RouterProvider>
        <Analytics />
      </RouterProvider>,
    );
    // Default window is 30 days; KPI values come from the summary.
    expect(await rtl.findByText("High-risk rate")).toBeInTheDocument();
    expect(getAnalytics).toHaveBeenCalledWith(30);

    await userEvent.click(rtl.getByRole("button", { name: "Last 7 days" }));
    expect(getAnalytics).toHaveBeenCalledWith(7);
    expect(window.location.hash).toBe("#/analytics?days=7");
  });

  it("initializes the day window from the URL and drills analytics into filtered lists", async () => {
    window.location.hash = "#/analytics?days=7";
    render(
      <RouterProvider>
        <Analytics />
      </RouterProvider>,
    );

    expect(await rtl.findByText("High-risk rate")).toBeInTheDocument();
    expect(getAnalytics).toHaveBeenCalledWith(7);

    const openCasesKpi = rtl.getByRole("button", { name: /Open cases/i });
    expect(openCasesKpi).toHaveTextContent("4");
    await userEvent.click(openCasesKpi);
    expect(window.location.hash).toBe("#/cases?status=active");

    window.location.hash = "#/analytics?days=7";
    await userEvent.click(rtl.getByRole("button", { name: /High 4/i }));
    expect(window.location.hash).toBe("#/history?outcome=hits&risk=high");

    window.location.hash = "#/analytics?days=7";
    await userEvent.click(rtl.getByRole("button", { name: /In review 1/i }));
    expect(window.location.hash).toBe("#/cases?status=in_review");
  });
});
