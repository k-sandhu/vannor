import { describe, expect, it } from "vitest";
import { nextSort, sortRows, type SortState } from "./sort";

interface Row {
  name: string | null;
  score: number;
}

const ROWS: Row[] = [
  { name: "bravo", score: 2 },
  { name: null, score: 9 },
  { name: "Alpha", score: 3 },
  { name: "charlie", score: 1 },
];

const ACCESSORS = {
  name: (r: Row) => r.name,
  score: (r: Row) => r.score,
};

describe("nextSort", () => {
  it("starts a new column at its default direction", () => {
    expect(nextSort(null, "score", "desc")).toEqual({ key: "score", dir: "desc" });
    expect(nextSort({ key: "name", dir: "asc" }, "score", "desc")).toEqual({
      key: "score",
      dir: "desc",
    });
  });

  it("flips direction on the active column", () => {
    const s: SortState = { key: "score", dir: "desc" };
    expect(nextSort(s, "score")).toEqual({ key: "score", dir: "asc" });
    expect(nextSort(nextSort(s, "score"), "score")).toEqual({ key: "score", dir: "desc" });
  });
});

describe("sortRows", () => {
  it("returns the original order with no sort", () => {
    expect(sortRows(ROWS, null, ACCESSORS)).toEqual(ROWS);
  });

  it("sorts numbers numerically in both directions", () => {
    const asc = sortRows(ROWS, { key: "score", dir: "asc" }, ACCESSORS);
    expect(asc.map((r) => r.score)).toEqual([1, 2, 3, 9]);
    const desc = sortRows(ROWS, { key: "score", dir: "desc" }, ACCESSORS);
    expect(desc.map((r) => r.score)).toEqual([9, 3, 2, 1]);
  });

  it("sorts strings case-insensitively and sinks empty values to the end", () => {
    const asc = sortRows(ROWS, { key: "name", dir: "asc" }, ACCESSORS);
    expect(asc.map((r) => r.name)).toEqual(["Alpha", "bravo", "charlie", null]);
    const desc = sortRows(ROWS, { key: "name", dir: "desc" }, ACCESSORS);
    expect(desc.map((r) => r.name)).toEqual(["charlie", "bravo", "Alpha", null]);
  });

  it("does not mutate the input", () => {
    const copy = [...ROWS];
    sortRows(ROWS, { key: "score", dir: "asc" }, ACCESSORS);
    expect(ROWS).toEqual(copy);
  });
});
