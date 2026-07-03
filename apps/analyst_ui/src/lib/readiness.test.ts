import { describe, expect, it } from "vitest";
import {
  computeDocCompleteness,
  deriveReadiness,
  screeningFreshness,
  type ReadinessItem,
} from "./readiness";

const REQUIRED = ["passport", "id", "proof_of_address"];
const DAY = 86_400_000;

describe("computeDocCompleteness", () => {
  it("marks every required type ok when all are present", () => {
    const docs = [
      { docType: "passport" },
      { docType: "id" },
      { docType: "proof_of_address" },
      { docType: "other" }, // extra types are ignored
    ];
    const items = computeDocCompleteness(docs, REQUIRED);
    expect(items).toHaveLength(REQUIRED.length);
    expect(items.map((i) => i.key)).toEqual(["passport", "id", "proof_of_address"]);
    expect(items.every((i) => i.state === "ok")).toBe(true);
  });

  it("marks every required type missing when there are no docs", () => {
    const items = computeDocCompleteness([], REQUIRED);
    expect(items).toHaveLength(REQUIRED.length);
    expect(items.every((i) => i.state === "missing")).toBe(true);
  });

  it("handles a partial set — present types ok, absent ones missing", () => {
    const items = computeDocCompleteness([{ docType: "passport" }], REQUIRED);
    const byKey = Object.fromEntries(items.map((i) => [i.key, i.state]));
    expect(byKey).toEqual({ passport: "ok", id: "missing", proof_of_address: "missing" });
  });

  it("counts a type as present even with duplicates and is order-independent", () => {
    const docs = [{ docType: "id" }, { docType: "id" }, { docType: "passport" }];
    const byKey = Object.fromEntries(
      computeDocCompleteness(docs, REQUIRED).map((i) => [i.key, i.state]),
    );
    expect(byKey.passport).toBe("ok");
    expect(byKey.id).toBe("ok");
    expect(byKey.proof_of_address).toBe("missing");
  });
});

describe("screeningFreshness", () => {
  const now = 1_700_000_000_000;

  it("is ok when screened within the window", () => {
    const item = screeningFreshness(now - 10 * DAY, 365, now);
    expect(item.state).toBe("ok");
  });

  it("is warn when the screen is older than the window", () => {
    const item = screeningFreshness(now - 400 * DAY, 365, now);
    expect(item.state).toBe("warn");
  });

  it("is missing when never screened", () => {
    expect(screeningFreshness(undefined, 365, now).state).toBe("missing");
  });

  it("treats the exact window boundary as still ok (inclusive)", () => {
    expect(screeningFreshness(now - 365 * DAY, 365, now).state).toBe("ok");
  });
});

describe("deriveReadiness", () => {
  const ok = (key: string): ReadinessItem => ({ key, label: key, state: "ok" });
  const missing = (key: string): ReadinessItem => ({ key, label: key, state: "missing" });
  const warn = (key: string): ReadinessItem => ({ key, label: key, state: "warn" });

  it("is ready when every item is ok", () => {
    const summary = deriveReadiness([ok("a"), ok("b")]);
    expect(summary.state).toBe("ready");
    expect(summary.blockers).toEqual([]);
  });

  it("is blocked when any item is missing, and lists the missing labels as blockers", () => {
    const summary = deriveReadiness([ok("a"), missing("b"), warn("c")]);
    expect(summary.state).toBe("blocked");
    expect(summary.blockers).toEqual(["b"]);
  });

  it("is review when there are no missing items but at least one warn", () => {
    const summary = deriveReadiness([ok("a"), warn("b")]);
    expect(summary.state).toBe("review");
    expect(summary.blockers).toEqual([]);
  });

  it("ignores na items — they neither block nor downgrade", () => {
    const summary = deriveReadiness([ok("a"), { key: "b", label: "b", state: "na" }]);
    expect(summary.state).toBe("ready");
  });

  it("preserves the input items and prefers blocked over review", () => {
    const items = [missing("a"), warn("b")];
    const summary = deriveReadiness(items);
    expect(summary.items).toBe(items);
    expect(summary.state).toBe("blocked");
  });
});
