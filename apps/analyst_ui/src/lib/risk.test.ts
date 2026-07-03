import { describe, expect, it } from "vitest";
import { riskLevel, riskWeight } from "./risk";
import { DEFAULT_SETTINGS } from "../types";

describe("riskLevel", () => {
  it("bands scores by the configured thresholds (inclusive)", () => {
    const s = DEFAULT_SETTINGS; // high 0.85, medium 0.6
    expect(riskLevel(0.95, s)).toBe("high");
    expect(riskLevel(0.85, s)).toBe("high"); // boundary is inclusive
    expect(riskLevel(0.8499, s)).toBe("medium");
    expect(riskLevel(0.6, s)).toBe("medium");
    expect(riskLevel(0.59, s)).toBe("low");
    expect(riskLevel(0, s)).toBe("low");
  });

  it("respects custom thresholds", () => {
    const s = { ...DEFAULT_SETTINGS, highThreshold: 0.5, mediumThreshold: 0.2 };
    expect(riskLevel(0.5, s)).toBe("high");
    expect(riskLevel(0.3, s)).toBe("medium");
    expect(riskLevel(0.1, s)).toBe("low");
  });
});

describe("riskWeight", () => {
  it("orders high > medium > low", () => {
    expect(riskWeight("high")).toBeGreaterThan(riskWeight("medium"));
    expect(riskWeight("medium")).toBeGreaterThan(riskWeight("low"));
  });
});
