import { describe, expect, it } from "vitest";
import { groupRows } from "./group";

const HOUR = 3_600_000;
const NOW = 1_700_000_000_000;

interface Row {
  id: string;
  customer: string;
  amount: number;
  currency: string;
  severity?: "critical" | "high" | "medium" | "low";
  risk?: "high" | "medium" | "low" | "unscored";
  status: "open" | "closed";
  flagged: boolean;
  ts: number;
}

const ROWS: Row[] = [
  {
    id: "a1",
    customer: "Atlas Exchange",
    amount: 9_000,
    currency: "USD",
    severity: "medium",
    risk: "medium",
    status: "open",
    flagged: false,
    ts: NOW - 80 * HOUR,
  },
  {
    id: "b1",
    customer: "Harbor Trading",
    amount: 50_000,
    currency: "USD",
    severity: "high",
    risk: "high",
    status: "open",
    flagged: true,
    ts: NOW - 2 * HOUR,
  },
  {
    id: "a2",
    customer: "Atlas Exchange",
    amount: 7_500,
    currency: "USD",
    severity: "critical",
    risk: "low",
    status: "closed",
    flagged: true,
    ts: NOW - HOUR,
  },
];

describe("groupRows", () => {
  it("groups rows while preserving row order inside each group", () => {
    const groups = groupRows(ROWS, (r) => r.customer, { now: NOW });
    const atlas = groups.find((g) => g.key === "Atlas Exchange");
    expect(atlas?.rows.map((r) => r.id)).toEqual(["a1", "a2"]);
  });

  it("computes safety aggregates for collapsed headers", () => {
    const groups = groupRows(ROWS, (r) => r.customer, {
      amountFn: (r) => r.amount,
      currencyFn: (r) => r.currency,
      severityFn: (r) => r.severity,
      riskFn: (r) => r.risk,
      openFn: (r) => r.status === "open",
      flaggedFn: (r) => r.flagged,
      timestampFn: (r) => r.ts,
      activeTimestampFn: (r) => (r.status === "open" ? r.ts : null),
      now: NOW,
    });

    const atlas = groups.find((g) => g.key === "Atlas Exchange")!;
    expect(atlas.aggregate).toMatchObject({
      count: 2,
      totalAmount: 16_500,
      currency: "USD",
      worstSeverity: "critical",
      worstRisk: "medium",
      openCount: 1,
      flaggedCount: 1,
      overdueCount: 1,
      newestTimestamp: NOW - HOUR,
      oldestActiveTimestamp: NOW - 80 * HOUR,
      critical: true,
    });
  });

  it("sorts groups worst-first without losing row totals", () => {
    const groups = groupRows(ROWS, (r) => r.customer, {
      amountFn: (r) => r.amount,
      severityFn: (r) => r.severity,
      openFn: (r) => r.status === "open",
      flaggedFn: (r) => r.flagged,
      timestampFn: (r) => r.ts,
      activeTimestampFn: (r) => (r.status === "open" ? r.ts : null),
      now: NOW,
    });

    expect(groups.map((g) => g.key)).toEqual(["Atlas Exchange", "Harbor Trading"]);
    expect(groups.reduce((sum, g) => sum + (g.aggregate.totalAmount ?? 0), 0)).toBe(
      ROWS.reduce((sum, r) => sum + r.amount, 0),
    );
  });
});
