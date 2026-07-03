import { beforeEach, describe, expect, it } from "vitest";
import { VIEWS_KEY, deleteView, listViews, saveView } from "./views";

describe("saved views", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("starts empty for a page", () => {
    expect(listViews("alerts")).toEqual([]);
  });

  it("saves a named view scoped to a page and round-trips it", () => {
    saveView("alerts", "High structuring", { severity: "high", typology: "structuring" });
    const views = listViews("alerts");
    expect(views).toHaveLength(1);
    expect(views[0]).toEqual({
      name: "High structuring",
      params: { severity: "high", typology: "structuring" },
    });
    // A different page does not see it.
    expect(listViews("cases")).toEqual([]);
  });

  it("persists to the documented localStorage key", () => {
    saveView("cases", "Mine open", { status: "open" });
    const raw = localStorage.getItem(VIEWS_KEY);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw!)).toEqual({ cases: [{ name: "Mine open", params: { status: "open" } }] });
  });

  it("upserts a view saved again under the same name (case-insensitive, trimmed)", () => {
    saveView("alerts", "Critical", { severity: "critical" });
    saveView("alerts", "  critical ", { severity: "high" });
    const views = listViews("alerts");
    expect(views).toHaveLength(1);
    expect(views[0].params).toEqual({ severity: "high" });
    // The latest display name wins.
    expect(views[0].name).toBe("critical");
  });

  it("ignores empty names and drops blank param values on save", () => {
    saveView("alerts", "   ", { severity: "high" });
    expect(listViews("alerts")).toEqual([]);
    saveView("alerts", "Keeps non-empty", { severity: "high", typology: "", source: "" });
    expect(listViews("alerts")[0].params).toEqual({ severity: "high" });
  });

  it("deletes a view by name", () => {
    saveView("alerts", "A", { severity: "high" });
    saveView("alerts", "B", { severity: "low" });
    deleteView("alerts", "A");
    const names = listViews("alerts").map((v) => v.name);
    expect(names).toEqual(["B"]);
  });

  it("tolerates corrupt storage without throwing", () => {
    localStorage.setItem(VIEWS_KEY, "{not json");
    expect(listViews("alerts")).toEqual([]);
    // A save recovers the store.
    saveView("alerts", "Fresh", { status: "open" });
    expect(listViews("alerts")).toHaveLength(1);
  });
});
