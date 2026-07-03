import type { RiskLevel, Settings } from "../types";

/** Map a 0–1 match score to a coarse risk band using the configured thresholds. */
export function riskLevel(score: number, settings: Settings): RiskLevel {
  if (score >= settings.highThreshold) return "high";
  if (score >= settings.mediumThreshold) return "medium";
  return "low";
}

/** Numeric weight for sorting/aggregating risk bands (high first). */
export function riskWeight(level: RiskLevel): number {
  return level === "high" ? 3 : level === "medium" ? 2 : 1;
}

/** Solid colour token per risk band, for SVG charts (resolves per theme). */
export function riskColor(level: RiskLevel): string {
  return level === "high" ? "var(--red)" : level === "medium" ? "var(--amber)" : "var(--green)";
}
