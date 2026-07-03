import { describe, expect, it, vi } from "vitest";
import {
  headerState,
  pruneSelection,
  runBulk,
  selectRange,
  summarizeOutcomes,
  toggleAll,
  toggleOne,
} from "./selection";

describe("selection model", () => {
  it("toggles one id in and out without mutating the source set", () => {
    const a = new Set<string>(["x"]);
    const b = toggleOne(a, "y");
    expect([...b].sort()).toEqual(["x", "y"]);
    expect([...a]).toEqual(["x"]); // unchanged
    const c = toggleOne(b, "x");
    expect([...c]).toEqual(["y"]);
  });

  it("reports tri-state header over the visible rows", () => {
    const ids = ["a", "b", "c"];
    expect(headerState(ids, new Set())).toBe("none");
    expect(headerState(ids, new Set(["a"]))).toBe("some");
    expect(headerState(ids, new Set(["a", "b", "c"]))).toBe("all");
    // Empty table is never "all".
    expect(headerState([], new Set(["a"]))).toBe("none");
    // Off-screen selections don't make a partial page read "all".
    expect(headerState(["a", "b"], new Set(["a", "b", "z"]))).toBe("all");
  });

  it("toggleAll selects every visible row, then clears them on a second call", () => {
    const ids = ["a", "b", "c"];
    const all = toggleAll(new Set(), ids);
    expect([...all].sort()).toEqual(["a", "b", "c"]);
    const cleared = toggleAll(all, ids);
    expect(cleared.size).toBe(0);
  });

  it("toggleAll preserves off-screen selections when clearing the page", () => {
    const ids = ["a", "b"];
    const start = new Set(["a", "b", "z"]); // z is off-screen
    const cleared = toggleAll(start, ids);
    expect([...cleared]).toEqual(["z"]);
  });
});

describe("range select (shift-click)", () => {
  const ordered = ["r1", "r2", "r3", "r4", "r5"];

  it("selects the inclusive slice between anchor and target (downward)", () => {
    const out = selectRange(new Set(), ordered, "r2", "r4");
    expect([...out].sort()).toEqual(["r2", "r3", "r4"]);
  });

  it("selects the inclusive slice regardless of click direction (upward)", () => {
    const out = selectRange(new Set(), ordered, "r4", "r2");
    expect([...out].sort()).toEqual(["r2", "r3", "r4"]);
  });

  it("adds the range to the existing selection", () => {
    const out = selectRange(new Set(["r5"]), ordered, "r1", "r2");
    expect([...out].sort()).toEqual(["r1", "r2", "r5"]);
  });

  it("falls back to a single toggle when the anchor is missing", () => {
    const out = selectRange(new Set(), ordered, null, "r3");
    expect([...out]).toEqual(["r3"]);
  });
});

describe("pruneSelection (survives sorting, drops removed rows)", () => {
  it("keeps the same ids when all are still present (any order)", () => {
    const sel = new Set(["b", "a"]);
    // Sorting reorders the visible rows but selection by id is unaffected.
    const out = pruneSelection(sel, ["a", "b", "c"]);
    expect(out).toBe(sel); // same reference → no needless re-render
  });

  it("drops ids that disappeared from the visible rows", () => {
    const sel = new Set(["a", "b", "gone"]);
    const out = pruneSelection(sel, ["a", "b"]);
    expect([...out].sort()).toEqual(["a", "b"]);
    expect(out).not.toBe(sel);
  });
});

describe("runBulk (client-side per-id loop + partial-failure report)", () => {
  it("applies the action to each id and reports every outcome ok", async () => {
    const action = vi.fn().mockResolvedValue(undefined);
    const items = [
      { id: "1", label: "ALR-1" },
      { id: "2", label: "ALR-2" },
      { id: "3", label: "ALR-3" },
    ];
    const outcomes = await runBulk(items, action);
    expect(action).toHaveBeenCalledTimes(3);
    expect(action).toHaveBeenCalledWith("1");
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(summarizeOutcomes(outcomes)).toEqual({ ok: 3, failed: 0, total: 3 });
  });

  it("captures partial failures without aborting the batch", async () => {
    const action = vi.fn((id: string) =>
      id === "2" ? Promise.reject(new Error("Gateway 403: forbidden")) : Promise.resolve(),
    );
    const items = [
      { id: "1", label: "ALR-1" },
      { id: "2", label: "ALR-2" },
      { id: "3", label: "ALR-3" },
    ];
    const outcomes = await runBulk(items, action);
    expect(action).toHaveBeenCalledTimes(3); // did not stop at the failure
    expect(outcomes.map((o) => o.ok)).toEqual([true, false, true]);
    expect(outcomes[1].error).toMatch(/403/);
    expect(summarizeOutcomes(outcomes)).toEqual({ ok: 2, failed: 1, total: 3 });
  });

  it("emits progress after each row", async () => {
    const progress: number[] = [];
    await runBulk(
      [
        { id: "1", label: "a" },
        { id: "2", label: "b" },
      ],
      () => Promise.resolve(),
      (p) => progress.push(p.done),
    );
    // initial 0, then 1, then 2
    expect(progress).toEqual([0, 1, 2]);
  });
});
