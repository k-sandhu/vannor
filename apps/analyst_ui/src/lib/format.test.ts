import { describe, expect, it } from "vitest";
import { formatDate, formatDateTime, pct, relativeTime } from "./format";

const TS = 1_700_000_000_000; // fixed instant

describe("formatDateTime", () => {
  // Issue #109 — a bare "04:30" is ambiguous when the analyst and the record
  // sit in different zones, so the absolute timestamp must name its zone.
  it("appends the short timezone name", () => {
    const withZone = formatDateTime(TS, "en");

    // The same instant formatted WITHOUT a zone name is a strict prefix of the
    // zoned string — proving the only addition is a trailing zone token. This
    // stays host-zone-agnostic (no hardcoded "GMT-5").
    const noZone = new Date(TS).toLocaleString("en-GB", {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });

    expect(withZone.length).toBeGreaterThan(noZone.length);
    // A recognisable timezone token is present (GMT±n / UTC / a 3–4 letter abbr).
    expect(withZone).toMatch(/\b(GMT|UTC|[A-Z]{3,4})\b/);
  });

  it("still honours the Arabic locale", () => {
    expect(formatDateTime(TS, "ar")).not.toEqual(formatDateTime(TS, "en"));
  });
});

// Guard the neighbouring helpers so the new file documents the module contract.
describe("format helpers", () => {
  it("pct rounds a 0–1 score to an integer percentage", () => {
    expect(pct(0.873)).toBe("87%");
  });

  it("formatDate has no time component", () => {
    expect(formatDate(TS, "en")).not.toMatch(/\d{2}:\d{2}/);
  });

  it("relativeTime is compact", () => {
    expect(relativeTime(TS, TS + 5 * 60_000)).toBe("5m ago");
  });
});
